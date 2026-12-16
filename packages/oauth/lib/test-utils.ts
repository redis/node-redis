import { createSign, generateKeyPairSync, randomUUID } from 'node:crypto';
import { createServer, IncomingMessage, Server } from 'node:http';
import { AddressInfo } from 'node:net';

/**
 * A minimal OAuth 2.0 authorization server for tests. It serves the discovery document, its key
 * set and a token endpoint that supports the `client_credentials` grant with a client secret.
 *
 * Its replies follow what a Keycloak server answers: the same fields, status codes, errors and
 * error descriptions, and access tokens with the same claims, signed with RS256.
 * `integration-tests/oauth-mock-contract.spec.ts` runs the same cases against this mock and
 * against a real Keycloak server, to keep the two from drifting apart.
 */
export class MockIdp {
  /** The token requests received, with how the client authenticated. */
  readonly tokenRequests: Array<Record<string, string> & { authentication: 'body' | 'header' | 'none' }> = [];
  readonly #keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
  #server: Server | undefined;
  #port = 0;
  #issued = 0;

  /** The only client this server knows. */
  clientId = 'service-client';
  clientSecret = 'service-client-secret';
  /** The `sub` claim of the client's tokens: the ID of its service account. */
  sub = '8f14e45f-ceea-467f-a9d1-0c1b2d3e4f50';
  audience = 'https://redis.example.com';
  /** Lifetime of issued access tokens, in seconds. */
  expiresIn = 300;
  /** The scopes issued when none are requested. */
  defaultScopes = ['profile', 'email'];
  /** Other scopes the client may request. They are issued in addition to the default ones. */
  optionalScopes = ['redis'];
  /** When set, token requests are answered with this OAuth error. */
  tokenError: string | undefined;
  /** The HTTP status of the reply when `tokenError` is set. */
  tokenErrorStatus = 400;
  /**
   * When set, token requests are answered with this HTTP status and a page that is not an OAuth
   * reply, as a proxy in front of the server does when the server is down.
   */
  outage: number | undefined;
  /** When true, `expires_in` is left out of the token reply. */
  omitExpiresIn = false;
  /** When set, the discovery document is answered with this status. */
  discoveryStatus: number | undefined;

  /** An `https` URL on a made-up host. Requests for it reach this server, see `MOCK_HOST`. */
  get issuer(): string {
    return `https://mock-idp-${this.#port}.test/realms/redis`;
  }

  async start(): Promise<void> {
    this.#server = createServer(async (req, res) => {
      const send = (status: number, body: unknown) => {
        res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify(body));
      };
      const path = new URL(req.url!, this.issuer).pathname;
      if (path.endsWith('/.well-known/openid-configuration')) {
        if (this.discoveryStatus) return send(this.discoveryStatus, { error: 'unavailable' });
        return send(200, {
          issuer: this.issuer,
          token_endpoint: `${this.issuer}/protocol/openid-connect/token`,
          jwks_uri: `${this.issuer}/protocol/openid-connect/certs`,
          grant_types_supported: ['client_credentials'],
          token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post']
        });
      }
      if (path.endsWith('/protocol/openid-connect/certs')) {
        return send(200, {
          keys: [{ ...this.#keys.publicKey.export({ format: 'jwk' }), kid: KEY_ID, alg: 'RS256', use: 'sig' }]
        });
      }
      if (path.endsWith('/protocol/openid-connect/token') && req.method === 'POST') {
        const form = Object.fromEntries(new URLSearchParams(await readBody(req)));
        const client = clientOf(req, form);
        this.tokenRequests.push({ ...form, authentication: client.authentication });
        if (this.outage) {
          res.writeHead(this.outage, { 'Content-Type': 'text/html' });
          return res.end('<html><body>The server is temporarily unavailable.</body></html>');
        }
        return send(...this.#token(form, client));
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

  /** An access token with the claims of a Keycloak access token for a service account. */
  #accessToken(scopes: string[]): string {
    const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const now = Math.floor(Date.now() / 1000);
    const content = `${part({ alg: 'RS256', typ: 'JWT', kid: KEY_ID })}.${part({
      exp: now + this.expiresIn,
      iat: now,
      jti: randomUUID(),
      iss: this.issuer,
      aud: this.audience,
      sub: this.sub,
      typ: 'Bearer',
      azp: this.clientId,
      acr: '1',
      scope: scopes.join(' '),
      email_verified: false,
      preferred_username: `service-account-${this.clientId}`,
      // not a Keycloak claim: the number of this token, for tests to tell tokens apart
      n: this.#issued
    })}`;
    return `${content}.${createSign('RSA-SHA256').update(content).sign(this.#keys.privateKey, 'base64url')}`;
  }

  #token(form: Record<string, string>, client: { id?: string; secret?: string }): [number, unknown] {
    const invalidClient = 'Invalid client or Invalid client credentials';
    if (client.id !== this.clientId) return oauthError(401, 'invalid_client', invalidClient);
    if (client.secret !== this.clientSecret) return oauthError(401, 'unauthorized_client', invalidClient);
    if (form.grant_type !== 'client_credentials') {
      return oauthError(400, 'unsupported_grant_type', 'Unsupported grant_type');
    }
    if (this.tokenError) return oauthError(this.tokenErrorStatus, this.tokenError, 'Refused by the test.');

    const requested = form.scope ? form.scope.split(' ') : [];
    const unknown = requested.filter(scope => !this.defaultScopes.includes(scope) && !this.optionalScopes.includes(scope));
    if (unknown.length > 0) return oauthError(400, 'invalid_scope', `Invalid scopes: ${unknown.join(' ')}`);
    const scopes = [...new Set([...requested, ...this.defaultScopes])];

    this.#issued++;
    return [200, {
      access_token: this.#accessToken(scopes),
      ...(!this.omitExpiresIn && { expires_in: this.expiresIn }),
      refresh_expires_in: 0,
      token_type: 'Bearer',
      'not-before-policy': 0,
      scope: scopes.join(' ')
    }];
  }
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

function oauthError(status: number, error: string, description: string): [number, unknown] {
  return [status, { error, error_description: description }];
}

/** Reads the client's credentials from the `Authorization` header or from the request body. */
function clientOf(req: IncomingMessage, form: Record<string, string>): {
  id?: string; secret?: string; authentication: 'body' | 'header' | 'none'
} {
  const basic = /^Basic (.+)$/.exec(req.headers.authorization ?? '');
  if (basic) {
    const [id, secret] = Buffer.from(basic[1], 'base64').toString().split(':').map(decodeURIComponent);
    return { id, secret, authentication: 'header' };
  }
  if (form.client_id !== undefined) {
    return { id: form.client_id, secret: form.client_secret, authentication: 'body' };
  }
  return { authentication: 'none' };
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
