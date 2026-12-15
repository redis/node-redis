import { RetryPolicy, TokenManager, TokenManagerConfig, ReAuthenticationError, BasicAuth } from '@redis/client/dist/lib/authx';
import { OAuthCredentialsProvider, SUB_CREDENTIALS_MAPPER } from './oauth-credentials-provider';
import { OAuthIdentityProvider, OAuthToken } from './oauth-identity-provider';

/**
 * `openid-client` is published as ES modules only, and this package is CommonJS, so it is loaded
 * with a dynamic import the first time it is needed.
 */
type OpenidClient = typeof import('openid-client', { with: { 'resolution-mode': 'import' } });

let openidClient: Promise<OpenidClient> | undefined;

function loadOpenidClient(): Promise<OpenidClient> {
  openidClient ??= import('openid-client');
  // a failed load must not be cached
  openidClient.catch(() => { openidClient = undefined; });
  return openidClient;
}

/**
 * This class is used to create credentials providers for different types of authentication flows.
 */
export class OAuthCredentialsProviderFactory {

  /**
   * This method is used to create a credentials provider for the OAuth 2.0 Client Credentials
   * flow with a client secret: the application authenticates as itself, with no user involved.
   *
   * The flow has no refresh token. The first access token and every renewal are obtained with
   * the client ID and the client secret.
   *
   * @param params
   */
  static createForClientCredentials(
    params: ClientCredentialsParams
  ): OAuthCredentialsProvider {
    const flow = OAuthFlowHelper.create(params);

    const idp = new OAuthIdentityProvider(() => flow.acquireTokenByClientCredentials());

    return new OAuthCredentialsProvider(new TokenManager(idp, params.tokenManagerConfig), idp, {
      onReAuthenticationError: params.onReAuthenticationError,
      credentialsMapper: params.credentialsMapper ?? SUB_CREDENTIALS_MAPPER,
      onRetryableError: params.onRetryableError
    });
  }

}

export type CredentialParams = {
  /**
   * The issuer URL of the authorization server, for example
   * `https://idp.example.com/realms/my-realm`. The server's endpoints are discovered from
   * `<issuer>/.well-known/openid-configuration`.
   */
  issuer: string;
  clientId: string;
  /**
   * The scopes to request. When empty, the authorization server issues its default scopes for
   * the client.
   */
  scopes?: string[];
  /**
   * Other parameters to send with every token request, for servers that need them. For example
   * `{ audience: 'https://api.example.com' }` or `{ resource: 'https://api.example.com' }`.
   */
  tokenParameters?: Record<string, string>;

  tokenManagerConfig: TokenManagerConfig
  onReAuthenticationError?: (error: ReAuthenticationError) => void
  credentialsMapper?: (token: OAuthToken) => BasicAuth
  onRetryableError?: (error: string) => void
}

export type ClientCredentialsParams = CredentialParams & {
  clientSecret: string;
  /**
   * How the client secret is sent to the token endpoint: in the request body
   * (`client_secret_post`, the default) or in the `Authorization` header (`client_secret_basic`).
   * Authorization servers usually accept both.
   */
  clientAuthentication?: ClientAuthenticationMethod;
};

export type ClientAuthenticationMethod = 'client_secret_post' | 'client_secret_basic';

/**
 * The most important part of the RetryPolicy is the `isRetryable` function. This function is used to determine if a request should be retried based
 * on the error returned from the identity provider. The default is to retry a request that could not be sent or was
 * not answered in time, and a request that the server answered with HTTP 429 or 5xx.
 */
export const DEFAULT_RETRY_POLICY: RetryPolicy = {
  isRetryable,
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
 * The errors of a token request that are worth another attempt. Every other error is final: the
 * server refused the request, and it would refuse it again.
 */
const RETRYABLE_ERRORS: Array<(error: Error) => boolean> = [
  // The request could not be sent. `openid-client` sends with `fetch`, which fails with this
  // error in Node.
  error => error instanceof TypeError && error.message === 'fetch failed',
  // The server did not answer in time (30 seconds)
  error => (error as { code?: unknown }).code === 'OAUTH_TIMEOUT',
  // The server limits the rate of requests (429), or failed on its side (5xx)
  error => {
    const status = httpStatusOf(error);
    return status !== undefined && (status === 429 || status >= 500);
  }
];

function isRetryable(error: unknown): boolean {
  return error instanceof Error && RETRYABLE_ERRORS.some(matches => matches(error));
}

/**
 * The HTTP status of the reply an error stands for, when it stands for one.
 */
function httpStatusOf(error: Error): number | undefined {
  // the reply was an OAuth error
  if (error instanceof OAuthTokenError) return error.status;
  // The reply was something else, for example the error page of a proxy. `openid-client` puts
  // such a reply into the `cause` of its error.
  if (error.cause instanceof Response) return error.cause.status;
  return undefined;
}

/**
 * The authorization server refused a token request. `message` is the OAuth error code, followed
 * by the server's description when it sent one.
 */
export class OAuthTokenError extends Error {
  constructor(
    /** The OAuth error code, for example `invalid_client`. */
    readonly error: string,
    readonly errorDescription: string | undefined,
    /** The HTTP status of the reply. */
    readonly status: number,
    options?: ErrorOptions
  ) {
    super(errorDescription ? `${error}: ${errorDescription}` : error, options);
    this.name = 'OAuthTokenError';
  }
}

/**
 * This class wraps `openid-client` for the flows of `OAuthCredentialsProviderFactory`.
 * It is not part of the package's public API.
 *
 * @internal
 */
export class OAuthFlowHelper {
  #configuration: Promise<InstanceType<OpenidClient['Configuration']>> | undefined;

  private constructor(
    readonly issuer: string,
    readonly clientId: string,
    readonly clientSecret: string,
    readonly clientAuthentication: ClientAuthenticationMethod,
    readonly scopes: string[],
    readonly tokenParameters: Record<string, string>
  ) {}

  /**
   * Discovers the endpoints of the authorization server, once. A failed discovery is not kept,
   * so the next token request tries again.
   */
  #getConfiguration() {
    this.#configuration ??= loadOpenidClient().then(oidc => oidc.discovery(
      new URL(this.issuer),
      this.clientId,
      undefined,
      this.clientAuthentication === 'client_secret_basic' ?
        oidc.ClientSecretBasic(this.clientSecret) :
        oidc.ClientSecretPost(this.clientSecret)
    ));
    this.#configuration.catch(() => { this.#configuration = undefined; });
    return this.#configuration;
  }

  /**
   * Requests an access token with the client's own credentials. Every call is a request to the
   * token endpoint: nothing is cached, because the token manager decides when to renew.
   */
  async acquireTokenByClientCredentials(): Promise<OAuthToken> {
    const oidc = await loadOpenidClient();
    const configuration = await this.#getConfiguration();

    const parameters = { ...this.tokenParameters };
    if (this.scopes.length > 0) {
      parameters.scope = this.scopes.join(' ');
    }

    const response = await oidc.clientCredentialsGrant(configuration, parameters).catch(error => {
      if (error instanceof oidc.ResponseBodyError) {
        // The library's message does not say what the server answered, and the message is all
        // that reaches the listeners of the credentials provider.
        throw new OAuthTokenError(error.error, error.error_description, error.status, { cause: error });
      }
      throw error;
    });
    if (typeof response.expires_in !== 'number') {
      // `expires_in` is optional in OAuth 2.0, but without it the renewal cannot be scheduled
      throw new Error('The token response has no "expires_in"');
    }
    return {
      accessToken: response.access_token,
      tokenType: response.token_type,
      expiresIn: response.expires_in,
      scope: response.scope
    };
  }

  static create(params: {
    issuer: string;
    clientId: string;
    clientSecret: string;
    clientAuthentication?: ClientAuthenticationMethod;
    scopes?: string[];
    tokenParameters?: Record<string, string>;
  }): OAuthFlowHelper {
    return new OAuthFlowHelper(
      params.issuer,
      params.clientId,
      params.clientSecret,
      params.clientAuthentication ?? 'client_secret_post',
      params.scopes ?? [],
      params.tokenParameters ?? {}
    );
  }
}
