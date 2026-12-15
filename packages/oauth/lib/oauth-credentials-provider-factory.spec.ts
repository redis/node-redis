import { strict as assert } from 'node:assert';
import { setTimeout } from 'node:timers/promises';
import { BasicAuth, StreamingCredentialsListener } from '@redis/client/dist/lib/authx';
import {
  ClientAuthenticationMethod, DEFAULT_RETRY_POLICY, OAuthCredentialsProviderFactory, OAuthTokenError
} from './oauth-credentials-provider-factory';
import { decodeAccessTokenClaims, SUB_CREDENTIALS_MAPPER } from './oauth-credentials-provider';
import { OAuthToken } from './oauth-identity-provider';
import { jwt, MockIdp } from './test-utils';

class TestListener implements StreamingCredentialsListener<BasicAuth> {
  readonly credentials: BasicAuth[] = [];
  readonly errors: Error[] = [];
  onNext = (credentials: BasicAuth) => { this.credentials.push(credentials); };
  onError = (error: Error) => { this.errors.push(error); };
}

/** Waits until `condition` holds, or fails after a second. */
async function waitFor(condition: () => boolean, what: string) {
  for (let i = 0; i < 100; i++) {
    if (condition()) return;
    await setTimeout(10);
  }
  assert.fail(`timed out waiting for ${what}`);
}

describe('OAuthCredentialsProviderFactory', () => {
  let idp: MockIdp;

  beforeEach(async () => {
    idp = new MockIdp();
    await idp.start();
  });

  afterEach(() => idp.stop());

  describe('createForClientCredentials', () => {
    function create(overrides: {
      clientSecret?: string,
      clientAuthentication?: ClientAuthenticationMethod,
      scopes?: string[],
      tokenParameters?: Record<string, string>,
      expirationRefreshRatio?: number,
      credentialsMapper?: (token: OAuthToken) => BasicAuth,
      issuer?: string
    } = {}) {
      return OAuthCredentialsProviderFactory.createForClientCredentials({
        issuer: overrides.issuer ?? idp.issuer,
        clientId: idp.clientId,
        clientSecret: overrides.clientSecret ?? idp.clientSecret,
        clientAuthentication: overrides.clientAuthentication,
        scopes: overrides.scopes,
        tokenParameters: overrides.tokenParameters,
        credentialsMapper: overrides.credentialsMapper,
        tokenManagerConfig: { expirationRefreshRatio: overrides.expirationRefreshRatio ?? 0.7 }
      });
    }

    it('gets a token with the client secret and maps it to the sub claim', async () => {
      const provider = create();

      const [credentials, disposable] = await provider.subscribe(new TestListener());
      disposable.dispose();

      assert.equal(credentials.username, idp.sub);
      assert.equal(decodeAccessTokenClaims(credentials.password!).azp, idp.clientId);
      assert.equal(idp.tokenRequests.length, 1);
      assert.equal(idp.tokenRequests[0].grant_type, 'client_credentials');
    });

    it('sends the client secret in the request body by default', async () => {
      const [, disposable] = await create().subscribe(new TestListener());
      disposable.dispose();

      assert.equal(idp.tokenRequests[0].authentication, 'body');
      assert.equal(idp.tokenRequests[0].client_id, idp.clientId);
      assert.equal(idp.tokenRequests[0].client_secret, idp.clientSecret);
    });

    it('sends the client secret in the Authorization header with client_secret_basic', async () => {
      const [credentials, disposable] = await create({ clientAuthentication: 'client_secret_basic' })
        .subscribe(new TestListener());
      disposable.dispose();

      assert.equal(credentials.username, idp.sub);
      assert.equal(idp.tokenRequests[0].authentication, 'header');
      assert.equal(idp.tokenRequests[0].client_secret, undefined);
    });

    it('requests no scope by default, so that the server issues its default scopes', async () => {
      const [credentials, disposable] = await create().subscribe(new TestListener());
      disposable.dispose();

      assert.equal(idp.tokenRequests[0].scope, undefined);
      assert.equal(decodeAccessTokenClaims(credentials.password!).scope, 'profile email');
    });

    it('requests the given scopes', async () => {
      const [credentials, disposable] = await create({ scopes: ['redis', 'profile'] }).subscribe(new TestListener());
      disposable.dispose();

      assert.equal(idp.tokenRequests[0].scope, 'redis profile');
      assert.equal(decodeAccessTokenClaims(credentials.password!).scope, 'redis profile email');
    });

    it('sends the other token parameters with the request', async () => {
      const [, disposable] = await create({ tokenParameters: { audience: 'https://api.example.com' } })
        .subscribe(new TestListener());
      disposable.dispose();

      assert.equal(idp.tokenRequests[0].audience, 'https://api.example.com');
    });

    it('uses the given credentials mapper', async () => {
      const provider = create({ credentialsMapper: token => ({ username: 'default', password: token.accessToken }) });

      const [credentials, disposable] = await provider.subscribe(new TestListener());
      disposable.dispose();

      assert.equal(credentials.username, 'default');
      assert.equal(decodeAccessTokenClaims(credentials.password!).sub, idp.sub);
    });

    it('passes the token of the server to the credentials mapper', async () => {
      let mapped: OAuthToken | undefined;
      const provider = create({
        credentialsMapper: token => {
          mapped = token;
          return { password: token.accessToken };
        }
      });

      const [, disposable] = await provider.subscribe(new TestListener());
      disposable.dispose();

      assert.equal(mapped?.tokenType.toLowerCase(), 'bearer');
      assert.equal(mapped?.expiresIn, 300);
      assert.equal(mapped?.scope, 'profile email');
    });

    it('renews with a new token request every time, and never returns a cached token', async () => {
      idp.expiresIn = 5;
      const provider = create({ expirationRefreshRatio: 0.02 });
      const listener = new TestListener();

      const [first, disposable] = await provider.subscribe(listener);
      try {
        await waitFor(() => listener.credentials.length >= 2, 'two renewals');
      } finally {
        disposable.dispose();
      }

      assert.deepEqual(listener.errors, []);
      assert.deepEqual(
        [first, ...listener.credentials.slice(0, 2)].map(c => decodeAccessTokenClaims(c.password!).n),
        [1, 2, 3]
      );
      assert.ok(idp.tokenRequests.length >= 3);
      assert.ok(idp.tokenRequests.every(request => request.grant_type === 'client_credentials'));
    });

    it('rejects a client secret that the server refuses', async () => {
      const provider = create({ clientSecret: 'wrong' });

      await assert.rejects(provider.subscribe(new TestListener()), (error: OAuthTokenError) => {
        assert.equal(error.name, 'OAuthTokenError');
        assert.equal(error.error, 'unauthorized_client');
        assert.equal(error.status, 401);
        assert.equal(error.message, 'unauthorized_client: Invalid client or Invalid client credentials');
        return true;
      });
    });

    it('rejects a scope that the server does not know', async () => {
      const provider = create({ scopes: ['nonexistent'] });

      await assert.rejects(provider.subscribe(new TestListener()), /invalid_scope/);
    });

    it('rejects a token reply without a lifetime', async () => {
      idp.omitExpiresIn = true;

      await assert.rejects(create().subscribe(new TestListener()), /no "expires_in"/);
    });

    it('refuses an http issuer', async () => {
      const provider = create({ issuer: idp.issuer.replace('https://', 'http://') });

      await assert.rejects(provider.subscribe(new TestListener()), /HTTPS/i);
      assert.equal(idp.tokenRequests.length, 0);
    });

    it('discovers the server again after a failed discovery', async () => {
      const provider = create();
      idp.discoveryStatus = 503;
      await assert.rejects(provider.subscribe(new TestListener()));

      idp.discoveryStatus = undefined;
      const [credentials, disposable] = await provider.subscribe(new TestListener());
      disposable.dispose();

      assert.equal(credentials.username, idp.sub);
    });

    it('reports a refused renewal to the listener', async () => {
      idp.expiresIn = 5;
      const provider = create({ expirationRefreshRatio: 0.02 });
      const listener = new TestListener();

      const [, disposable] = await provider.subscribe(listener);
      idp.tokenError = 'invalid_client';
      try {
        await waitFor(() => listener.errors.length >= 1, 'the renewal error');
      } finally {
        disposable.dispose();
      }

      assert.match(listener.errors[0].message, /invalid_client/);
      assert.deepEqual(listener.credentials, []);
    });

    it('reports a renewal that could not be sent to the listener, and leaves no unhandled rejection', async () => {
      idp.expiresIn = 5;
      const provider = create({ expirationRefreshRatio: 0.02 });
      const listener = new TestListener();
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
      // mocha's own handlers are set aside, so that the assertion below reports the problem
      const mochaHandlers = process.listeners('unhandledRejection');
      process.removeAllListeners('unhandledRejection');
      process.on('unhandledRejection', onUnhandled);

      try {
        const [, disposable] = await provider.subscribe(listener);
        try {
          // the server becomes unreachable before the first renewal
          await idp.stop();
          await waitFor(() => listener.errors.length >= 1, 'the renewal error');
          // an unhandled rejection is reported after the promise jobs have run
          await setTimeout(20);
        } finally {
          disposable.dispose();
        }
      } finally {
        process.off('unhandledRejection', onUnhandled);
        mochaHandlers.forEach(handler => process.on('unhandledRejection', handler));
      }

      assert.match(listener.errors[0].message, /fetch failed/);
      assert.deepEqual(unhandled, []);
    });

    /** A provider with the default retry policy, sped up, that renews 100 ms after each token. */
    function createWithRetries(retried: string[]) {
      idp.expiresIn = 5;
      return OAuthCredentialsProviderFactory.createForClientCredentials({
        issuer: idp.issuer,
        clientId: idp.clientId,
        clientSecret: idp.clientSecret,
        onRetryableError: message => retried.push(message),
        tokenManagerConfig: {
          expirationRefreshRatio: 0.02,
          retry: { ...DEFAULT_RETRY_POLICY, initialDelayMs: 10, maxDelayMs: 20 }
        }
      });
    }

    const TEMPORARY_REPLIES: Array<[string, () => void, () => void]> = [
      ['limits the rate of requests (HTTP 429)',
        () => { idp.tokenError = 'slow_down'; idp.tokenErrorStatus = 429; },
        () => { idp.tokenError = undefined; }],
      ['is temporarily unavailable (HTTP 503)',
        () => { idp.tokenError = 'temporarily_unavailable'; idp.tokenErrorStatus = 503; },
        () => { idp.tokenError = undefined; }],
      ['is down behind a proxy (HTTP 502, not an OAuth reply)',
        () => { idp.outage = 502; },
        () => { idp.outage = undefined; }]
    ];

    for (const [what, fail, recover] of TEMPORARY_REPLIES) {
      it(`retries a renewal while the server ${what}, with the default retry policy`, async () => {
        const retried: string[] = [];
        const provider = createWithRetries(retried);
        const listener = new TestListener();

        const [, disposable] = await provider.subscribe(listener);
        try {
          fail();
          await waitFor(() => retried.length >= 2, 'two retries');
          // the server answers again, and the renewal goes through
          recover();
          await waitFor(() => listener.credentials.length >= 1, 'the renewed token');
        } finally {
          disposable.dispose();
        }

        assert.deepEqual(listener.errors, []);
      });
    }

    it('retries a renewal that could not be sent, with the default retry policy', async () => {
      const retried: string[] = [];
      const provider = createWithRetries(retried);
      const listener = new TestListener();

      const [, disposable] = await provider.subscribe(listener);
      try {
        await idp.stop();
        await waitFor(() => retried.length >= 2, 'two retries');
      } finally {
        disposable.dispose();
      }

      assert.match(retried[0], /fetch failed/);
      assert.deepEqual(listener.errors, []);
    });
  });
});

describe('SUB_CREDENTIALS_MAPPER', () => {
  it('uses the sub claim as the username and the access token as the password', () => {
    const accessToken = jwt({ sub: 'service-account-id' });
    assert.deepEqual(
      SUB_CREDENTIALS_MAPPER({ accessToken } as OAuthToken),
      { username: 'service-account-id', password: accessToken }
    );
  });

  it('fails when the access token has no sub claim or is not a JWT', () => {
    assert.throws(() => SUB_CREDENTIALS_MAPPER({ accessToken: jwt({}) } as OAuthToken), /no "sub" claim/);
    assert.throws(() => SUB_CREDENTIALS_MAPPER({ accessToken: 'opaque' } as OAuthToken), /not a JWT/);
  });
});

describe('DEFAULT_RETRY_POLICY', () => {
  const isRetryable = (error: unknown) => DEFAULT_RETRY_POLICY.isRetryable!(error, 0);

  it('retries a request that could not be sent', () => {
    assert.equal(isRetryable(new TypeError('fetch failed')), true);
  });

  it('retries a request that the server did not answer in time', () => {
    assert.equal(isRetryable(Object.assign(new Error('operation timed out'), { code: 'OAUTH_TIMEOUT' })), true);
  });

  it('retries a request that the server answered with HTTP 429 or 5xx', () => {
    assert.equal(isRetryable(new OAuthTokenError('slow_down', undefined, 429)), true);
    assert.equal(isRetryable(new OAuthTokenError('temporarily_unavailable', undefined, 503)), true);
    assert.equal(isRetryable(new Error('unexpected HTTP response status code', { cause: new Response('', { status: 502 }) })), true);
  });

  it('does not retry other errors', () => {
    assert.equal(isRetryable(new OAuthTokenError('invalid_client', undefined, 401)), false);
    assert.equal(isRetryable(new Error('unexpected HTTP response status code', { cause: new Response('', { status: 404 }) })), false);
    assert.equal(isRetryable(new TypeError('something else')), false);
    assert.equal(isRetryable('fetch failed'), false);
  });
});
