import { createHash, createSign, generateKeyPairSync } from 'node:crypto';
import { createServer, IncomingMessage, Server } from 'node:http';
import { AddressInfo } from 'node:net';

/**
 * A minimal stand-in for an Okta authorization server, for tests. It serves the discovery
 * document, its key set and a token endpoint that supports the `authorization_code` (with PKCE)
 * and `refresh_token` grants.
 *
 * The replies to the `refresh_token` grant follow what a real Okta org answers: the same fields,
 * status codes, errors and error descriptions, and tokens with the same claims, signed with
 * RS256. `integration-tests/okta-mock-contract.spec.ts` runs the same cases against this mock and
 * against a real Okta org, to keep the two from drifting apart.
 */
export class MockIdp {
  readonly tokenRequests: Array<Record<string, string>> = [];
  /** Sign-ins started with `authorize()`, by authorization code. */
  readonly #codes = new Map<string, SignIn>();
  readonly #keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
  #server: Server | undefined;
  #port = 0;
  #issued = 0;
  #refreshToken = '';
  /** The scopes the user granted in the sign-in the refresh token comes from. */
  #grantedScopes = ['openid', 'offline_access'];

  /** The only client this server knows. */
  clientId = 'client-id';
  /** Lifetime of issued access tokens, in seconds. */
  expiresIn = 3600;
  sub = 'user@example.com';
  /** When set, the next refresh is answered with this OAuth error. */
  refreshError: string | undefined;
  /**
   * When true, every use of a refresh token replaces it. When false the refresh token stays valid
   * and the reply to a refresh carries the same one again, as Okta does.
   */
  rotateRefreshTokens = true;
  /**
   * When set, token requests are answered with this HTTP status: 429 when Okta limits the rate of
   * requests, 5xx when it fails on its side. Such a reply of a real Okta org was not observed, so
   * the body is the error format of the Okta API with the documented rate limit error.
   */
  tokenStatus: number | undefined;
  /**
   * When false, a sign-in returns no refresh token, as Okta does for an application without the
   * Refresh Token grant.
   */
  refreshTokenOnSignIn = true;
  /** When set, ID tokens carry this nonce and not the one of the authorization request. */
  idTokenNonce: string | undefined;

  /** An `https` URL on a made-up host. Requests for it reach this server, see `MOCK_HOST`. */
  get issuer(): string {
    return `https://mock-idp-${this.#port}.test/oauth2/default`;
  }

  /** Issues a refresh token as an earlier sign-in with the given scopes would have, and returns it. */
  issueRefreshToken(grantedScopes = ['openid', 'offline_access']): string {
    this.#grantedScopes = grantedScopes;
    this.#refreshToken = `refresh-${this.#issued}`;
    return this.#refreshToken;
  }

  async start(): Promise<void> {
    this.#server = createServer(async (req, res) => {
      const send = (status: number, body: unknown) => {
        res.writeHead(status, {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-cache, no-store',
          Pragma: 'no-cache'
        });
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
        if (this.tokenStatus) {
          return send(this.tokenStatus, {
            errorCode: 'E0000047',
            errorSummary: 'API call exceeded rate limit due to too many requests.',
            errorLink: 'E0000047',
            errorId: 'mock-error-id',
            errorCauses: []
          });
        }
        return send(...this.#token(form));
      }
      send(404, { error: 'not_found' });
    });
    await new Promise<void>(resolve => this.#server!.listen(0, 'localhost', resolve));
    this.#port = (this.#server.address() as AddressInfo).port;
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
      nonce: params.get('nonce'),
      scopes: (params.get('scope') ?? 'openid offline_access').split(' ')
    });
    const redirect = new URL(params.get('redirect_uri')!);
    redirect.searchParams.set('code', code);
    redirect.searchParams.set('state', params.get('state')!);
    return redirect.href;
  }

  /** Signs a JWT with the key served at `/v1/keys`. */
  #sign(claims: Record<string, unknown>): string {
    const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const content = `${part({ kid: KEY_ID, alg: 'RS256' })}.${part(claims)}`;
    return `${content}.${createSign('RSA-SHA256').update(content).sign(this.#keys.privateKey, 'base64url')}`;
  }

  /** An access token with the claims of an Okta access token. */
  #accessToken(scopes: string[]): string {
    const now = Math.floor(Date.now() / 1000);
    return this.#sign({
      ver: 1,
      jti: `AT.mock-${this.#issued}`,
      iss: this.issuer,
      aud: 'api://default',
      iat: now,
      exp: now + this.expiresIn,
      cid: this.clientId,
      uid: 'mock-user-id',
      scp: scopes,
      auth_time: now,
      sub: this.sub,
      // not an Okta claim: the number of this token, for tests to tell tokens apart
      n: this.#issued
    });
  }

  /** An ID token with the claims of an Okta ID token. Only a sign-in has a nonce. */
  #idToken(nonce: string | null, accessToken: string): string {
    const now = Math.floor(Date.now() / 1000);
    return this.#sign({
      sub: this.sub,
      ver: 1,
      iss: this.issuer,
      aud: this.clientId,
      iat: now,
      exp: now + this.expiresIn,
      jti: `ID.mock-${this.#issued}`,
      amr: ['pwd'],
      idp: 'mock-idp-id',
      ...(nonce !== null && { nonce: this.idTokenNonce ?? nonce }),
      auth_time: now,
      // the left half of the access token's hash, which the Okta SDK checks
      at_hash: createHash('sha256').update(accessToken).digest().subarray(0, 16).toString('base64url')
    });
  }

  #token(form: Record<string, string>): [number, unknown] {
    if (form.client_id !== this.clientId) {
      // Okta answers an unknown client in the format of its own API, not in the OAuth 2.0 one
      return [400, {
        errorCode: 'invalid_client',
        errorSummary: 'Invalid value for \'client_id\' parameter.',
        errorLink: 'invalid_client',
        errorId: 'mock-error-id',
        errorCauses: []
      }];
    }

    let signIn: SignIn | undefined;
    if (form.grant_type === 'authorization_code') {
      signIn = this.#codes.get(form.code);
      this.#codes.delete(form.code);
      const challenge = createHash('sha256').update(form.code_verifier ?? '').digest('base64url');
      if (!signIn || signIn.challenge !== challenge || signIn.redirectUri !== form.redirect_uri) {
        // The description is Okta's reply to an unknown code. Its replies to a wrong verifier or
        // redirect URI were not observed, so the same one is used for them.
        return oauthError('invalid_grant', 'The authorization code is invalid or has expired.');
      }
      this.#grantedScopes = signIn.scopes;
    } else if (form.grant_type === 'refresh_token') {
      if (this.refreshError) return oauthError(this.refreshError, 'Refused by the test.');
      if (form.refresh_token !== this.#refreshToken) {
        return oauthError('invalid_grant', 'The refresh token is invalid or expired.');
      }
    } else {
      return oauthError(
        'unsupported_grant_type',
        'The authorization grant type is not supported by the authorization server. ' +
        'Configured grant types: [refresh_token, authorization_code].'
      );
    }

    // without a scope parameter Okta issues the scopes that were granted
    const scopes = form.scope ? form.scope.split(' ') : this.#grantedScopes;
    const denied = scopes.filter(scope => !this.#grantedScopes.includes(scope));
    if (denied.length > 0) {
      return oauthError(
        'access_denied',
        'Some of the scopes requested for the refresh request were not granted in the original ' +
        `authorize request. Denied scopes: ${denied.join(', ')}.`
      );
    }

    this.#issued++;
    if (form.grant_type === 'authorization_code' || this.rotateRefreshTokens) {
      this.#refreshToken = `refresh-${this.#issued}`;
    }
    const accessToken = this.#accessToken(scopes);
    const withRefreshToken = scopes.includes('offline_access') &&
      (form.grant_type !== 'authorization_code' || this.refreshTokenOnSignIn);
    return [200, {
      token_type: 'Bearer',
      expires_in: this.expiresIn,
      access_token: accessToken,
      scope: scopes.join(' '),
      ...(withRefreshToken && { refresh_token: this.#refreshToken }),
      // Okta issues an ID token with every access token that has the `openid` scope
      ...(scopes.includes('openid') && { id_token: this.#idToken(signIn?.nonce ?? null, accessToken) })
    }];
  }
}

type SignIn = { challenge: string; redirectUri: string; nonce: string | null; scopes: string[] };

function oauthError(error: string, description: string): [number, unknown] {
  return [400, { error, error_description: description }];
}

const KEY_ID = 'mock-key';

/**
 * The identity provider library accepts only `https` issuers, and the mock is a plain `http`
 * server. So that the package needs no option for insecure issuers, the mock gives itself an
 * `https` issuer on a made-up host, and the `fetch` of the test process sends requests for such a
 * host to the mock's port.
 */
const MOCK_HOST = /^mock-idp-(\d+)\.test$/;
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  const port = MOCK_HOST.exec(url.hostname)?.[1];
  if (port === undefined) return realFetch(input, init);

  const target = `http://localhost:${port}${url.pathname}${url.search}`;
  if (!(input instanceof Request)) return realFetch(target, init);
  return realFetch(target, {
    method: input.method,
    headers: input.headers,
    body: input.body === null ? undefined : await input.arrayBuffer(),
    signal: input.signal
  });
};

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
