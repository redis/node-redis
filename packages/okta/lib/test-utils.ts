import { createHash, createSign, generateKeyPairSync } from 'node:crypto';
import { createServer, IncomingMessage, Server } from 'node:http';
import { AddressInfo } from 'node:net';

/**
 * A minimal OAuth 2.0 authorization server for tests. It serves the discovery document, its key
 * set and a token endpoint that supports the `authorization_code` (with PKCE) and `refresh_token`
 * grants. Access tokens are JWT-shaped but unsigned. A sign-in also returns a signed ID token
 * with the `nonce` of the authorization request, as Okta does.
 */
export class MockIdp {
  readonly tokenRequests: Array<Record<string, string>> = [];
  /** Sign-ins started with `authorize()`, by authorization code. */
  readonly #codes = new Map<string, { challenge: string; redirectUri: string; nonce: string | null }>();
  readonly #keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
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
  /** When set, ID tokens carry this nonce and not the one of the authorization request. */
  idTokenNonce: string | undefined;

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
      if (path.endsWith('/v1/keys')) {
        return send(200, {
          keys: [{ ...this.#keys.publicKey.export({ format: 'jwk' }), kid: KEY_ID, alg: 'RS256', use: 'sig' }]
        });
      }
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
      redirectUri: params.get('redirect_uri')!,
      nonce: params.get('nonce')
    });
    const redirect = new URL(params.get('redirect_uri')!);
    redirect.searchParams.set('code', code);
    redirect.searchParams.set('state', params.get('state')!);
    return redirect.href;
  }

  #idToken(clientId: string, nonce: string | null, accessToken: string): string {
    const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const now = Math.floor(Date.now() / 1000);
    const content = `${part({ alg: 'RS256', kid: KEY_ID })}.${part({
      iss: this.issuer,
      aud: clientId,
      sub: this.sub,
      iat: now,
      exp: now + this.expiresIn,
      // the left half of the access token's hash, which the Okta SDK checks
      at_hash: createHash('sha256').update(accessToken).digest().subarray(0, 16).toString('base64url'),
      ...(nonce !== null && { nonce: this.idTokenNonce ?? nonce })
    })}`;
    return `${content}.${createSign('RSA-SHA256').update(content).sign(this.#keys.privateKey, 'base64url')}`;
  }

  #token(form: Record<string, string>): [number, unknown] {
    let signIn: { challenge: string; redirectUri: string; nonce: string | null } | undefined;
    if (form.grant_type === 'authorization_code') {
      signIn = this.#codes.get(form.code);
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
    const accessToken = jwt({ sub: this.sub, n: this.#issued });
    return [200, {
      token_type: 'Bearer',
      expires_in: this.expiresIn,
      scope: form.scope ?? 'openid offline_access',
      access_token: accessToken,
      ...(rotate && { refresh_token: this.#refreshToken }),
      ...(signIn && { id_token: this.#idToken(form.client_id, signIn.nonce, accessToken) })
    }];
  }
}

const KEY_ID = 'mock-key';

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
