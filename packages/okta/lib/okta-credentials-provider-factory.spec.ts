import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';
import { BasicAuth, RetryPolicy, StreamingCredentialsListener } from '@redis/client/dist/lib/authx';
import { OktaFlowHelper, DEFAULT_RETRY_POLICY, OktaCredentialsProviderFactory, OktaUnavailableError } from './okta-credentials-provider-factory';
import { decodeAccessTokenClaims, SUB_CREDENTIALS_MAPPER } from './okta-credentials-provider';
import { OktaToken } from './okta-identity-provider';
import { jwt, MockIdp } from './test-utils';

const REDIRECT_URI = 'http://localhost:3000/redirect';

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

describe('OktaCredentialsProviderFactory', () => {
  let idp: MockIdp;

  beforeEach(async () => {
    idp = new MockIdp();
    await idp.start();
  });

  afterEach(() => idp.stop());

  describe('createForRefreshToken', () => {
    function create(overrides: {
      refreshToken?: string,
      expirationRefreshRatio?: number,
      scopes?: string[],
      onRefreshTokenChange?: (refreshToken: string) => void
    } = {}) {
      return OktaCredentialsProviderFactory.createForRefreshToken({
        issuer: idp.issuer,
        clientId: 'client-id',
        refreshToken: overrides.refreshToken ?? idp.issueRefreshToken(),
        scopes: overrides.scopes,
        onRefreshTokenChange: overrides.onRefreshTokenChange,
        tokenManagerConfig: { expirationRefreshRatio: overrides.expirationRefreshRatio ?? 0.7 }
      });
    }

    it('gets the first token with the refresh token and maps it to the sub claim', async () => {
      const provider = create({ refreshToken: idp.issueRefreshToken() });

      const [credentials, disposable] = await provider.subscribe(new TestListener());
      disposable.dispose();

      assert.equal(credentials.username, 'user@example.com');
      assert.equal(idp.tokenRequests.length, 1);
      assert.equal(idp.tokenRequests[0].grant_type, 'refresh_token');
      assert.equal(idp.tokenRequests[0].refresh_token, 'refresh-0');
      assert.equal(idp.tokenRequests[0].client_id, 'client-id');
      assert.equal(idp.tokenRequests[0].scope, 'openid offline_access');
    });

    it('requests the given scopes as they are', async () => {
      const provider = create({
        refreshToken: idp.issueRefreshToken(['openid', 'offline_access', 'profile']),
        scopes: ['offline_access', 'profile']
      });

      const [, disposable] = await provider.subscribe(new TestListener());
      disposable.dispose();

      assert.equal(idp.tokenRequests[0].scope, 'offline_access profile');
    });

    it('renews with the rotated refresh token and reports each new one', async () => {
      idp.expiresIn = 5;
      const reported: string[] = [];
      const provider = create({ expirationRefreshRatio: 0.02, onRefreshTokenChange: t => reported.push(t) });
      const listener = new TestListener();

      const [, disposable] = await provider.subscribe(listener);
      try {
        await waitFor(() => listener.credentials.length >= 2, 'two renewals');
      } finally {
        disposable.dispose();
      }

      assert.deepEqual(listener.errors, []);
      assert.deepEqual(
        idp.tokenRequests.slice(0, 3).map(r => r.refresh_token),
        ['refresh-0', 'refresh-1', 'refresh-2']
      );
      assert.deepEqual(reported.slice(0, 3), ['refresh-1', 'refresh-2', 'refresh-3']);
    });

    it('keeps using the same refresh token when it is not rotated', async () => {
      idp.expiresIn = 5;
      idp.rotateRefreshTokens = false;
      const reported: string[] = [];
      const provider = create({ expirationRefreshRatio: 0.02, onRefreshTokenChange: t => reported.push(t) });
      const listener = new TestListener();

      const [, disposable] = await provider.subscribe(listener);
      try {
        await waitFor(() => listener.credentials.length >= 2, 'two renewals');
      } finally {
        disposable.dispose();
      }

      assert.deepEqual(listener.errors, []);
      assert.deepEqual(
        idp.tokenRequests.slice(0, 3).map(r => r.refresh_token),
        ['refresh-0', 'refresh-0', 'refresh-0']
      );
      assert.deepEqual(reported, []);
    });

    it('rejects scopes that were not granted when the user signed in', async () => {
      const provider = create({ scopes: ['openid', 'offline_access', 'profile'] });

      await assert.rejects(provider.subscribe(new TestListener()), /access_denied/);
    });

    it('rejects a refresh token that Okta refuses', async () => {
      const provider = create({ refreshToken: 'unknown' });

      await assert.rejects(provider.subscribe(new TestListener()), /invalid_grant/);
    });
  });

  describe('createForAuthorizationCodeWithPKCE', () => {

    function create(overrides: {
      expirationRefreshRatio?: number,
      scopes?: string[],
      retry?: RetryPolicy,
      onRetryableError?: (message: string) => void
    } = {}) {
      return OktaCredentialsProviderFactory.createForAuthorizationCodeWithPKCE({
        issuer: idp.issuer,
        clientId: 'client-id',
        redirectUri: REDIRECT_URI,
        scopes: overrides.scopes,
        onRetryableError: overrides.onRetryableError,
        tokenManagerConfig: {
          expirationRefreshRatio: overrides.expirationRefreshRatio ?? 0.7,
          retry: overrides.retry
        }
      });
    }

    /** Plays the application and the browser: starts a sign-in and returns what the redirect brings back. */
    async function signIn(flow: ReturnType<typeof create>) {
      const pkceCodes = await flow.getPKCECodes();
      const redirectUrl = idp.authorize(await flow.getAuthCodeUrl(pkceCodes));
      return { code: new URL(redirectUrl).searchParams.get('code')!, verifier: pkceCodes.verifier };
    }

    it('generates new PKCE codes for every sign-in', async () => {
      const { getPKCECodes } = create();

      const first = await getPKCECodes();
      const second = await getPKCECodes();

      assert.equal(first.challengeMethod, 'S256');
      assert.equal(first.challenge, createHash('sha256').update(first.verifier).digest('base64url'));
      assert.notEqual(first.verifier, second.verifier);
    });

    it('builds the authorization URL with the PKCE challenge, state, nonce and the refresh token scope', async () => {
      const { getPKCECodes, getAuthCodeUrl } = create({ scopes: ['profile'] });
      const pkceCodes = await getPKCECodes();

      const url = new URL(await getAuthCodeUrl(pkceCodes));

      assert.equal(url.origin + url.pathname, `${idp.issuer}/v1/authorize`);
      assert.equal(url.searchParams.get('client_id'), 'client-id');
      assert.equal(url.searchParams.get('response_type'), 'code');
      assert.equal(url.searchParams.get('redirect_uri'), REDIRECT_URI);
      assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
      assert.equal(url.searchParams.get('code_challenge'), pkceCodes.challenge);
      assert.ok(url.searchParams.get('state'));
      assert.ok(url.searchParams.get('nonce'));
      assert.deepEqual(
        url.searchParams.get('scope')!.split(' ').sort(),
        ['offline_access', 'openid', 'profile']
      );
    });

    it('does not put the verifier into the authorization URL', async () => {
      const { getPKCECodes, getAuthCodeUrl } = create();
      const pkceCodes = await getPKCECodes();

      const url = await getAuthCodeUrl(pkceCodes);

      assert.ok(!url.includes(pkceCodes.verifier));
    });

    it('rejects a PKCE challenge method other than S256', async () => {
      const { getAuthCodeUrl } = create();

      await assert.rejects(getAuthCodeUrl({ challenge: 'challenge', challengeMethod: 'plain' }), /challenge method/);
    });

    it('exchanges the code for a token and maps it to the sub claim', async () => {
      const flow = create();
      const { code, verifier } = await signIn(flow);

      const provider = flow.createCredentialsProvider({ code, verifier });
      const [credentials, disposable] = await provider.subscribe(new TestListener());

      try {
        assert.equal(credentials.username, 'user@example.com');
        assert.equal(decodeAccessTokenClaims(credentials.password!).n, 1);
        assert.equal(idp.tokenRequests.length, 1);
        assert.equal(idp.tokenRequests[0].grant_type, 'authorization_code');
        assert.equal(idp.tokenRequests[0].client_id, 'client-id');
        assert.equal(idp.tokenRequests[0].code, code);
        assert.equal(idp.tokenRequests[0].code_verifier, verifier);
        assert.equal(idp.tokenRequests[0].redirect_uri, REDIRECT_URI);
      } finally {
        disposable.dispose();
      }
    });

    it('completes a sign-in that another instance started', async () => {
      // as when the sign-in starts in one process and the redirect arrives in another
      const signedIn = await signIn(create());

      const provider = create().createCredentialsProvider(signedIn);
      const [credentials, disposable] = await provider.subscribe(new TestListener());
      disposable.dispose();

      assert.equal(credentials.username, 'user@example.com');
    });

    it('completes two sign-ins that were started at the same time', async () => {
      const flow = create();
      const [firstSignIn, secondSignIn] = await Promise.all([signIn(flow), signIn(flow)]);

      // answered in the opposite order
      const second = flow.createCredentialsProvider(secondSignIn);
      const first = flow.createCredentialsProvider(firstSignIn);
      const [, secondDisposable] = await second.subscribe(new TestListener());
      const [, firstDisposable] = await first.subscribe(new TestListener());

      firstDisposable.dispose();
      secondDisposable.dispose();
      assert.equal(idp.tokenRequests.length, 2);
    });

    it('renews the token with the latest refresh token', async () => {
      idp.expiresIn = 5;
      // renew 100 ms after each token
      const flow = create({ expirationRefreshRatio: 0.02 });
      const provider = flow.createCredentialsProvider(await signIn(flow));
      const listener = new TestListener();

      const [, disposable] = await provider.subscribe(listener);
      try {
        await waitFor(() => listener.credentials.length >= 2, 'two renewals');
      } finally {
        disposable.dispose();
      }

      assert.deepEqual(listener.errors, []);
      assert.deepEqual(
        listener.credentials.slice(0, 2).map(c => decodeAccessTokenClaims(c.password!).n),
        [2, 3]
      );
      assert.equal(listener.credentials[0].username, 'user@example.com');
      // the mock rotates the refresh token on every use
      assert.deepEqual(
        idp.tokenRequests.slice(0, 3).map(r => [r.grant_type, r.refresh_token]),
        [['authorization_code', undefined], ['refresh_token', 'refresh-1'], ['refresh_token', 'refresh-2']]
      );
    });

    it('reports a refused renewal to the listener', async () => {
      idp.expiresIn = 5;
      const flow = create({ expirationRefreshRatio: 0.02 });
      const provider = flow.createCredentialsProvider(await signIn(flow));
      const listener = new TestListener();
      idp.refreshError = 'invalid_grant';

      const [, disposable] = await provider.subscribe(listener);
      try {
        await waitFor(() => listener.errors.length >= 1, 'the renewal error');
      } finally {
        disposable.dispose();
      }

      assert.match(listener.errors[0].message, /invalid_grant/);
      assert.deepEqual(listener.credentials, []);
    });

    for (const [status, what] of [[429, 'limits the rate of requests'], [503, 'is temporarily unavailable']] as const) {
      it(`retries a renewal while Okta ${what} (HTTP ${status}), with the default retry policy`, async () => {
        idp.expiresIn = 5;
        const retried: string[] = [];
        const flow = create({
          expirationRefreshRatio: 0.02,
          retry: { ...DEFAULT_RETRY_POLICY, initialDelayMs: 10, maxDelayMs: 20 },
          onRetryableError: message => retried.push(message)
        });
        const provider = flow.createCredentialsProvider(await signIn(flow));
        const listener = new TestListener();

        const [, disposable] = await provider.subscribe(listener);
        try {
          idp.tokenStatus = status;
          await waitFor(() => retried.length >= 2, 'two retries');
          // Okta answers again, and the renewal goes through
          idp.tokenStatus = undefined;
          await waitFor(() => listener.credentials.length >= 1, 'the renewed token');
        } finally {
          disposable.dispose();
        }

        assert.match(retried[0], new RegExp(`HTTP ${status}`));
        assert.deepEqual(listener.errors, []);
      });
    }

    it('fails the sign-in when Okta returns no refresh token, and does not use the code again', async () => {
      idp.refreshTokenOnSignIn = false;
      const flow = create();

      await assert.rejects(
        flow.createCredentialsProvider(await signIn(flow)).subscribe(new TestListener()),
        /Okta returned no refresh token/
      );
      assert.deepEqual(idp.tokenRequests.map(r => r.grant_type), ['authorization_code']);
    });

    it('reports a renewal that could not be sent to the listener, and leaves no unhandled rejection', async () => {
      idp.expiresIn = 5;
      const flow = create({ expirationRefreshRatio: 0.02 });
      const provider = flow.createCredentialsProvider(await signIn(flow));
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
          // Okta becomes unreachable before the first renewal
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

    it('rejects a code with the verifier of another sign-in', async () => {
      const flow = create();
      const { code } = await signIn(flow);
      const { verifier: otherVerifier } = await flow.getPKCECodes();

      const provider = flow.createCredentialsProvider({ code, verifier: otherVerifier });

      await assert.rejects(provider.subscribe(new TestListener()), /invalid_grant/);
    });

    it('accepts the ID token of the sign-in, whose nonce it can compute again from the verifier', async () => {
      const flow = create();
      const pkceCodes = await flow.getPKCECodes();
      const authCodeUrl = await flow.getAuthCodeUrl(pkceCodes);
      const code = new URL(idp.authorize(authCodeUrl)).searchParams.get('code')!;

      const token = await OktaFlowHelper.create({ issuer: idp.issuer, clientId: 'client-id', redirectUri: REDIRECT_URI })
        .acquireTokenByCode({ code, verifier: pkceCodes.verifier });

      assert.equal(token.idToken?.payload.nonce, new URL(authCodeUrl).searchParams.get('nonce'));
    });

    it('rejects an ID token with another nonce', async () => {
      const flow = create();
      const signedIn = await signIn(flow);
      idp.idTokenNonce = 'not-the-nonce-of-this-sign-in';

      const provider = flow.createCredentialsProvider(signedIn);

      await assert.rejects(provider.subscribe(new TestListener()), /nonce mismatch/);
    });

    it('rejects a code that Okta did not issue', async () => {
      const flow = create();
      const { verifier } = await flow.getPKCECodes();

      const provider = flow.createCredentialsProvider({ code: 'unknown', verifier });

      await assert.rejects(provider.subscribe(new TestListener()), /invalid_grant/);
    });

    it('rejects a second use of the same code', async () => {
      const flow = create();
      const signedIn = await signIn(flow);
      const [, disposable] = await flow.createCredentialsProvider(signedIn).subscribe(new TestListener());
      disposable.dispose();

      await assert.rejects(flow.createCredentialsProvider(signedIn).subscribe(new TestListener()), /invalid_grant/);
    });

    it('leaves no sign-in state behind in the Okta SDK', async () => {
      const { AuthTransaction } = await import('@okta/oauth2-flows');
      // the SDK's default storage keeps its entries in memory and reports how many it holds
      const storedSignIns = () => (AuthTransaction.storage as unknown as { size: number }).size;
      const before = storedSignIns();
      assert.equal(typeof before, 'number');

      const flow = create();
      const signedIn = await signIn(flow);
      assert.equal(storedSignIns(), before, 'after getAuthCodeUrl');

      const [, disposable] = await flow.createCredentialsProvider(signedIn).subscribe(new TestListener());
      disposable.dispose();
      assert.equal(storedSignIns(), before, 'after a successful exchange');

      await assert.rejects(flow.createCredentialsProvider(signedIn).subscribe(new TestListener()));
      assert.equal(storedSignIns(), before, 'after a refused exchange');
    });
  });
});

describe('SUB_CREDENTIALS_MAPPER', () => {
  it('uses the sub claim as the username and the access token as the password', () => {
    const accessToken = jwt({ sub: 'user@example.com' });
    assert.deepEqual(
      SUB_CREDENTIALS_MAPPER({ accessToken } as OktaToken),
      { username: 'user@example.com', password: accessToken }
    );
  });

  it('fails when the access token has no sub claim or is not a JWT', () => {
    assert.throws(() => SUB_CREDENTIALS_MAPPER({ accessToken: jwt({}) } as OktaToken), /no "sub" claim/);
    assert.throws(() => SUB_CREDENTIALS_MAPPER({ accessToken: 'opaque' } as OktaToken), /not a JWT/);
  });
});

describe('DEFAULT_RETRY_POLICY', () => {
  it('retries a request that could not be sent', () => {
    assert.equal(DEFAULT_RETRY_POLICY.isRetryable!(new TypeError('fetch failed'), 1), true);
  });

  it('retries a request that Okta answered with "try again later"', () => {
    assert.equal(DEFAULT_RETRY_POLICY.isRetryable!(new OktaUnavailableError(429), 1), true);
    assert.equal(DEFAULT_RETRY_POLICY.isRetryable!(new OktaUnavailableError(503), 1), true);
  });

  it('does not retry other errors', () => {
    assert.equal(DEFAULT_RETRY_POLICY.isRetryable!(new Error('invalid_grant'), 1), false);
    assert.equal(DEFAULT_RETRY_POLICY.isRetryable!(new TypeError('boom'), 1), false);
    assert.equal(DEFAULT_RETRY_POLICY.isRetryable!('fetch failed', 1), false);
  });
});
