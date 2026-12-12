import * as dns from 'dns';
import * as http from 'http';
import * as https from 'https';
import * as net from 'net';

export interface EgressFetchRequest {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
}

export interface EgressFetchResult {
  ok: boolean;
  status?: number;
  statusText?: string;
  headers?: Record<string, string>;
  body?: string;
  error?: string;
  code?: string;
  resolvedAddress?: string;
}

export interface EgressPolicyContext {
  extensionId: string;
  networkApproved: boolean;
  allowedDomains: string[];
  deniedDomains?: string[];
  allowHttp?: boolean;
  allowLoopbackForTest?: boolean;
  timeoutMs?: number;
  maxResponseBytes?: number;
  lookupFn?: (hostname: string) => Promise<Array<{ address: string; family: number }>>;
  onAudit?: (entry: {
    extensionId: string;
    host: string;
    decision: 'allowed' | 'denied';
    reason: string;
  }) => void;
}

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_BYTES = 512 * 1024;
const ALLOWED_METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']);
const inFlightRequestsByExtension = new Map<string, Set<http.ClientRequest>>();

export function abortEgressForExtension(extensionId: string): number {
  const set = inFlightRequestsByExtension.get(extensionId);
  if (!set) return 0;
  let aborted = 0;
  for (const req of Array.from(set)) {
    try {
      req.destroy(Object.assign(new Error('Egress permission revoked while request was in flight.'), { code: 'EGRESS_REVOKED' }));
      aborted += 1;
    } catch {
      // ignore
    }
  }
  set.clear();
  inFlightRequestsByExtension.delete(extensionId);
  return aborted;
}

export function abortAllEgressRequests(): number {
  let total = 0;
  for (const extId of Array.from(inFlightRequestsByExtension.keys())) {
    total += abortEgressForExtension(extId);
  }
  return total;
}

function parseIpv4(ip: string): number[] | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const nums = parts.map((p) => Number(p));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return nums;
}

/**
 * Returns a denial reason if the IP address is loopback, private (RFC1918),
 * link-local / cloud metadata (169.254.0.0/16), CGNAT, ULA, or reserved.
 */
export function checkBlockedIpAddress(
  rawIp: string,
  options?: { allowLoopbackForTest?: boolean }
): string | null {
  const ip = rawIp.trim().toLowerCase();

  // Handle IPv4-mapped IPv6 addresses in dotted (::ffff:127.0.0.1) OR hex (::ffff:7f00:1) form
  if (ip.startsWith('::ffff:')) {
    const mapped = ip.slice('::ffff:'.length);
    if (net.isIPv4(mapped)) {
      return checkBlockedIpAddress(mapped, options);
    }
    const hexMatch = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(mapped);
    if (hexMatch) {
      const hi = parseInt(hexMatch[1], 16);
      const lo = parseInt(hexMatch[2], 16);
      const dotted = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
      return checkBlockedIpAddress(dotted, options);
    }
  }

  if (net.isIPv4(ip)) {
    const octets = parseIpv4(ip);
    if (!octets) return `Invalid IPv4 address: ${ip}`;
    const [a, b] = octets;

    if (a === 0) return `Reserved/unspecified IPv4 destination blocked (${ip})`;
    if (a === 127) {
      if (options?.allowLoopbackForTest) return null;
      return `Loopback destination blocked (${ip})`;
    }
    if (a === 10) return `Private RFC1918 destination blocked (${ip})`;
    if (a === 172 && b >= 16 && b <= 31) return `Private RFC1918 destination blocked (${ip})`;
    if (a === 192 && b === 168) return `Private RFC1918 destination blocked (${ip})`;
    if (a === 169 && b === 254) return `Link-local / cloud metadata destination blocked (${ip})`;
    if (a === 100 && b >= 64 && b <= 127) return `CGNAT shared address destination blocked (${ip})`;
    if (a === 192 && b === 0) return `Reserved IPv4 destination blocked (${ip})`;
    if (a === 198 && (b === 18 || b === 19)) return `Benchmark/reserved destination blocked (${ip})`;
    if (a >= 224) return `Multicast/reserved IPv4 destination blocked (${ip})`;
    return null;
  }

  if (net.isIPv6(ip)) {
    if (ip === '::' || ip === '0:0:0:0:0:0:0:0') return `Unspecified IPv6 destination blocked (${ip})`;
    if (ip === '::1' || ip === '0:0:0:0:0:0:0:1') {
      if (options?.allowLoopbackForTest) return null;
      return `Loopback IPv6 destination blocked (${ip})`;
    }
    if (ip.startsWith('fe8') || ip.startsWith('fe9') || ip.startsWith('fea') || ip.startsWith('feb')) {
      return `Link-local IPv6 destination blocked (${ip})`;
    }
    if (ip.startsWith('fc') || ip.startsWith('fd')) {
      return `Unique local (private) IPv6 destination blocked (${ip})`;
    }
    if (ip.startsWith('ff')) {
      return `Multicast IPv6 destination blocked (${ip})`;
    }
    return null;
  }

  return `Unrecognized IP destination blocked (${ip})`;
}

export function normalizeAllowedDomain(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes(' ') || trimmed.includes('@') || trimmed.includes('*')) {
    return null;
  }
  let hostname: string;
  try {
    const urlStr = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
    hostname = new URL(urlStr).hostname.toLowerCase();
  } catch {
    return null;
  }
  if (!hostname) return null;
  // Reject raw IP literals (including octal/hex/integer normalized by URL)
  if (net.isIP(hostname) !== 0) {
    return null;
  }
  if (!/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(hostname)) {
    return null;
  }
  return hostname;
}

async function defaultLookupAll(hostname: string): Promise<Array<{ address: string; family: number }>> {
  return await new Promise((resolve, reject) => {
    dns.lookup(hostname, { all: true, verbatim: true }, (err, addresses) => {
      if (err) {
        reject(err);
        return;
      }
      resolve(addresses || []);
    });
  });
}

/**
 * Main-process auditable egress guard for Docker-isolated extensions.
 * Containers ALWAYS run with --network none; approved outbound requests pass through
 * this guard which enforces:
 * - explicit user opt-in approval + default-deny domain allowlist
 * - HTTPS-only by default
 * - single DNS resolution + private/loopback/link-local/metadata IP blocklist (anti-DNS-rebinding)
 * - direct pinned-IP connection with no automatic redirects
 * - strict timeout, response size cap, and secret-free audit logging
 */
export async function executeGuardedEgressFetch(
  req: EgressFetchRequest,
  ctx: EgressPolicyContext
): Promise<EgressFetchResult> {
  const audit = (host: string, decision: 'allowed' | 'denied', reason: string) => {
    ctx.onAudit?.({ extensionId: ctx.extensionId, host, decision, reason });
  };

  if (!ctx.networkApproved) {
    audit('unknown', 'denied', 'Extension network:access permission is not approved');
    return {
      ok: false,
      code: 'NETWORK_NOT_APPROVED',
      error: 'Network access is disabled by default. User approval is required.',
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(String(req.url || ''));
  } catch {
    audit('invalid-url', 'denied', 'Malformed URL');
    return { ok: false, code: 'INVALID_URL', error: 'Invalid request URL.' };
  }

  const hostname = parsed.hostname.toLowerCase();
  if (parsed.username || parsed.password) {
    audit(hostname, 'denied', 'Credentials in URL are prohibited');
    return { ok: false, code: 'INVALID_URL', error: 'Embedded URL credentials are not permitted.' };
  }

  const allowedProtocols = ctx.allowHttp ? new Set(['https:', 'http:']) : new Set(['https:']);
  if (!allowedProtocols.has(parsed.protocol)) {
    audit(hostname, 'denied', `Disallowed protocol ${parsed.protocol}`);
    return {
      ok: false,
      code: 'PROTOCOL_DENIED',
      error: `Protocol "${parsed.protocol}" is denied. Only HTTPS egress is permitted.`,
    };
  }

  // Reject raw IP literals (prevents bypassing domain allowlist via IP)
  if (net.isIP(hostname) !== 0) {
    const ipReason = checkBlockedIpAddress(hostname, { allowLoopbackForTest: false }) || 'Direct IP connections are denied';
    audit(hostname, 'denied', ipReason);
    return {
      ok: false,
      code: 'DIRECT_IP_DENIED',
      error: `Direct IP egress is denied (${hostname}). Only explicitly allowlisted hostnames are permitted.`,
    };
  }

  // Global deny rules ALWAYS take precedence over allow rules
  const normalizedDenylist = new Set(
    (ctx.deniedDomains || []).map((d) => normalizeAllowedDomain(d)).filter((d): d is string => Boolean(d))
  );
  if (normalizedDenylist.has(hostname)) {
    audit(hostname, 'denied', `Host "${hostname}" is explicitly blocked by global network deny policy`);
    return {
      ok: false,
      code: 'DOMAIN_DENIED',
      error: `Destination "${hostname}" is explicitly denied by global network policy.`,
    };
  }

  // Default-deny domain allowlist check
  const normalizedAllowlist = new Set(
    (ctx.allowedDomains || []).map((d) => normalizeAllowedDomain(d)).filter((d): d is string => Boolean(d))
  );
  if (!normalizedAllowlist.has(hostname)) {
    audit(hostname, 'denied', `Host "${hostname}" is not in approved egress allowlist`);
    return {
      ok: false,
      code: 'DOMAIN_NOT_ALLOWED',
      error: `Destination "${hostname}" is denied by default-deny egress policy.`,
    };
  }

  const method = String(req.method || 'GET').toUpperCase();
  if (!ALLOWED_METHODS.has(method)) {
    audit(hostname, 'denied', `Unsupported HTTP method ${method}`);
    return { ok: false, code: 'METHOD_DENIED', error: `HTTP method "${method}" is not allowed.` };
  }

  // Resolve DNS once and validate EVERY returned IP (anti-DNS-rebinding & SSRF)
  let addresses: Array<{ address: string; family: number }>;
  try {
    const lookup = ctx.lookupFn ?? defaultLookupAll;
    addresses = await lookup(hostname);
  } catch (err: any) {
    audit(hostname, 'denied', `DNS lookup failed: ${err?.code || err?.message || 'error'}`);
    return { ok: false, code: 'DNS_FAILED', error: `DNS resolution failed for "${hostname}".` };
  }

  if (!addresses || addresses.length === 0) {
    audit(hostname, 'denied', 'DNS returned no addresses');
    return { ok: false, code: 'DNS_FAILED', error: `No IP addresses resolved for "${hostname}".` };
  }

  for (const addr of addresses) {
    const blocked = checkBlockedIpAddress(addr.address, {
      allowLoopbackForTest: ctx.allowLoopbackForTest,
    });
    if (blocked) {
      audit(hostname, 'denied', `${blocked} (resolved from ${hostname})`);
      return {
        ok: false,
        code: 'DESTINATION_IP_BLOCKED',
        error: `Egress blocked: ${blocked}`,
      };
    }
  }

  const pinned = addresses[0];
  const timeoutMs = ctx.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBytes = ctx.maxResponseBytes ?? DEFAULT_MAX_BYTES;
  const isHttps = parsed.protocol === 'https:';
  const defaultPort = isHttps ? 443 : 80;
  const port = parsed.port ? Number(parsed.port) : defaultPort;

  // Sanitize outbound headers (strip host override & hop-by-hop)
  const safeHeaders: Record<string, string> = {
    host: parsed.port ? `${hostname}:${port}` : hostname,
    'user-agent': 'Gravitron-Extension-Egress/1.0',
  };
  if (req.headers && typeof req.headers === 'object') {
    for (const [k, v] of Object.entries(req.headers)) {
      const lower = k.toLowerCase();
      if (lower === 'host' || lower === 'connection' || lower === 'transfer-encoding') continue;
      if (typeof v === 'string') safeHeaders[lower] = v.slice(0, 2048);
    }
  }

  return await new Promise<EgressFetchResult>((resolve) => {
    const transport = isHttps ? https : http;
    const requestOptions: https.RequestOptions = {
      host: pinned.address,
      port,
      family: pinned.family,
      path: `${parsed.pathname}${parsed.search}`,
      method,
      headers: safeHeaders,
      timeout: timeoutMs,
      ...(isHttps ? { servername: hostname, rejectUnauthorized: true } : {}),
    };

    const clientReq = transport.request(requestOptions, (res) => {
      const status = res.statusCode ?? 0;
      // Do NOT follow redirects automatically (prevents redirect-to-private-IP bypass)
      if (status >= 300 && status < 400) {
        res.resume();
        audit(hostname, 'denied', `Redirect HTTP ${status} blocked by egress policy`);
        resolve({
          ok: false,
          status,
          code: 'REDIRECT_BLOCKED',
          error: `Automatic HTTP redirects (${status}) are blocked to prevent egress policy bypass.`,
          resolvedAddress: pinned.address,
        });
        return;
      }

      const chunks: Buffer[] = [];
      let total = 0;
      let overflow = false;

      res.on('data', (chunk: Buffer) => {
        total += chunk.length;
        if (total > maxBytes) {
          overflow = true;
          res.destroy();
          return;
        }
        chunks.push(chunk);
      });

      res.on('end', () => {
        if (overflow) {
          audit(hostname, 'denied', `Response exceeded ${maxBytes} byte cap`);
          resolve({
            ok: false,
            code: 'RESPONSE_TOO_LARGE',
            error: `Response exceeded ${maxBytes} byte egress limit.`,
          });
          return;
        }
        const respHeaders: Record<string, string> = {};
        for (const [k, v] of Object.entries(res.headers)) {
          if (typeof v === 'string') respHeaders[k] = v;
          else if (Array.isArray(v)) respHeaders[k] = v.join(', ');
        }
        audit(hostname, 'allowed', `HTTP ${status} via pinned IP ${pinned.address}`);
        resolve({
          ok: true,
          status,
          statusText: res.statusMessage || '',
          headers: respHeaders,
          body: Buffer.concat(chunks).toString('utf8'),
          resolvedAddress: pinned.address,
        });
      });
    });

    clientReq.on('timeout', () => {
      clientReq.destroy();
      audit(hostname, 'denied', `Request timed out after ${timeoutMs}ms`);
      resolve({ ok: false, code: 'ETIMEDOUT', error: `Egress request timed out after ${timeoutMs}ms.` });
    });

    clientReq.on('error', (err: any) => {
      audit(hostname, 'denied', `Network error: ${err?.code || err?.message || 'error'}`);
      resolve({ ok: false, code: err?.code || 'EGRESS_ERROR', error: err?.message || 'Egress request failed.' });
    });

    let activeSet = inFlightRequestsByExtension.get(ctx.extensionId);
    if (!activeSet) {
      activeSet = new Set();
      inFlightRequestsByExtension.set(ctx.extensionId, activeSet);
    }
    activeSet.add(clientReq);
    clientReq.on('close', () => {
      activeSet?.delete(clientReq);
      if (activeSet && activeSet.size === 0) {
        inFlightRequestsByExtension.delete(ctx.extensionId);
      }
    });

    if (req.body && method !== 'GET' && method !== 'HEAD') {
      clientReq.write(String(req.body).slice(0, maxBytes));
    }
    clientReq.end();
  });
}
