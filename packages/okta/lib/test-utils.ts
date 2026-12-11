import { createHash } from 'node:crypto';
import { createServer, IncomingMessage, Server } from 'node:http';
import { AddressInfo } from 'node:net';

/**
 * A minimal OAuth 2.0 authorization server for tests. It serves the discovery document, an empty
 * key set and a token endpoint that supports the `authorization_code` (with PKCE) and
 * `refresh_token` grants. Access tokens are JWT-shaped but unsigned.
 */
export class MockIdp {
  readonly tokenRequests: Array<Record<string, string>> = [];
  /** Sign-ins started with `authorize()`, by authorization code. */
  readonly #codes = new Map<string, { challenge: string; redirectUri: string }>();
  #server: Server | undefined;
  #issued = 0;
  #refreshToken = '';

  /** Lifetime of issued access tokens, in seconds. */
  expiresIn = 3600;
  sub = 'user@example.com';
  /** When set, the next refresh is answered with this OAuth error. */
  refreshError: string | undefined;
  /**
   * When true, every use of a refresh token replaces it. When false the refresh token stays valid
   * and is left out of the reply to a refresh.
   */
  rotateRefreshTokens = true;

  get issuer(): string {
    const { port } = this.#server!.address() as AddressInfo;
    return `http://localhost:${port}/oauth2/default`;
  }

  /** Issues a refresh token as an earlier sign-in would have, and returns it. */
  issueRefreshToken(): string {
    this.#refreshToken = `refresh-${this.#issued}`;
    return this.#refreshToken;
  }

  async start(): Promise<void> {
    this.#server = createServer(async (req, res) => {
      const send = (status: number, body: unknown) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      const path = new URL(req.url!, this.issuer).pathname;
      if (path.endsWith('/.well-known/openid-configuration')) {
        return send(200, {
          issuer: this.issuer,
          authorization_endpoint: `${this.issuer}/v1/authorize`,
          token_endpoint: `${this.issuer}/v1/token`,
          jwks_uri: `${this.issuer}/v1/keys`
        });
      }
      if (path.endsWith('/v1/keys')) return send(200, { keys: [] });
      if (path.endsWith('/v1/token') && req.method === 'POST') {
        const form = Object.fromEntries(new URLSearchParams(await readBody(req)));
        this.tokenRequests.push(form);
        return send(...this.#token(form));
      }
      send(404, { error: 'not_found' });
    });
    await new Promise<void>(resolve => this.#server!.listen(0, 'localhost', resolve));
  }

  async stop(): Promise<void> {
    this.#server?.closeAllConnections();
    await new Promise(resolve => this.#server?.close(resolve));
  }

  /**
   * Plays the browser and the sign-in page: takes the authorization URL and returns the URL the
   * browser would be redirected back to.
   */
  authorize(authCodeUrl: string): string {
    const params = new URL(authCodeUrl).searchParams;
    const code = `code-${this.#codes.size + 1}`;
    this.#codes.set(code, {
      challenge: params.get('code_challenge')!,
      redirectUri: params.get('redirect_uri')!
    });
    const redirect = new URL(params.get('redirect_uri')!);
    redirect.searchParams.set('code', code);
    redirect.searchParams.set('state', params.get('state')!);
    return redirect.href;
  }

  #token(form: Record<string, string>): [number, unknown] {
    if (form.grant_type === 'authorization_code') {
      const signIn = this.#codes.get(form.code);
      this.#codes.delete(form.code);
      const challenge = createHash('sha256').update(form.code_verifier ?? '').digest('base64url');
      if (!signIn || signIn.challenge !== challenge || signIn.redirectUri !== form.redirect_uri) {
        return [400, { error: 'invalid_grant' }];
      }
    } else if (form.grant_type === 'refresh_token') {
      if (this.refreshError) return [400, { error: this.refreshError }];
      if (form.refresh_token !== this.#refreshToken) return [400, { error: 'invalid_grant' }];
    } else {
      return [400, { error: 'unsupported_grant_type' }];
    }

    this.#issued++;
    const rotate = form.grant_type === 'authorization_code' || this.rotateRefreshTokens;
    if (rotate) this.#refreshToken = `refresh-${this.#issued}`;
    return [200, {
      token_type: 'Bearer',
      expires_in: this.expiresIn,
      scope: form.scope ?? 'openid offline_access',
      access_token: jwt({ sub: this.sub, n: this.#issued }),
      ...(rotate && { refresh_token: this.#refreshToken })
    }];
  }
}

/** Builds an unsigned, JWT-shaped token with the given claims. */
export function jwt(claims: Record<string, unknown>): string {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${part({ alg: 'none' })}.${part(claims)}.signature`;
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks).toString();
}
