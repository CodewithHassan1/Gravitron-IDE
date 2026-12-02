import * as http from 'http';
import { shell } from 'electron';
import { Channels, ProtocolVersion, ResponseEnvelope } from '@ag/protocol';
import { IService, ILifecycleService, IIpcService } from './IService';
import { ServiceIds } from './ServiceIds';
import { IpcContext } from '../ipc/IpcContext';
import { WindowService } from './WindowService';
import { ConfigService } from './ConfigService';

export interface StartGoogleOAuthPayload {
  gatewayUrl?: string;
  timeoutMs?: number;
  linkConfirmed?: boolean;
}

export interface GoogleOAuthResult {
  success: boolean;
  cancelled?: boolean;
  requiresAccountLink?: boolean;
  email?: string;
  error?: string;
  user?: {
    id: string;
    email: string;
    displayName: string;
    orgId: string;
  };
  accessToken?: string;
  refreshToken?: string;
  sessionId?: string;
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function renderCallbackHtml(title: string, message: string, ok: boolean): string {
  const accent = ok ? '#10b981' : '#ef4444';
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>${escapeHtml(title)} — Gravitron IDE</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; background: #070912; color: #e4e4e7; display: flex; align-items: center; justify-content: center; height: 100vh; margin: 0; }
    .card { max-width: 440px; padding: 28px; border-radius: 14px; background: #0f1324; border: 1px solid rgba(255,255,255,0.1); text-align: center; }
    .badge { display: inline-block; padding: 4px 10px; border-radius: 999px; font-size: 12px; font-weight: 600; color: ${accent}; border: 1px solid ${accent}; margin-bottom: 14px; }
    h1 { font-size: 18px; margin: 0 0 10px; }
    p { font-size: 13px; color: #a1a1aa; line-height: 1.5; margin: 0; }
  </style>
</head>
<body>
  <div class="card">
    <div class="badge">${ok ? 'Authenticated' : 'Sign-In Incomplete'}</div>
    <h1>${escapeHtml(title)}</h1>
    <p>${escapeHtml(message)}</p>
  </div>
</body>
</html>`;
}

export class GoogleOAuthService implements IService, ILifecycleService, IIpcService {
  public readonly id = ServiceIds.GoogleOAuth;
  public readonly dependencies = [ServiceIds.Window];

  private activeFlow: {
    server: http.Server;
    timer: NodeJS.Timeout;
    finish: (result: GoogleOAuthResult) => void;
  } | null = null;

  constructor(
    private windowService: WindowService,
    private configService?: ConfigService
  ) {}

  public async initialize(): Promise<void> {}
  public async start(): Promise<void> {}
  public async stop(): Promise<void> {
    this.cleanupActiveFlow({ success: false, cancelled: true, error: 'Application shutting down.' });
  }
  public async dispose(): Promise<void> {
    this.cleanupActiveFlow({ success: false, cancelled: true, error: 'Service disposed.' });
  }
  public async health(): Promise<boolean> {
    return true;
  }

  private resolveGatewayUrl(requested?: string): string {
    const candidate =
      requested?.trim() ||
      process.env.AGENT_GATEWAY_URL ||
      process.env.GATEWAY_URL ||
      this.configService?.getConfig().gatewayUrl ||
      '';
    return candidate.replace(/\/+$/, '');
  }

  private cleanupActiveFlow(result?: GoogleOAuthResult): void {
    const flow = this.activeFlow;
    if (!flow) return;
    this.activeFlow = null;
    clearTimeout(flow.timer);
    try {
      flow.server.close();
    } catch {
      // ignore close errors
    }
    if (result) {
      flow.finish(result);
    }
  }

  public async startGoogleOAuth(payload: StartGoogleOAuthPayload): Promise<GoogleOAuthResult> {
    // Cancel any stale in-flight OAuth flow before starting a new one
    this.cleanupActiveFlow({
      success: false,
      cancelled: true,
      error: 'Superseded by a new sign-in attempt.',
    });

    const gatewayUrl = this.resolveGatewayUrl(payload?.gatewayUrl);
    if (!gatewayUrl) {
      return {
        success: false,
        error: 'Gateway URL is not configured. Configure your Gateway URL before signing in.',
      };
    }

    const timeoutMs = Math.min(300_000, Math.max(15_000, payload?.timeoutMs ?? 120_000));

    let loopbackPort = 0;
    let expectedState = '';
    let effectiveRedirectUri = '';

    return await new Promise<GoogleOAuthResult>((resolve) => {
      let settled = false;
      const finish = (result: GoogleOAuthResult) => {
        if (settled) return;
        settled = true;
        this.cleanupActiveFlow();
        resolve(result);
      };

      const server = http.createServer(async (req, res) => {
        try {
          const reqUrl = new URL(req.url || '/', `http://127.0.0.1:${loopbackPort}`);
          if (reqUrl.pathname !== '/callback') {
            res.writeHead(404, { 'Content-Type': 'text/plain' });
            res.end('Not found');
            return;
          }

          const oauthError = reqUrl.searchParams.get('error');
          const code = reqUrl.searchParams.get('code');
          const state = reqUrl.searchParams.get('state');

          if (oauthError) {
            const msg =
              oauthError === 'access_denied'
                ? 'Google sign-in was cancelled.'
                : `Google returned an error: ${oauthError}`;
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(renderCallbackHtml('Google Sign-In Cancelled', msg, false));
            finish({ success: false, cancelled: oauthError === 'access_denied', error: msg });
            return;
          }

          if (!code || !state || state !== expectedState) {
            const msg = 'Invalid or mismatched OAuth state parameter.';
            res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(renderCallbackHtml('Authentication Rejected', msg, false));
            finish({ success: false, error: msg });
            return;
          }

          // Exchange code for Gravitron tokens via Gateway -> Auth Service in main process
          const exchangeRes = await fetch(`${gatewayUrl}/api/v1/auth/google/callback`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              code,
              state,
              redirectUri: effectiveRedirectUri,
              linkConfirmed: Boolean(payload?.linkConfirmed),
            }),
          });

          const body = (await exchangeRes.json().catch(() => ({}))) as any;

          if (exchangeRes.status === 409 && body?.requiresAccountLink) {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(
              renderCallbackHtml(
                'Account Linking Required',
                body.message || 'Return to Gravitron IDE to confirm linking your Google account.',
                false
              )
            );
            this.focusMainWindow();
            finish({
              success: false,
              requiresAccountLink: true,
              email: body.email,
              error: body.message,
            });
            return;
          }

          if (!exchangeRes.ok || !body?.accessToken) {
            const errMsg = body?.message || body?.error || `Authentication failed (${exchangeRes.status})`;
            res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(renderCallbackHtml('Google Sign-In Failed', errMsg, false));
            this.focusMainWindow();
            finish({ success: false, error: errMsg });
            return;
          }

          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(
            renderCallbackHtml(
              'Signed in to Gravitron IDE',
              'Authentication succeeded. You can close this browser tab and return to Gravitron IDE.',
              true
            )
          );
          this.focusMainWindow();
          finish({
            success: true,
            user: body.user,
            accessToken: body.accessToken,
            refreshToken: body.refreshToken,
            sessionId: body.sessionId,
          });
        } catch (err: any) {
          res.writeHead(500, { 'Content-Type': 'text/plain' });
          res.end('Internal callback error');
          finish({ success: false, error: err?.message || 'OAuth callback processing failed.' });
        }
      });

      const timer = setTimeout(() => {
        finish({
          success: false,
          cancelled: true,
          error: 'Google sign-in timed out. Please try again.',
        });
      }, timeoutMs);

      this.activeFlow = { server, timer, finish };

      server.on('error', (err) => {
        finish({
          success: false,
          error: `Failed to start local OAuth callback server: ${err.message}`,
        });
      });

      server.listen(0, '127.0.0.1', async () => {
        try {
          const addr = server.address();
          if (!addr || typeof addr === 'string') {
            finish({ success: false, error: 'Failed to bind local OAuth callback port.' });
            return;
          }
          loopbackPort = addr.port;
          const loopbackCallbackUrl = `http://127.0.0.1:${loopbackPort}/callback`;

          const startRes = await fetch(
            `${gatewayUrl}/api/v1/auth/google/start?desktopCallbackUrl=${encodeURIComponent(loopbackCallbackUrl)}`
          );
          const startBody = (await startRes.json().catch(() => ({}))) as any;

          if (!startRes.ok || !startBody?.authUrl || !startBody?.state) {
            finish({
              success: false,
              error: startBody?.error || `Failed to initiate Google Sign-In (${startRes.status}).`,
            });
            return;
          }

          expectedState = startBody.state;
          effectiveRedirectUri = startBody.redirectUri || loopbackCallbackUrl;

          const parsedAuthUrl = new URL(startBody.authUrl);
          if (parsedAuthUrl.protocol !== 'https:') {
            finish({ success: false, error: 'Refused non-HTTPS authorization URL.' });
            return;
          }

          await shell.openExternal(parsedAuthUrl.toString());
        } catch (err: any) {
          finish({
            success: false,
            error: err?.message || 'Failed to open system browser for Google Sign-In.',
          });
        }
      });
    });
  }

  private focusMainWindow(): void {
    try {
      const win = this.windowService.getMainWindow();
      if (win) {
        if (win.isMinimized()) win.restore();
        win.focus();
      }
    } catch {
      // ignore focus errors
    }
  }

  public async exchangeHandoffTicket(
    ticket: string,
    gatewayUrlOverride?: string
  ): Promise<GoogleOAuthResult> {
    const cleanTicket = (ticket || '').trim();
    if (!cleanTicket) {
      return { success: false, error: 'Missing handoff ticket.' };
    }
    const gatewayUrl = this.resolveGatewayUrl(gatewayUrlOverride);
    if (!gatewayUrl) {
      return { success: false, error: 'Gateway URL is not configured.' };
    }

    try {
      const res = await fetch(`${gatewayUrl}/api/v1/auth/handoff/exchange`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ticket: cleanTicket }),
      });
      const body = (await res.json().catch(() => ({}))) as any;
      if (!res.ok || !body?.accessToken || !body?.user) {
        return {
          success: false,
          error: body?.error || `Handoff ticket exchange failed (${res.status}).`,
        };
      }
      this.focusMainWindow();
      return {
        success: true,
        user: body.user,
        accessToken: body.accessToken,
        refreshToken: body.refreshToken,
        sessionId: body.sessionId,
      };
    } catch (err: any) {
      return {
        success: false,
        error: err?.message || 'Failed to exchange handoff ticket with Gateway.',
      };
    }
  }

  public registerHandlers(): Array<{
    channel: string;
    handler: (payload: any, ctx: IpcContext) => Promise<any>;
  }> {
    return [
      {
        channel: Channels.Auth.StartGoogleOAuthRequest,
        handler: async (payload: StartGoogleOAuthPayload, ctx: IpcContext) => {
          const result = await this.startGoogleOAuth(payload || {});
          const response: ResponseEnvelope<GoogleOAuthResult> = {
            version: ProtocolVersion.V1,
            requestId: ctx.requestId,
            payload: result,
          };
          return response;
        },
      },
      {
        channel: Channels.Auth.CancelGoogleOAuthRequest,
        handler: async (_payload: void, ctx: IpcContext) => {
          this.cleanupActiveFlow({
            success: false,
            cancelled: true,
            error: 'Google sign-in cancelled by user.',
          });
          const response: ResponseEnvelope<{ cancelled: boolean }> = {
            version: ProtocolVersion.V1,
            requestId: ctx.requestId,
            payload: { cancelled: true },
          };
          return response;
        },
      },
      {
        channel: Channels.Auth.ExchangeHandoffTicketRequest,
        handler: async (payload: { ticket: string; gatewayUrl?: string }, ctx: IpcContext) => {
          const result = await this.exchangeHandoffTicket(payload?.ticket || '', payload?.gatewayUrl);
          const response: ResponseEnvelope<GoogleOAuthResult> = {
            version: ProtocolVersion.V1,
            requestId: ctx.requestId,
            payload: result,
          };
          return response;
        },
      },
    ];
  }
}
