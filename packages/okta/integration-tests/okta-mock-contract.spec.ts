import { strict as assert } from 'node:assert';
import { setTimeout } from 'node:timers/promises';
import { OktaCredentialsProviderFactory, OktaFlowHelper } from '../lib/okta-credentials-provider-factory';
import { MockIdp } from '../lib/test-utils';

/**
 * The unit tests run against `MockIdp`, a stand-in for an Okta authorization server. These tests
 * keep it honest for the Refresh Token grant: every case below runs twice with the same
 * assertions, once against the mock and once against a real Okta org.
 *
 * The Okta half is skipped unless OKTA_ISSUER, OKTA_CLIENT_ID, OKTA_REFRESH_TOKEN and
 * OKTA_USERNAME are set (see okta-integration.spec.ts). It assumes an Okta application that does
 * not rotate refresh tokens, and a refresh token granted the scopes `openid offline_access`.
 */
type Target = {
  issuer: string;
  clientId: string;
  refreshToken: string;
  username: string;
};

/** A reply of the token endpoint: tokens or an error. The fields the tests read as strings are typed. */
type TokenReply = Record<string, unknown> & {
  access_token: string;
  id_token: string;
  scope: string;
  error_description: string;
};

const env = process.env;
const configured = Boolean(env.OKTA_ISSUER && env.OKTA_CLIENT_ID && env.OKTA_REFRESH_TOKEN && env.OKTA_USERNAME);

/** Renew about every two seconds, given tokens that live for an hour. */
const EXPIRATION_REFRESH_RATIO = 2000 / 3_600_000;

function decode(part: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(part, 'base64url').toString());
}

function contract(target: () => Target) {
  async function tokenRequest(form: Record<string, string>) {
    const response = await fetch(`${target().issuer}/v1/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams(form)
    });
    return {
      status: response.status,
      contentType: response.headers.get('content-type'),
      cacheControl: response.headers.get('cache-control'),
      body: await response.json() as TokenReply
    };
  }

  function refresh(overrides: Record<string, string> = {}) {
    const { clientId, refreshToken } = target();
    return tokenRequest({ grant_type: 'refresh_token', client_id: clientId, refresh_token: refreshToken, ...overrides });
  }

  function createProvider(overrides: { refreshToken?: string, clientId?: string, scopes?: string[] } = {}) {
    const refreshTokenChanges: string[] = [];
    const provider = OktaCredentialsProviderFactory.createForRefreshToken({
      issuer: target().issuer,
      clientId: overrides.clientId ?? target().clientId,
      refreshToken: overrides.refreshToken ?? target().refreshToken,
      scopes: overrides.scopes,
      onRefreshTokenChange: refreshToken => refreshTokenChanges.push(refreshToken),
      tokenManagerConfig: { expirationRefreshRatio: EXPIRATION_REFRESH_RATIO }
    });
    return { provider, refreshTokenChanges };
  }

  describe('token endpoint', () => {
    it('answers a refresh with the same fields, and the same refresh token again', async () => {
      const { status, contentType, cacheControl, body } = await refresh({ scope: 'openid offline_access' });

      assert.equal(status, 200);
      assert.equal(contentType, 'application/json');
      assert.equal(cacheControl, 'no-cache, no-store');
      assert.deepEqual(
        Object.keys(body).sort(),
        ['access_token', 'expires_in', 'id_token', 'refresh_token', 'scope', 'token_type']
      );
      assert.equal(body.token_type, 'Bearer');
      assert.equal(body.expires_in, 3600);
      // Okta does not keep the order of the requested scopes
      assert.deepEqual(body.scope.split(' ').sort(), ['offline_access', 'openid']);
      assert.equal(body.refresh_token, target().refreshToken);
    });

    it('issues an RS256 access token with the claims of an Okta access token', async () => {
      const { body } = await refresh({ scope: 'openid offline_access' });
      const [header, claims] = body.access_token.split('.').slice(0, 2).map(decode);

      assert.deepEqual(Object.keys(header).sort(), ['alg', 'kid']);
      assert.equal(header.alg, 'RS256');
      // `n` is the mock's own counter
      assert.deepEqual(
        Object.keys(claims).filter(claim => claim !== 'n').sort(),
        ['aud', 'auth_time', 'cid', 'exp', 'iat', 'iss', 'jti', 'scp', 'sub', 'uid', 'ver']
      );
      assert.equal(claims.iss, target().issuer);
      assert.equal(claims.aud, 'api://default');
      assert.equal(claims.cid, target().clientId);
      assert.equal(claims.sub, target().username);
      assert.deepEqual([...claims.scp as string[]].sort(), ['offline_access', 'openid']);
      assert.equal(claims.exp as number - (claims.iat as number), 3600);
    });

    it('issues an RS256 ID token for the client, without a nonce', async () => {
      const { body } = await refresh({ scope: 'openid offline_access' });
      const [header, claims] = body.id_token.split('.').slice(0, 2).map(decode);

      assert.equal(header.alg, 'RS256');
      assert.deepEqual(
        Object.keys(claims).sort(),
        ['amr', 'at_hash', 'aud', 'auth_time', 'exp', 'iat', 'idp', 'iss', 'jti', 'sub', 'ver']
      );
      assert.equal(claims.iss, target().issuer);
      assert.equal(claims.aud, target().clientId);
    });

    it('signs the tokens with a key of its key set', async () => {
      const { body } = await refresh();
      const { kid } = decode(body.access_token.split('.')[0]);
      const { keys } = await (await fetch(`${target().issuer}/v1/keys`)).json() as { keys: Array<Record<string, string>> };
      const key = keys.find(candidate => candidate.kid === kid);

      assert.ok(key, 'the key of the access token is not in the key set');
      assert.deepEqual(Object.keys(key).sort(), ['alg', 'e', 'kid', 'kty', 'n', 'use']);
    });

    it('issues the granted scopes when none are requested', async () => {
      const { status, body } = await refresh();

      assert.equal(status, 200);
      assert.deepEqual(body.scope.split(' ').sort(), ['offline_access', 'openid']);
      assert.ok(body.id_token);
    });

    it('leaves out the ID token without the openid scope', async () => {
      const { status, body } = await refresh({ scope: 'offline_access' });

      assert.equal(status, 200);
      assert.deepEqual(Object.keys(body).sort(), ['access_token', 'expires_in', 'refresh_token', 'scope', 'token_type']);
      assert.equal(body.scope, 'offline_access');
    });

    it('refuses scopes that were not granted', async () => {
      const { status, body } = await refresh({ scope: 'openid offline_access profile email' });

      assert.equal(status, 400);
      assert.deepEqual(Object.keys(body).sort(), ['error', 'error_description']);
      assert.equal(body.error, 'access_denied');
      // Okta lists the denied scopes in no fixed order
      assert.match(body.error_description, new RegExp(
        '^Some of the scopes requested for the refresh request were not granted in the original ' +
        'authorize request\\. Denied scopes: (profile, email|email, profile)\\.$'
      ));
    });

    it('refuses an unknown refresh token', async () => {
      const { status, contentType, body } = await refresh({ refresh_token: 'unknown' });

      assert.equal(status, 400);
      assert.equal(contentType, 'application/json');
      assert.deepEqual(body, { error: 'invalid_grant', error_description: 'The refresh token is invalid or expired.' });
    });

    it('refuses a request without a refresh token', async () => {
      const { status, body } = await tokenRequest({ grant_type: 'refresh_token', client_id: target().clientId });

      assert.equal(status, 400);
      assert.deepEqual(body, { error: 'invalid_grant', error_description: 'The refresh token is invalid or expired.' });
    });

    it('refuses an unknown client, in the error format of the Okta API', async () => {
      const { status, body } = await refresh({ client_id: 'not-a-client' });

      assert.equal(status, 400);
      assert.deepEqual(Object.keys(body).sort(), ['errorCauses', 'errorCode', 'errorId', 'errorLink', 'errorSummary']);
      assert.equal(body.errorCode, 'invalid_client');
      assert.equal(body.errorSummary, 'Invalid value for \'client_id\' parameter.');
    });

    it('refuses an unknown grant type', async () => {
      const { status, body } = await tokenRequest({ grant_type: 'something_else', client_id: target().clientId });

      assert.equal(status, 400);
      assert.equal(body.error, 'unsupported_grant_type');
      assert.match(body.error_description, /^The authorization grant type is not supported by the authorization server\. Configured grant types: \[.+\]\.$/);
    });

    it('refuses an unknown authorization code', async () => {
      const { status, body } = await tokenRequest({
        grant_type: 'authorization_code',
        client_id: target().clientId,
        code: 'unknown',
        code_verifier: 'x'.repeat(43),
        redirect_uri: 'http://localhost:3000/redirect'
      });

      assert.equal(status, 400);
      assert.deepEqual(body, { error: 'invalid_grant', error_description: 'The authorization code is invalid or has expired.' });
    });
  });

  describe('createForRefreshToken', () => {
    it('gets the first token and maps it to the sub claim', async () => {
      const { provider } = createProvider();
      const [credentials, subscription] = await provider.subscribe({ onNext: () => {}, onError: () => {} });
      subscription.dispose();

      assert.equal(credentials.username, target().username);
      assert.equal(credentials.password!.split('.').length, 3);
    });

    it('renews with the same refresh token and reports no change', async () => {
      const { provider, refreshTokenChanges } = createProvider();
      const passwords: string[] = [];
      const errors: Error[] = [];
      const [first, subscription] = await provider.subscribe({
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
      assert.deepEqual(refreshTokenChanges, []);
    });

    it('accepts scopes within the granted ones', async () => {
      const { provider } = createProvider({ scopes: ['offline_access'] });
      const [credentials, subscription] = await provider.subscribe({ onNext: () => {}, onError: () => {} });
      subscription.dispose();

      assert.equal(credentials.username, target().username);
    });

    it('rejects scopes that were not granted', async () => {
      const { provider } = createProvider({ scopes: ['openid', 'offline_access', 'profile'] });

      await assert.rejects(provider.subscribe({ onNext: () => {}, onError: () => {} }), /access_denied/);
    });

    it('rejects an unknown refresh token', async () => {
      const { provider } = createProvider({ refreshToken: 'unknown' });

      await assert.rejects(provider.subscribe({ onNext: () => {}, onError: () => {} }), /invalid_grant/);
    });

    it('rejects an unknown client', async () => {
      const { provider } = createProvider({ clientId: 'not-a-client' });

      // the Okta SDK does not recognize Okta's reply to an unknown client as an OAuth 2.0 error
      await assert.rejects(provider.subscribe({ onNext: () => {}, onError: () => {} }), /Invalid token response/);
    });
  });
}

describe('The mock identity provider behaves like Okta for the Refresh Token grant', function () {
  this.timeout(60_000);

  describe('MockIdp', () => {
    const idp = new MockIdp();
    let target: Target;

    // the mock is served over http, which the Okta SDK refuses unless told otherwise
    const createHelper = OktaFlowHelper.create;
    before(async () => {
      OktaFlowHelper.create = params => createHelper({ ...params, allowHTTP: true });
      idp.rotateRefreshTokens = false;
      await idp.start();
      target = { issuer: idp.issuer, clientId: idp.clientId, refreshToken: idp.issueRefreshToken(), username: idp.sub };
    });
    after(async () => {
      OktaFlowHelper.create = createHelper;
      await idp.stop();
    });

    contract(() => target);
  });

  describe('Okta', () => {
    before(function () {
      if (!configured) this.skip();
    });

    contract(() => ({
      issuer: env.OKTA_ISSUER!,
      clientId: env.OKTA_CLIENT_ID!,
      refreshToken: env.OKTA_REFRESH_TOKEN!,
      username: env.OKTA_USERNAME!
    }));
  });
});
