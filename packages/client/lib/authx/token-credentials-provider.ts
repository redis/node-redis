import { BasicAuth, ReAuthenticationError, StreamingCredentialsListener, StreamingCredentialsProvider } from './credentials-provider';
import { Disposable } from './disposable';
import { IdentityProvider } from './identity-provider';
import { Token } from './token';
import { IDPError, TokenManager } from './token-manager';

export interface TokenCredentialsProviderOptions<T> {
  /**
   * Turns a token of the identity provider into the username and password that are sent to Redis.
   */
  credentialsMapper: (token: T) => BasicAuth;
  onReAuthenticationError?: (error: ReAuthenticationError) => void;
  onRetryableError?: (error: string) => void;
}

/**
 * A streaming credentials provider on top of a token manager and an identity provider.
 * It requests the first token when the first listener subscribes, and passes every renewed token
 * on to all subscribed listeners.
 *
 * @type T The type of the native token of the identity provider.
 */
export class TokenCredentialsProvider<T> implements StreamingCredentialsProvider {
  readonly type = 'streaming-credentials-provider';

  readonly #listeners: Set<StreamingCredentialsListener<BasicAuth>> = new Set();

  #tokenManagerDisposable: Disposable | null = null;
  #isStarting: boolean = false;

  #pendingSubscribers: Array<{
    resolve: (value: [BasicAuth, Disposable]) => void;
    reject: (error: Error) => void;
    pendingListener: StreamingCredentialsListener<BasicAuth>;
  }> = [];

  readonly #credentialsMapper: (token: T) => BasicAuth;
  readonly #onRetryableError?: (error: string) => void;

  onReAuthenticationError: (error: ReAuthenticationError) => void;

  constructor(
    public readonly tokenManager: TokenManager<T>,
    public readonly idp: IdentityProvider<T>,
    options: TokenCredentialsProviderOptions<T>
  ) {
    this.#credentialsMapper = options.credentialsMapper;
    this.#onRetryableError = options.onRetryableError;
    this.onReAuthenticationError = options.onReAuthenticationError ?? DEFAULT_ERROR_HANDLER;
  }

  async subscribe(
    listener: StreamingCredentialsListener<BasicAuth>
  ): Promise<[BasicAuth, Disposable]> {

    const currentToken = this.tokenManager.getCurrentToken();

    if (currentToken) {
      return [this.#credentialsMapper(currentToken.value), this.#createDisposable(listener)];
    }

    if (this.#isStarting) {
      return new Promise((resolve, reject) => {
        this.#pendingSubscribers.push({ resolve, reject, pendingListener: listener });
      });
    }

    this.#isStarting = true;
    try {
      const initialToken = await this.#startTokenManagerAndObtainInitialToken();

      this.#pendingSubscribers.forEach(({ resolve, pendingListener }) => {
        resolve([this.#credentialsMapper(initialToken.value), this.#createDisposable(pendingListener)]);
      });
      this.#pendingSubscribers = [];

      return [this.#credentialsMapper(initialToken.value), this.#createDisposable(listener)];
    } catch (error) {
      // the subscribers that were waiting for the first token must not wait forever
      this.#pendingSubscribers.forEach(({ reject }) => reject(error as Error));
      this.#pendingSubscribers = [];
      throw error;
    } finally {
      this.#isStarting = false;
    }
  }

  #createTokenManagerListener(subscribers: Set<StreamingCredentialsListener<BasicAuth>>) {
    return {
      onError: (error: IDPError): void => {
        if (!error.isRetryable) {
          subscribers.forEach(listener => listener.onError(error));
        } else {
          this.#onRetryableError?.(error.message);
        }
      },
      onNext: (token: { value: T }): void => {
        const credentials = this.#credentialsMapper(token.value);
        subscribers.forEach(listener => listener.onNext(credentials));
      }
    };
  }

  #createDisposable(listener: StreamingCredentialsListener<BasicAuth>): Disposable {
    this.#listeners.add(listener);

    return {
      dispose: () => {
        this.#listeners.delete(listener);
        if (this.#listeners.size === 0 && this.#tokenManagerDisposable) {
          this.#tokenManagerDisposable.dispose();
          this.#tokenManagerDisposable = null;
        }
      }
    };
  }

  async #startTokenManagerAndObtainInitialToken(): Promise<Token<T>> {
    const { ttlMs, token: initialToken } = await this.idp.requestToken();

    const token = this.tokenManager.wrapAndSetCurrentToken(initialToken, ttlMs);
    this.#tokenManagerDisposable = this.tokenManager.start(
      this.#createTokenManagerListener(this.#listeners),
      this.tokenManager.calculateRefreshTime(token)
    );
    return token;
  }

  public hasActiveSubscriptions(): boolean {
    return this.#tokenManagerDisposable !== null && this.#listeners.size > 0;
  }

  public getSubscriptionsCount(): number {
    return this.#listeners.size;
  }

  public getTokenManager() {
    return this.tokenManager;
  }

  public getCurrentCredentials(): BasicAuth | null {
    const currentToken = this.tokenManager.getCurrentToken();
    return currentToken ? this.#credentialsMapper(currentToken.value) : null;
  }

}

const DEFAULT_ERROR_HANDLER = (error: ReAuthenticationError) =>
  console.error('ReAuthenticationError', error);
