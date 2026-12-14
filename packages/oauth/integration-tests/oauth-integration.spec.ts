import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { setTimeout } from 'node:timers/promises';
import { createClient, RedisClientOptions } from '@redis/client';
import { BasicAuth } from '@redis/client/dist/lib/authx';
import { OAuthCredentialsProviderFactory } from '../lib/oauth-credentials-provider-factory';
import { OAuthToken } from '../lib/oauth-identity-provider';

/**
 * These tests need a real authorization server and a Redis database that accepts its tokens.
 * They are skipped unless the environment below is set:
 *
 *   OAUTH_ISSUER          issuer URL, e.g. https://idp.example.com/realms/redis
 *   OAUTH_CLIENT_ID       client ID of a client that may use the Client Credentials flow
 *   OAUTH_CLIENT_SECRET   its client secret
 *   OAUTH_USERNAME        the `sub` claim of the client's access tokens
 *   REDIS_HOST            default: localhost
 *   REDIS_PORT            default: 12000
 *   REDIS_CA_CERT         path of the CA certificate of the database (PEM). Without it the server
 *                         certificate is not verified.
 *
 * When the certificate of the authorization server is signed by a private CA, start the tests
 * with NODE_EXTRA_CA_CERTS set to the path of that CA certificate.
 */
const env = process.env;
const configured = Boolean(env.OAUTH_ISSUER && env.OAUTH_CLIENT_ID && env.OAUTH_CLIENT_SECRET && env.OAUTH_USERNAME);

/** How often the tests make the token manager renew. */
const RENEW_EVERY_MS = 2000;

describe('OAuth Integration Tests', function () {
  this.timeout(60_000);

  /** Makes the token manager renew about every two seconds, whatever the lifetime of the tokens. */
  let expirationRefreshRatio: number;

  before(async function () {
    if (!configured) this.skip();

    // the lifetime of the server's tokens is read from a first token
    let expiresIn = 0;
    const [, subscription] = await createProvider(token => {
      expiresIn = token.expiresIn;
      return { password: token.accessToken };
    }, 1).subscribe({ onNext: () => {}, onError: () => {} });
    subscription.dispose();
    expirationRefreshRatio = RENEW_EVERY_MS / (expiresIn * 1000);
  });

  function createProvider(credentialsMapper?: (token: OAuthToken) => BasicAuth, ratio = expirationRefreshRatio) {
    return OAuthCredentialsProviderFactory.createForClientCredentials({
      issuer: env.OAUTH_ISSUER!,
      clientId: env.OAUTH_CLIENT_ID!,
      clientSecret: env.OAUTH_CLIENT_SECRET!,
      credentialsMapper,
      onReAuthenticationError: error => reAuthenticationErrors.push(error),
      tokenManagerConfig: { expirationRefreshRatio: ratio }
    });
  }

  const reAuthenticationErrors: Error[] = [];
  beforeEach(() => { reAuthenticationErrors.length = 0; });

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

  /** The user the connection is authenticated as. The server may append to the username. */
  async function whoAmI(client: ReturnType<typeof createTestClient>): Promise<string> {
    return String(await client.sendCommand(['ACL', 'WHOAMI']));
  }

  for (const RESP of [3, 2] as const) {
    it(`authenticates and re-authenticates on the same connection (RESP${RESP})`, async () => {
      const provider = createProvider();
      // count the tokens the provider hands out after the first one
      let renewals = 0;
      const [, subscription] = await provider.subscribe({ onNext: () => { renewals++; }, onError: () => {} });
      const client = createTestClient({ RESP, credentialsProvider: provider });

      try {
        await client.connect();
        const connectionId = await client.sendCommand(['CLIENT', 'ID']);
        assert.ok((await whoAmI(client)).startsWith(env.OAUTH_USERNAME!));

        // keep the connection busy across at least two renewals
        const deadline = Date.now() + 15_000;
        while (renewals < 2 && Date.now() < deadline) {
          assert.equal(await client.ping(), 'PONG');
          await setTimeout(100);
        }

        assert.ok(renewals >= 2, `expected at least 2 renewals, got ${renewals}`);
        assert.deepEqual(reAuthenticationErrors, []);
        assert.equal(await client.sendCommand(['CLIENT', 'ID']), connectionId, 'the connection was replaced');
        assert.ok((await whoAmI(client)).startsWith(env.OAUTH_USERNAME!));
      } finally {
        subscription.dispose();
        client.destroy();
      }
    });
  }

  it('uses the sub claim of the access token as the username by default', async () => {
    const [credentials, subscription] = await createProvider().subscribe({ onNext: () => {}, onError: () => {} });
    subscription.dispose();

    assert.equal(credentials.username, env.OAUTH_USERNAME);
  });

  it('authenticates with the client secret in the Authorization header', async () => {
    const provider = OAuthCredentialsProviderFactory.createForClientCredentials({
      issuer: env.OAUTH_ISSUER!,
      clientId: env.OAUTH_CLIENT_ID!,
      clientSecret: env.OAUTH_CLIENT_SECRET!,
      clientAuthentication: 'client_secret_basic',
      tokenManagerConfig: { expirationRefreshRatio }
    });
    const client = createTestClient({ credentialsProvider: provider });

    try {
      await client.connect();
      assert.ok((await whoAmI(client)).startsWith(env.OAUTH_USERNAME!));
    } finally {
      client.destroy();
    }
  });

  it('authenticates with the token alone, without a username', async () => {
    const provider = createProvider(token => ({ password: token.accessToken }));
    const client = createTestClient({ credentialsProvider: provider });

    try {
      await client.connect();
      assert.ok((await whoAmI(client)).startsWith(env.OAUTH_USERNAME!));
    } finally {
      client.destroy();
    }
  });

  it('authenticates with the username "default"', async () => {
    const provider = createProvider(token => ({ username: 'default', password: token.accessToken }));
    const client = createTestClient({ credentialsProvider: provider });

    try {
      await client.connect();
      assert.ok((await whoAmI(client)).startsWith(env.OAUTH_USERNAME!));
    } finally {
      client.destroy();
    }
  });

  it('is refused with a username other than the sub claim', async () => {
    const provider = createProvider(token => ({ username: 'someone-else', password: token.accessToken }));
    const client = createTestClient({ credentialsProvider: provider });

    try {
      await assert.rejects(client.connect(), /WRONGPASS|invalid username-password pair/);
    } finally {
      client.destroy();
    }
  });

  it('rejects a wrong client secret with the error of the server', async () => {
    const provider = OAuthCredentialsProviderFactory.createForClientCredentials({
      issuer: env.OAUTH_ISSUER!,
      clientId: env.OAUTH_CLIENT_ID!,
      clientSecret: 'not-the-secret',
      tokenManagerConfig: { expirationRefreshRatio }
    });

    await assert.rejects(provider.subscribe({ onNext: () => {}, onError: () => {} }), { name: 'OAuthTokenError' });
  });
});
