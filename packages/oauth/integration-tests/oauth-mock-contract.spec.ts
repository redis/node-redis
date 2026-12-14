import { strict as assert } from 'node:assert';
import { setTimeout } from 'node:timers/promises';
import { OAuthCredentialsProviderFactory } from '../lib/oauth-credentials-provider-factory';
import { MockIdp } from '../lib/test-utils';

/**
 * The unit tests run against `MockIdp`, a stand-in for an authorization server that is modelled
 * on Keycloak. These tests keep it honest for the Client Credentials flow: every case below runs
 * twice with the same assertions, once against the mock and once against a real Keycloak server.
 *
 * The Keycloak half is skipped unless OAUTH_ISSUER, OAUTH_CLIENT_ID, OAUTH_CLIENT_SECRET and
 * OAUTH_USERNAME are set (see oauth-integration.spec.ts). It assumes a client with a service
 * account whose default scopes are `profile email`, and access tokens that live for 300 seconds.
 */
type Target = {
  issuer: string;
  clientId: string;
  clientSecret: string;
  username: string;
};

/** A reply of the token endpoint: a token or an error. The fields the tests read as strings are typed. */
type TokenReply = Record<string, unknown> & {
  access_token: string;
  scope: string;
};

const env = process.env;
const configured = Boolean(env.OAUTH_ISSUER && env.OAUTH_CLIENT_ID && env.OAUTH_CLIENT_SECRET && env.OAUTH_USERNAME);

const INVALID_CLIENT = 'Invalid client or Invalid client credentials';

function decode(part: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(part, 'base64url').toString());
}

function contract(target: () => Target) {
  async function tokenRequest(form: Record<string, string>, headers: Record<string, string> = {}) {
    const { token_endpoint } = await (await fetch(`${target().issuer}/.well-known/openid-configuration`)).json() as
      { token_endpoint: string };
    const response = await fetch(token_endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json', ...headers },
      body: new URLSearchParams({ grant_type: 'client_credentials', ...form })
    });
    return {
      status: response.status,
      contentType: response.headers.get('content-type'),
      cacheControl: response.headers.get('cache-control'),
      body: await response.json() as TokenReply
    };
  }

  const secretInBody = (overrides: Record<string, string> = {}) =>
    tokenRequest({ client_id: target().clientId, client_secret: target().clientSecret, ...overrides });

  const basic = (id: string, secret: string) =>
    ({ Authorization: `Basic ${Buffer.from(`${id}:${secret}`).toString('base64')}` });

  function createProvider(overrides: { clientSecret?: string, scopes?: string[], clientAuthentication?: 'client_secret_basic' } = {}) {
    return OAuthCredentialsProviderFactory.createForClientCredentials({
      issuer: target().issuer,
      clientId: target().clientId,
      clientSecret: overrides.clientSecret ?? target().clientSecret,
      clientAuthentication: overrides.clientAuthentication,
      scopes: overrides.scopes,
      // renew about every two seconds, given tokens that live for 300 seconds
      tokenManagerConfig: { expirationRefreshRatio: 2000 / 300_000 }
    });
  }

  describe('discovery', () => {
    it('offers the client credentials grant with a client secret in the body or the header', async () => {
      const metadata = await (await fetch(`${target().issuer}/.well-known/openid-configuration`)).json() as
        Record<string, string[]>;

      assert.equal(metadata.issuer, target().issuer);
      assert.ok(metadata.grant_types_supported.includes('client_credentials'));
      assert.ok(metadata.token_endpoint_auth_methods_supported.includes('client_secret_post'));
      assert.ok(metadata.token_endpoint_auth_methods_supported.includes('client_secret_basic'));
    });
  });

  describe('token endpoint', () => {
    it('answers with the same fields, and no refresh token', async () => {
      const { status, contentType, cacheControl, body } = await secretInBody();

      assert.equal(status, 200);
      assert.equal(contentType, 'application/json');
      assert.equal(cacheControl, 'no-store');
      assert.deepEqual(
        Object.keys(body).sort(),
        ['access_token', 'expires_in', 'not-before-policy', 'refresh_expires_in', 'scope', 'token_type']
      );
      assert.equal(body.token_type, 'Bearer');
      assert.equal(body.expires_in, 300);
      assert.equal(body.scope, 'profile email');
    });

    it('accepts the client secret in the Authorization header', async () => {
      const { status, body } = await tokenRequest({}, basic(target().clientId, target().clientSecret));

      assert.equal(status, 200);
      assert.equal(body.scope, 'profile email');
    });

    it('issues an RS256 access token with the claims of a service account', async () => {
      const { body } = await secretInBody();
      const [header, claims] = body.access_token.split('.').slice(0, 2).map(decode);

      assert.deepEqual(Object.keys(header).sort(), ['alg', 'kid', 'typ']);
      assert.equal(header.alg, 'RS256');
      // `n` is the mock's own counter
      assert.deepEqual(
        Object.keys(claims).filter(claim => claim !== 'n').sort(),
        ['acr', 'aud', 'azp', 'email_verified', 'exp', 'iat', 'iss', 'jti', 'preferred_username', 'scope', 'sub', 'typ']
      );
      assert.equal(claims.iss, target().issuer);
      assert.equal(claims.sub, target().username);
      assert.equal(claims.azp, target().clientId);
      assert.equal(claims.scope, 'profile email');
      assert.equal(claims.exp as number - (claims.iat as number), 300);
    });

    it('issues a different access token for every request', async () => {
      const [first, second] = [await secretInBody(), await secretInBody()];

      assert.notEqual(first.body.access_token, second.body.access_token);
    });

    it('refuses a wrong client secret, in the body and in the header', async () => {
      for (const reply of [
        await secretInBody({ client_secret: 'wrong' }),
        await tokenRequest({}, basic(target().clientId, 'wrong'))
      ]) {
        assert.equal(reply.status, 401);
        assert.deepEqual(reply.body, { error: 'unauthorized_client', error_description: INVALID_CLIENT });
      }
    });

    it('refuses a request without a client secret', async () => {
      const { status, body } = await tokenRequest({ client_id: target().clientId });

      assert.equal(status, 401);
      assert.deepEqual(body, { error: 'unauthorized_client', error_description: INVALID_CLIENT });
    });

    it('refuses an unknown client, and a request without a client', async () => {
      for (const reply of [await secretInBody({ client_id: 'nobody' }), await tokenRequest({})]) {
        assert.equal(reply.status, 401);
        assert.deepEqual(reply.body, { error: 'invalid_client', error_description: INVALID_CLIENT });
      }
    });

    it('refuses an unknown scope', async () => {
      const { status, body } = await secretInBody({ scope: 'nonexistent' });

      assert.equal(status, 400);
      assert.deepEqual(body, { error: 'invalid_scope', error_description: 'Invalid scopes: nonexistent' });
    });

    it('refuses an unknown grant type', async () => {
      const { status, body } = await secretInBody({ grant_type: 'something_else' });

      assert.equal(status, 400);
      assert.deepEqual(body, { error: 'unsupported_grant_type', error_description: 'Unsupported grant_type' });
    });
  });

  describe('createForClientCredentials', () => {
    const listener = { onNext: () => {}, onError: () => {} };

    it('gets the first token and maps it to the sub claim', async () => {
      const [credentials, subscription] = await createProvider().subscribe(listener);
      subscription.dispose();

      assert.equal(credentials.username, target().username);
      assert.equal(credentials.password!.split('.').length, 3);
    });

    it('gets a token with the client secret in the Authorization header', async () => {
      const [credentials, subscription] = await createProvider({ clientAuthentication: 'client_secret_basic' })
        .subscribe(listener);
      subscription.dispose();

      assert.equal(credentials.username, target().username);
    });

    it('renews with a new access token every time', async () => {
      const passwords: string[] = [];
      const errors: Error[] = [];
      const [first, subscription] = await createProvider().subscribe({
        onNext: credentials => { passwords.push(credentials.password!); },
        onError: error => { errors.push(error); }
      });

      try {
        const deadline = Date.now() + 15_000;
        while (passwords.length < 2 && Date.now() < deadline) await setTimeout(100);
      } finally {
        subscription.dispose();
      }

      assert.deepEqual(errors, []);
      assert.ok(passwords.length >= 2, `expected at least 2 renewals, got ${passwords.length}`);
      assert.equal(new Set([first.password, ...passwords]).size, passwords.length + 1, 'a renewal returned the same access token');
    });

    it('rejects a wrong client secret', async () => {
      await assert.rejects(createProvider({ clientSecret: 'wrong' }).subscribe(listener), {
        name: 'OAuthTokenError',
        message: `unauthorized_client: ${INVALID_CLIENT}`
      });
    });

    it('rejects an unknown scope', async () => {
      await assert.rejects(createProvider({ scopes: ['nonexistent'] }).subscribe(listener), {
        name: 'OAuthTokenError',
        message: 'invalid_scope: Invalid scopes: nonexistent'
      });
    });
  });
}

describe('The mock identity provider behaves like Keycloak for the Client Credentials flow', function () {
  this.timeout(60_000);

  describe('MockIdp', () => {
    const idp = new MockIdp();
    let target: Target;

    before(async () => {
      await idp.start();
      target = { issuer: idp.issuer, clientId: idp.clientId, clientSecret: idp.clientSecret, username: idp.sub };
    });
    after(() => idp.stop());

    contract(() => target);
  });

  describe('Keycloak', () => {
    before(function () {
      if (!configured) this.skip();
    });

    contract(() => ({
      issuer: env.OAUTH_ISSUER!,
      clientId: env.OAUTH_CLIENT_ID!,
      clientSecret: env.OAUTH_CLIENT_SECRET!,
      username: env.OAUTH_USERNAME!
    }));
  });
});
