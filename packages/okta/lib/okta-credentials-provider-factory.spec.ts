import { strict as assert } from 'node:assert';
import { setTimeout } from 'node:timers/promises';
import { BasicAuth, StreamingCredentialsListener } from '@redis/client/dist/lib/authx';
import { OktaFlowHelper, DEFAULT_RETRY_POLICY, OktaCredentialsProviderFactory } from './okta-credentials-provider-factory';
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

  // The mock identity provider is served over http, which the Okta SDK refuses by default.
  // The factory has no parameter for it, so the test-only option of the helper is switched on here.
  const createHelper = OktaFlowHelper.create;
  before(() => {
    OktaFlowHelper.create = params => createHelper({ ...params, allowHTTP: true });
  });
  after(() => {
    OktaFlowHelper.create = createHelper;
  });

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
      const provider = create({ scopes: ['offline_access', 'profile'] });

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

    it('rejects a refresh token that Okta refuses', async () => {
      const provider = create({ refreshToken: 'unknown' });

      await assert.rejects(provider.subscribe(new TestListener()), /invalid_grant/);
    });
  });

  describe('createForAuthorizationCodeWithPKCE', () => {

    function create(overrides: { expirationRefreshRatio?: number, scopes?: string[] } = {}) {
      return OktaCredentialsProviderFactory.createForAuthorizationCodeWithPKCE({
        issuer: idp.issuer,
        clientId: 'client-id',
        redirectUri: REDIRECT_URI,
        scopes: overrides.scopes,
        tokenManagerConfig: { expirationRefreshRatio: overrides.expirationRefreshRatio ?? 0.7 }
      });
    }

    it('builds the authorization URL with PKCE, state and the refresh token scope', async () => {
      const { getAuthCodeUrl } = create({ scopes: ['profile'] });

      const url = new URL(await getAuthCodeUrl());

      assert.equal(url.origin + url.pathname, `${idp.issuer}/v1/authorize`);
      assert.equal(url.searchParams.get('client_id'), 'client-id');
      assert.equal(url.searchParams.get('response_type'), 'code');
      assert.equal(url.searchParams.get('redirect_uri'), REDIRECT_URI);
      assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
      assert.ok(url.searchParams.get('code_challenge'));
      assert.ok(url.searchParams.get('state'));
      assert.deepEqual(
        url.searchParams.get('scope')!.split(' ').sort(),
        ['offline_access', 'openid', 'profile']
      );
    });

    it('uses a new state and PKCE challenge for every sign-in', async () => {
      const { getAuthCodeUrl } = create();

      const first = new URL(await getAuthCodeUrl()).searchParams;
      const second = new URL(await getAuthCodeUrl()).searchParams;

      assert.notEqual(first.get('state'), second.get('state'));
      assert.notEqual(first.get('code_challenge'), second.get('code_challenge'));
    });

    it('exchanges the code for a token and maps it to the sub claim', async () => {
      const { getAuthCodeUrl, createCredentialsProvider } = create();
      const redirectUrl = idp.authorize(await getAuthCodeUrl());

      const provider = createCredentialsProvider({ redirectUrl });
      const [credentials, disposable] = await provider.subscribe(new TestListener());

      try {
        assert.equal(credentials.username, 'user@example.com');
        assert.equal(decodeAccessTokenClaims(credentials.password!).n, 1);
        assert.equal(idp.tokenRequests.length, 1);
        assert.equal(idp.tokenRequests[0].grant_type, 'authorization_code');
        assert.equal(idp.tokenRequests[0].client_id, 'client-id');
      } finally {
        disposable.dispose();
      }
    });

    it('completes two sign-ins that were started at the same time', async () => {
      const { getAuthCodeUrl, createCredentialsProvider } = create();
      const [firstUrl, secondUrl] = await Promise.all([getAuthCodeUrl(), getAuthCodeUrl()]);

      // answered in the opposite order
      const second = createCredentialsProvider({ redirectUrl: idp.authorize(secondUrl) });
      const first = createCredentialsProvider({ redirectUrl: idp.authorize(firstUrl) });
      const [, secondDisposable] = await second.subscribe(new TestListener());
      const [, firstDisposable] = await first.subscribe(new TestListener());

      firstDisposable.dispose();
      secondDisposable.dispose();
      assert.equal(idp.tokenRequests.length, 2);
    });

    it('renews the token with the latest refresh token', async () => {
      idp.expiresIn = 5;
      // renew 100 ms after each token
      const { getAuthCodeUrl, createCredentialsProvider } = create({ expirationRefreshRatio: 0.02 });
      const provider = createCredentialsProvider({ redirectUrl: idp.authorize(await getAuthCodeUrl()) });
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
      const { getAuthCodeUrl, createCredentialsProvider } = create({ expirationRefreshRatio: 0.02 });
      const provider = createCredentialsProvider({ redirectUrl: idp.authorize(await getAuthCodeUrl()) });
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

    it('rejects a redirect whose state it did not issue', async () => {
      const { createCredentialsProvider } = create();
      const provider = createCredentialsProvider({ redirectUrl: `${REDIRECT_URI}?code=code-1&state=unknown` });

      await assert.rejects(provider.subscribe(new TestListener()), /auth transaction/);
      assert.equal(idp.tokenRequests.length, 0);
    });

    it('rejects a redirect that carries an OAuth error', async () => {
      const { createCredentialsProvider } = create();
      const provider = createCredentialsProvider({ redirectUrl: `${REDIRECT_URI}?error=access_denied&state=s` });

      await assert.rejects(provider.subscribe(new TestListener()), /access_denied/);
    });

    it('rejects a second use of the same redirect', async () => {
      const { getAuthCodeUrl, createCredentialsProvider } = create();
      const redirectUrl = idp.authorize(await getAuthCodeUrl());
      const [, disposable] = await createCredentialsProvider({ redirectUrl }).subscribe(new TestListener());
      disposable.dispose();

      await assert.rejects(createCredentialsProvider({ redirectUrl }).subscribe(new TestListener()));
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

  it('retries the network error of the Okta SDK', () => {
    const error = new Error('Network failure: request failed to send');
    error.name = 'APIClientError';
    assert.equal(DEFAULT_RETRY_POLICY.isRetryable!(error, 1), true);
  });

  it('does not retry other errors', () => {
    assert.equal(DEFAULT_RETRY_POLICY.isRetryable!(new Error('invalid_grant'), 1), false);
    assert.equal(DEFAULT_RETRY_POLICY.isRetryable!(new TypeError('boom'), 1), false);
    assert.equal(DEFAULT_RETRY_POLICY.isRetryable!('fetch failed', 1), false);
  });
});
