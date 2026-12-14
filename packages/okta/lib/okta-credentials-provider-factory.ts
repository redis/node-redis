import { createHash } from 'node:crypto';
import { RetryPolicy, TokenManager, TokenManagerConfig, ReAuthenticationError, BasicAuth } from '@redis/client/dist/lib/authx';
import { OktaCredentialsProvider, SUB_CREDENTIALS_MAPPER } from './okta-credentials-provider';
import { OktaIdentityProvider, OktaToken } from './okta-identity-provider';

/**
 * The Okta SDK is published as ES modules only, and this package is CommonJS, so the SDK is
 * loaded with a dynamic import the first time it is needed.
 */
type OktaSdk = {
  foundation: typeof import('@okta/auth-foundation', { with: { 'resolution-mode': 'import' } });
  flows: typeof import('@okta/oauth2-flows', { with: { 'resolution-mode': 'import' } });
};

let sdk: Promise<OktaSdk> | undefined;

function loadOktaSdk(): Promise<OktaSdk> {
  sdk ??= Promise.all([
    import('@okta/auth-foundation'),
    import('@okta/oauth2-flows')
  ]).then(([foundation, flows]) => ({ foundation, flows }));
  // a failed load must not be cached
  sdk.catch(() => { sdk = undefined; });
  return sdk;
}

/**
 * This class is used to create credentials providers for different types of authentication flows.
 */
export class OktaCredentialsProviderFactory {

  /**
   * This method is used to create a credentials provider for the Authorization Code Flow with PKCE:
   * a person signs in to Okta in a browser, and the access token is renewed with the refresh token.
   *
   * 1. Call `getPKCECodes()` and keep the result for this user, for example in their session.
   * 2. Call `getAuthCodeUrl()` with the challenge and send the user's browser to the returned URL.
   * 3. Okta redirects the browser back to `redirectUri` with `code` in the query.
   * 4. Pass that `code` and the `verifier` from step 1 to `createCredentialsProvider()`.
   *
   * Nothing is kept in this package between the steps: the application holds the PKCE codes, as
   * with the Entra ID provider. The steps can therefore run in different processes.
   *
   * @param params
   */
  static createForAuthorizationCodeWithPKCE(
    params: AuthCodePKCEParams
  ): {
    getPKCECodes: () => Promise<{
      verifier: string;
      challenge: string;
      challengeMethod: string;
    }>;
    getAuthCodeUrl: (
      pkceCodes: { challenge: string; challengeMethod: string }
    ) => Promise<string>;
    createCredentialsProvider: (
      params: PKCEParams
    ) => OktaCredentialsProvider;
  } {

    const scopes = [...new Set([...(params.scopes ?? []), ...REQUIRED_SCOPES])];

    const authFlow = OktaFlowHelper.create({
      issuer: params.issuer,
      clientId: params.clientId,
      redirectUri: params.redirectUri,
      scopes
    });

    return {
      getPKCECodes: OktaFlowHelper.generatePKCE,
      getAuthCodeUrl: (pkceCodes) => authFlow.getAuthCodeUrl(pkceCodes),
      createCredentialsProvider: (pkceParams) => {

        // The refresh token of the sign-in, then of the latest renewal.
        let refreshToken: string | undefined;

        const idp = new OktaIdentityProvider(
          async () => {
            // Renewals use the same SDK call as `createForRefreshToken()`, and not
            // `OAuth2Client.refresh()`. When a request cannot be sent, `refresh()` (SDK 0.11) rejects
            // a second promise that nothing handles, in addition to the one it returns, and Node
            // ends the process on an unhandled rejection. So a network failure during a renewal
            // would stop the application before the retry policy could act on it.
            const token = refreshToken === undefined ?
              await authFlow.acquireTokenByCode(pkceParams) :
              await authFlow.acquireTokenByRefreshToken(refreshToken);
            refreshToken = token.refreshToken ?? refreshToken;
            return token;
          }
        );
        const tm = new TokenManager(idp, params.tokenManagerConfig);
        return new OktaCredentialsProvider(tm, idp, {
          onReAuthenticationError: params.onReAuthenticationError,
          credentialsMapper: params.credentialsMapper ?? SUB_CREDENTIALS_MAPPER,
          onRetryableError: params.onRetryableError
        });
      }
    };
  }

  /**
   * This method is used to create a credentials provider from a refresh token that was issued
   * earlier, for example by a one-time sign-in. No browser is involved: the first access token
   * and every renewal are obtained with the refresh token.
   *
   * The refresh token must have been issued to `clientId` by `issuer`, and `scopes` must be within
   * the scopes it was granted. The default is `openid offline_access`.
   *
   * If the Okta application rotates refresh tokens, each refresh token works once. Use
   * `onRefreshTokenChange` to store the new one, otherwise the stored token is of no use after
   * the first renewal.
   *
   * @param params
   */
  static createForRefreshToken(
    params: RefreshTokenParams
  ): OktaCredentialsProvider {
    const authFlow = OktaFlowHelper.create({
      issuer: params.issuer,
      clientId: params.clientId,
      scopes: params.scopes
    });

    let refreshToken = params.refreshToken;

    const idp = new OktaIdentityProvider(
      async () => {
        const token = await authFlow.acquireTokenByRefreshToken(refreshToken);
        // Okta returns the same refresh token again when it is not rotated
        if (token.refreshToken && token.refreshToken !== refreshToken) {
          refreshToken = token.refreshToken;
          params.onRefreshTokenChange?.(refreshToken);
        }
        return token;
      }
    );

    return new OktaCredentialsProvider(new TokenManager(idp, params.tokenManagerConfig), idp, {
      onReAuthenticationError: params.onReAuthenticationError,
      credentialsMapper: params.credentialsMapper ?? SUB_CREDENTIALS_MAPPER,
      onRetryableError: params.onRetryableError
    });
  }

}

/**
 * `offline_access` makes Okta return a refresh token, which is needed to renew the access token.
 */
const REQUIRED_SCOPES = ['openid', 'offline_access'];

export type CredentialParams = {
  /**
   * The issuer URL of the Okta authorization server, for example
   * `https://example.okta.com/oauth2/default`.
   */
  issuer: string;
  clientId: string;
  scopes?: string[];

  tokenManagerConfig: TokenManagerConfig
  onReAuthenticationError?: (error: ReAuthenticationError) => void
  credentialsMapper?: (token: OktaToken) => BasicAuth
  onRetryableError?: (error: string) => void
}

export type AuthCodePKCEParams = CredentialParams & {
  redirectUri: string;
};

export type RefreshTokenParams = CredentialParams & {
  refreshToken: string;
  /**
   * Called with the new refresh token when Okta replaces the one in use (refresh token rotation).
   */
  onRefreshTokenChange?: (refreshToken: string) => void;
};

export type PKCEParams = {
  /**
   * The authorization code: the `code` query parameter of the URL Okta redirected the browser to.
   */
  code: string;
  /**
   * The PKCE verifier of this sign-in, from `getPKCECodes()`.
   */
  verifier: string;
}

/**
 * The most important part of the RetryPolicy is the `isRetryable` function. This function is used to determine if a request should be retried based
 * on the error returned from the identity provider. The default is to retry on network errors only.
 */
export const DEFAULT_RETRY_POLICY: RetryPolicy = {
  // currently only retry on network errors
  isRetryable: (error: unknown) => isNetworkError(error),
  maxAttempts: 10,
  initialDelayMs: 100,
  maxDelayMs: 100000,
  backoffMultiplier: 2,
  jitterPercentage: 0.1
};

export const DEFAULT_TOKEN_MANAGER_CONFIG: TokenManagerConfig = {
  retry: DEFAULT_RETRY_POLICY,
  expirationRefreshRatio: 0.7 // Refresh token when 70% of the token has expired
}

/**
 * The Okta SDK sends its requests with `fetch`. In Node a request that could not be sent fails with
 * a `TypeError` whose message is `fetch failed`; the SDK passes that error through unchanged.
 * The SDK's own network error (`APIClientError`, "Network failure: ...") is covered as well.
 */
function isNetworkError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return (error instanceof TypeError && error.message === 'fetch failed') ||
    (error.name === 'APIClientError' && error.message.startsWith('Network failure'));
}

const PKCE_METHOD = 'S256';
const VERIFIER_NOT_NEEDED = 'not-needed-for-the-authorization-url';

/**
 * The nonce of a sign-in, which Okta copies into the ID token and the SDK checks there. It is
 * derived from the PKCE challenge, so that it can be computed again from the verifier when the
 * code is exchanged and does not have to be stored.
 */
function nonceOf(challenge: string): string {
  return createHash('sha256').update(`nonce:${challenge}`).digest('base64url');
}

/**
 * This class wraps the `OAuth2Client` and `AuthorizationCodeFlow` of the Okta SDK for the flows
 * of `OktaCredentialsProviderFactory`.
 */
export class OktaFlowHelper {
  #client: Promise<InstanceType<OktaSdk['foundation']['OAuth2Client']>> | undefined;

  private constructor(
    readonly issuer: string,
    readonly clientId: string,
    readonly scopes: string[],
    readonly redirectUri: string | undefined,
    readonly allowHTTP: boolean
  ) {}

  #getClient() {
    this.#client ??= loadOktaSdk().then(({ foundation }) => new foundation.OAuth2Client({
      baseURL: this.issuer,
      clientId: this.clientId,
      scopes: this.scopes,
      allowHTTP: this.allowHTTP
    }));
    this.#client.catch(() => { this.#client = undefined; });
    return this.#client;
  }

  #getRedirectUri(): string {
    if (this.redirectUri === undefined) {
      throw new Error('A redirectUri is required for the Authorization Code Flow');
    }
    return this.redirectUri;
  }

  /**
   * Generates the PKCE codes of one sign-in. The application keeps them until Okta redirects the
   * browser back.
   */
  static async generatePKCE(): Promise<{
    verifier: string;
    challenge: string;
    challengeMethod: string;
  }> {
    const { foundation } = await loadOktaSdk();
    const { verifier, challenge, method } = await foundation.PKCE.generate();
    return { verifier, challenge, challengeMethod: method };
  }

  /**
   * Returns the URL of Okta's sign-in page for a sign-in with the given PKCE challenge.
   */
  async getAuthCodeUrl(pkceCodes: { challenge: string; challengeMethod: string }): Promise<string> {
    if (pkceCodes.challengeMethod !== PKCE_METHOD) {
      throw new Error(`Unsupported PKCE challenge method "${pkceCodes.challengeMethod}", expected "${PKCE_METHOD}"`);
    }
    const redirectUri = this.#getRedirectUri();
    const { foundation, flows } = await loadOktaSdk();
    const client = await this.#getClient();

    // One flow object per sign-in: a flow object tracks a single sign-in at a time.
    const flow = new flows.AuthorizationCodeFlow(client, { redirectUri });
    const url = await flow.start({}, {
      // PKCE ties the code to this sign-in, so the application does not have to check the state
      state: foundation.randomBytes(),
      nonce: nonceOf(pkceCodes.challenge),
      pkce: { challenge: pkceCodes.challenge, method: PKCE_METHOD },
      // Only the challenge goes into the URL. The SDK generates new PKCE codes when this is
      // empty, and the real verifier is with the application until `acquireTokenByCode()`.
      verifier: VERIFIER_NOT_NEEDED
    });

    return url.href;
  }

  /**
   * Exchanges the authorization code for tokens.
   */
  async acquireTokenByCode(params: PKCEParams): Promise<OktaToken> {
    const redirectUri = this.#getRedirectUri();
    const { foundation, flows } = await loadOktaSdk();
    const client = await this.#getClient();

    const flow = new flows.AuthorizationCodeFlow(client, { redirectUri });

    // The SDK takes the verifier and the nonce of a sign-in from a stored transaction, which it
    // looks up by `state`. It is stored here only for the duration of the exchange.
    const state = foundation.randomBytes();
    const challenge = createHash('sha256').update(params.verifier).digest('base64url');
    await new flows.AuthTransaction({
      state,
      nonce: nonceOf(challenge),
      verifier: params.verifier,
      redirectUri: flow.redirectUri
    }).save();

    try {
      const { token } = await flow.resume(new URLSearchParams({ code: params.code, state }));
      return token;
    } finally {
      await flows.AuthTransaction.remove(state);
    }
  }

  /**
   * Gets an access token with a refresh token that was issued earlier, for the scopes of this
   * helper.
   */
  async acquireTokenByRefreshToken(refreshToken: string): Promise<OktaToken> {
    const { foundation } = await loadOktaSdk();
    const client = await this.#getClient();

    return foundation.Token.from(refreshToken, client);
  }

  static create(params: {
    issuer: string;
    clientId: string;
    redirectUri?: string;
    scopes?: string[];
    /**
     * TEST ONLY. Allows an `http://` issuer, so that tests can run against a local mock identity
     * provider. Okta issuers are always `https://`; do not set this in an application.
     * @internal
     */
    allowHTTP?: boolean;
  }): OktaFlowHelper {
    return new OktaFlowHelper(
      params.issuer,
      params.clientId,
      params.scopes ?? REQUIRED_SCOPES,
      params.redirectUri,
      params.allowHTTP ?? false
    );
  }
}
