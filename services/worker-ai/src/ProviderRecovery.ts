export type ProviderFailureCategory =
  | 'rate_limit'
  | 'network'
  | 'timeout'
  | 'server_error'
  | 'auth'
  | 'invalid_model'
  | 'invalid_request'
  | 'malformed_response'
  | 'cancelled'
  | 'unknown';

export interface ClassifiedProviderError {
  category: ProviderFailureCategory;
  retryable: boolean;
  retryAfterMs?: number;
  userMessage: string;
  rawMessage: string;
}

export function parseRetryAfterMs(error: unknown): number | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const errObj = error as Record<string, any>;

  if (typeof errObj.retryAfterMs === 'number' && Number.isFinite(errObj.retryAfterMs) && errObj.retryAfterMs > 0) {
    return Math.min(30_000, Math.max(100, Math.floor(errObj.retryAfterMs)));
  }

  const headerVal =
    errObj.headers?.['retry-after'] ??
    errObj.headers?.['Retry-After'] ??
    errObj.response?.headers?.['retry-after'];
  if (headerVal !== undefined && headerVal !== null) {
    const num = Number(headerVal);
    if (Number.isFinite(num) && num > 0) {
      return Math.min(30_000, Math.max(100, Math.floor(num * 1000)));
    }
    const dateMs = Date.parse(String(headerVal));
    if (Number.isFinite(dateMs) && dateMs > Date.now()) {
      return Math.min(30_000, Math.max(100, dateMs - Date.now()));
    }
  }

  const msg = errObj instanceof Error ? errObj.message : String(errObj.message || '');
  const secMatch = msg.match(/retry[- ]after[:\s]+(\d+(?:\.\d+)?)\s*s?/i);
  if (secMatch) {
    const secs = Number(secMatch[1]);
    if (Number.isFinite(secs) && secs > 0) {
      return Math.min(30_000, Math.max(100, Math.floor(secs * 1000)));
    }
  }

  return undefined;
}

export function classifyProviderError(error: unknown, userAborted = false): ClassifiedProviderError {
  const errObj = (error && typeof error === 'object' ? error : {}) as Record<string, any>;
  const rawMessage =
    error instanceof Error
      ? error.message
      : typeof errObj.message === 'string'
        ? errObj.message
        : String(error ?? 'Unknown provider error');
  const status = Number(errObj.status ?? errObj.statusCode ?? errObj.code ?? 0);
  const errType = String(errObj.type || '').toLowerCase();
  const retryAfterMs = parseRetryAfterMs(error);

  if (userAborted || errType === 'cancelled' || /^Aborted$/i.test(rawMessage)) {
    return {
      category: 'cancelled',
      retryable: false,
      userMessage: 'Execution cancelled by user.',
      rawMessage,
    };
  }

  // Non-retryable authentication / authorization failures
  if (
    status === 401 ||
    status === 403 ||
    errType === 'authentication' ||
    /UNAUTHENTICATED|PERMISSION_DENIED|invalid api key|incorrect api key|unauthorized|oauth.*expired|token.*revoked/i.test(
      rawMessage
    )
  ) {
    return {
      category: 'auth',
      retryable: false,
      userMessage: `Provider authentication failed: ${rawMessage}. Reconnect your account or verify credentials before retrying.`,
      rawMessage,
    };
  }

  // Non-retryable invalid/unavailable model or bad request
  if (
    status === 404 ||
    /model.*not found|no longer available|not supported for|unknown model|invalid model/i.test(
      rawMessage
    )
  ) {
    return {
      category: 'invalid_model',
      retryable: false,
      userMessage: `Selected model is unavailable or unsupported: ${rawMessage}. Choose a verified model and try again.`,
      rawMessage,
    };
  }

  if (
    status === 400 ||
    errType === 'invalid_request' ||
    /INVALID_ARGUMENT|bad request|invalid json payload/i.test(rawMessage)
  ) {
    return {
      category: 'invalid_request',
      retryable: false,
      userMessage: `Provider rejected request as invalid: ${rawMessage}`,
      rawMessage,
    };
  }

  // Retryable rate limits (HTTP 429)
  if (
    status === 429 ||
    errType === 'rate_limit' ||
    /429|rate limit|too many requests|RESOURCE_EXHAUSTED|quota.*exceeded/i.test(rawMessage)
  ) {
    return {
      category: 'rate_limit',
      retryable: true,
      retryAfterMs,
      userMessage: `Provider rate limit reached (${rawMessage}).`,
      rawMessage,
    };
  }

  // Retryable server errors (HTTP 5xx)
  if (
    (status >= 500 && status <= 599) ||
    /\b50[0234]\b|internal server error|bad gateway|service unavailable|gateway timeout|overloaded/i.test(
      rawMessage
    )
  ) {
    return {
      category: 'server_error',
      retryable: true,
      retryAfterMs,
      userMessage: `Temporary provider server error (${rawMessage}).`,
      rawMessage,
    };
  }

  // Retryable timeouts
  if (
    errType === 'timeout' ||
    /ETIMEDOUT|timeout|timed out|deadline exceeded|AbortError/i.test(rawMessage)
  ) {
    return {
      category: 'timeout',
      retryable: true,
      retryAfterMs,
      userMessage: `Provider request timed out (${rawMessage}).`,
      rawMessage,
    };
  }

  // Retryable transient network failures
  if (
    errType === 'network' ||
    /ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EPIPE|fetch failed|network|socket hang up|stream.*interrupted|premature close/i.test(
      rawMessage
    )
  ) {
    return {
      category: 'network',
      retryable: true,
      retryAfterMs,
      userMessage: `Temporary network interruption while contacting provider (${rawMessage}).`,
      rawMessage,
    };
  }

  // Retryable malformed/empty/truncated provider response
  if (
    /empty response|malformed|unexpected end of json|truncated response|invalid stream/i.test(
      rawMessage
    )
  ) {
    return {
      category: 'malformed_response',
      retryable: true,
      retryAfterMs,
      userMessage: `Provider returned an empty or malformed response (${rawMessage}).`,
      rawMessage,
    };
  }

  return {
    category: 'unknown',
    retryable: false,
    userMessage: `Provider error: ${rawMessage}`,
    rawMessage,
  };
}

export function computeBackoffDelayMs(
  attempt: number,
  baseDelayMs = 400,
  maxDelayMs = 8_000,
  retryAfterMs?: number,
  randomFn: () => number = Math.random
): number {
  if (typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs) && retryAfterMs > 0) {
    return Math.min(30_000, Math.max(50, Math.floor(retryAfterMs)));
  }
  const exp = baseDelayMs * Math.pow(2, Math.max(0, attempt - 1));
  const capped = Math.min(maxDelayMs, exp);
  const jitter = capped * 0.25 * (randomFn() * 2 - 1); // +/- 25% jitter
  return Math.max(50, Math.floor(capped + jitter));
}

export function cancellableDelay(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}
