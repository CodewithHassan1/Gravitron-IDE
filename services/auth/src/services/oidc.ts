import { createRemoteJWKSet, jwtVerify } from 'jose';
import crypto from 'crypto';

export interface OIDCProfile {
  sub: string;
  email: string;
  email_verified: boolean;
  name?: string;
  picture?: string;
}

const GOOGLE_JWKS = createRemoteJWKSet(new URL('https://www.googleapis.com/oauth2/v3/certs'));

/**
 * Google OAuth 2.0 / OIDC Client for Gravitron account authentication ONLY.
 * Requests only `openid email profile` scopes and never requests Gemini or
 * Generative Language scopes.
 */
export class OIDCClient {
  private readonly clientId: string;
  private readonly clientSecret: string;
  private readonly defaultRedirectUri: string;

  constructor(options?: {
    clientId?: string;
    clientSecret?: string;
    redirectUri?: string;
  }) {
    this.clientId = (options?.clientId ?? process.env.GOOGLE_CLIENT_ID ?? '').trim();
    this.clientSecret = (options?.clientSecret ?? process.env.GOOGLE_CLIENT_SECRET ?? '').trim();
    this.defaultRedirectUri = (
      options?.redirectUri ??
      process.env.GOOGLE_REDIRECT_URI ??
      'http://localhost:3000/login'
    ).trim();
  }

  public isConfigured(): boolean {
    return Boolean(this.clientId && this.clientSecret);
  }

  public getClientId(): string {
    return this.clientId;
  }

  public static createPkcePair(): { codeVerifier: string; codeChallenge: string } {
    const codeVerifier = crypto.randomBytes(32).toString('base64url');
    const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');
    return { codeVerifier, codeChallenge };
  }

  public buildAuthorizationUrl(params: {
    state: string;
    codeChallenge: string;
    redirectUri?: string;
  }): string {
    if (!this.isConfigured()) {
      throw new Error(
        'Google Sign-In is not configured on this Auth server (missing GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET).'
      );
    }
    const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
    url.searchParams.set('client_id', this.clientId);
    url.searchParams.set('redirect_uri', params.redirectUri || this.defaultRedirectUri);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('scope', 'openid email profile');
    url.searchParams.set('state', params.state);
    url.searchParams.set('code_challenge', params.codeChallenge);
    url.searchParams.set('code_challenge_method', 'S256');
    url.searchParams.set('access_type', 'online');
    url.searchParams.set('prompt', 'select_account');
    return url.toString();
  }

  public async verifyIdToken(idToken: string): Promise<OIDCProfile> {
    if (!this.clientId) {
      throw new Error('GOOGLE_CLIENT_ID is not configured.');
    }
    const { payload } = await jwtVerify(idToken, GOOGLE_JWKS, {
      issuer: ['https://accounts.google.com', 'accounts.google.com'],
      audience: this.clientId,
    });
    const email = typeof payload.email === 'string' ? payload.email.trim().toLowerCase() : '';
    const sub = typeof payload.sub === 'string' ? payload.sub : '';
    if (!sub || !email) {
      throw new Error('Google ID token is missing required sub or email claims.');
    }
    if (payload.email_verified !== true) {
      throw new Error('Google account email is not verified.');
    }
    return {
      sub,
      email,
      email_verified: true,
      name: typeof payload.name === 'string' ? payload.name : undefined,
      picture: typeof payload.picture === 'string' ? payload.picture : undefined,
    };
  }

  public async exchangeCode(
    code: string,
    codeVerifier?: string,
    redirectUri?: string
  ): Promise<OIDCProfile> {
    if (!this.isConfigured()) {
      throw new Error(
        'Google Sign-In is not configured on this Auth server (missing GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET).'
      );
    }

    const body = new URLSearchParams({
      code,
      client_id: this.clientId,
      client_secret: this.clientSecret,
      redirect_uri: redirectUri || this.defaultRedirectUri,
      grant_type: 'authorization_code',
    });
    if (codeVerifier) {
      body.set('code_verifier', codeVerifier);
    }

    const res = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`Google token exchange failed (${res.status}): ${errText}`);
    }

    const tokenJson = (await res.json()) as { id_token?: string };
    if (!tokenJson.id_token) {
      throw new Error('Google token response did not include an id_token.');
    }

    return await this.verifyIdToken(tokenJson.id_token);
  }
}
