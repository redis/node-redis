import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { setTimeout } from 'node:timers/promises';
import { createClient, RedisClientOptions } from '@redis/client';
import { BasicAuth } from '@redis/client/dist/lib/authx';
import { OktaCredentialsProviderFactory } from '../lib/okta-credentials-provider-factory';
import { OktaToken } from '../lib/okta-identity-provider';

/**
 * These tests need a real Okta authorization server and a Redis database that accepts its tokens.
 * They are skipped unless the environment below is set:
 *
 *   OKTA_ISSUER          issuer URL, e.g. https://example.okta.com/oauth2/default
 *   OKTA_CLIENT_ID       client ID of the Okta application
 *   OKTA_REFRESH_TOKEN   a refresh token of a signed-in user, issued to that application
 *   OKTA_USERNAME        the user's login, which is the `sub` claim of the access token
 *   REDIS_HOST           default: localhost
 *   REDIS_PORT           default: 12000
 *   REDIS_CA_CERT        path of the CA certificate of the database (PEM). Without it the server
 *                        certificate is not verified.
 *
 * Access tokens are assumed to live for an hour, the Okta default.
 *
 * Every test starts from OKTA_REFRESH_TOKEN, so the Okta application must not rotate refresh
 * tokens ("Refresh token behavior: Use persistent token"). With rotation, the first test uses
 * the token up and the others fail with `invalid_grant`.
 */
const env = process.env;
const configured = Boolean(env.OKTA_ISSUER && env.OKTA_CLIENT_ID && env.OKTA_REFRESH_TOKEN && env.OKTA_USERNAME);

/** Renew about every two seconds, given tokens that live for an hour. */
const RENEW_EVERY_MS = 2000;
const EXPIRATION_REFRESH_RATIO = RENEW_EVERY_MS / 3_600_000;

describe('Okta Integration Tests', function () {
  this.timeout(60_000);

  before(function () {
    if (!configured) this.skip();
  });

  function createProvider(credentialsMapper?: (token: OktaToken) => BasicAuth) {
    const reAuthenticationErrors: Error[] = [];
    const provider = OktaCredentialsProviderFactory.createForRefreshToken({
      issuer: env.OKTA_ISSUER!,
      clientId: env.OKTA_CLIENT_ID!,
      refreshToken: env.OKTA_REFRESH_TOKEN!,
      credentialsMapper,
      onReAuthenticationError: error => reAuthenticationErrors.push(error),
      tokenManagerConfig: { expirationRefreshRatio: EXPIRATION_REFRESH_RATIO }
    });
    return { provider, reAuthenticationErrors };
  }

  function createTestClient(options: Pick<RedisClientOptions, 'credentialsProvider'> & { RESP?: 2 | 3 }) {
    const client = createClient({
      ...options,
      socket: {
        host: env.REDIS_HOST ?? 'localhost',
        port: Number(env.REDIS_PORT ?? 12000),
        tls: true,
        ...(env.REDIS_CA_CERT ?
          // the certificate of a local test cluster does not carry the host name
          { ca: readFileSync(env.REDIS_CA_CERT), checkServerIdentity: () => undefined } :
          { rejectUnauthorized: false }),
        reconnectStrategy: false
      }
    } as RedisClientOptions);
    client.on('error', () => { /* asserted through the commands */ });
    return client;
  }

  /** The user the connection is authenticated as. Redis Enterprise appends the mapping name. */
  async function whoAmI(client: ReturnType<typeof createTestClient>): Promise<string> {
    return String(await client.sendCommand(['ACL', 'WHOAMI']));
  }

  for (const RESP of [3, 2] as const) {
    it(`authenticates and re-authenticates on the same connection (RESP${RESP})`, async () => {
      const { provider, reAuthenticationErrors } = createProvider();
      // count the tokens the provider hands out after the first one
      let renewals = 0;
      const [, subscription] = await provider.subscribe({ onNext: () => { renewals++; }, onError: () => {} });
      const client = createTestClient({ RESP, credentialsProvider: provider });

      try {
        await client.connect();
        const connectionId = await client.sendCommand(['CLIENT', 'ID']);
        assert.ok((await whoAmI(client)).startsWith(env.OKTA_USERNAME!));

        // keep the connection busy across at least two renewals
        const deadline = Date.now() + 15_000;
        while (renewals < 2 && Date.now() < deadline) {
          assert.equal(await client.ping(), 'PONG');
          await setTimeout(100);
        }

        assert.ok(renewals >= 2, `expected at least 2 renewals, got ${renewals}`);
        assert.deepEqual(reAuthenticationErrors, []);
        assert.equal(await client.sendCommand(['CLIENT', 'ID']), connectionId, 'the connection was replaced');
        assert.ok((await whoAmI(client)).startsWith(env.OKTA_USERNAME!));
      } finally {
        subscription.dispose();
        client.destroy();
      }
    });
  }

  it('uses the sub claim of the access token as the username by default', async () => {
    const { provider } = createProvider();
    const [credentials, subscription] = await provider.subscribe({ onNext: () => {}, onError: () => {} });
    subscription.dispose();

    assert.equal(credentials.username, env.OKTA_USERNAME);
  });

  it('authenticates with the token alone, without a username', async () => {
    const { provider } = createProvider(token => ({ password: token.accessToken }));
    const client = createTestClient({ credentialsProvider: provider });

    try {
      await client.connect();
      assert.ok((await whoAmI(client)).startsWith(env.OKTA_USERNAME!));
    } finally {
      client.destroy();
    }
  });

  it('authenticates with the username "default"', async () => {
    const { provider } = createProvider(token => ({ username: 'default', password: token.accessToken }));
    const client = createTestClient({ credentialsProvider: provider });

    try {
      await client.connect();
      assert.ok((await whoAmI(client)).startsWith(env.OKTA_USERNAME!));
    } finally {
      client.destroy();
    }
  });

  it('is refused with a username other than the sub claim', async () => {
    const { provider } = createProvider(token => ({ username: 'someone-else', password: token.accessToken }));
    const client = createTestClient({ credentialsProvider: provider });

    try {
      await assert.rejects(client.connect(), /WRONGPASS|invalid username-password pair/);
    } finally {
      client.destroy();
    }
  });
});
