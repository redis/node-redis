import { IdentityProvider, TokenResponse } from '@redis/client/dist/lib/authx';

/**
 * An access token as the authorization server returned it.
 */
export type OAuthToken = {
  accessToken: string;
  /** The token type, usually `Bearer`. */
  tokenType: string;
  /** The lifetime of the access token in seconds, counted from the moment it was issued. */
  expiresIn: number;
  /** The scopes of the access token, when the authorization server reports them. */
  scope?: string;
};

/**
 * An identity provider backed by an OAuth 2.0 authorization server.
 * `getToken` is called for the first token and again for every renewal.
 */
export class OAuthIdentityProvider implements IdentityProvider<OAuthToken> {
  private readonly getToken: () => Promise<OAuthToken>;

  constructor(getToken: () => Promise<OAuthToken>) {
    this.getToken = getToken;
  }

  async requestToken(): Promise<TokenResponse<OAuthToken>> {
    const result = await this.getToken();

    if (!result?.accessToken || typeof result.expiresIn !== 'number') {
      throw new Error('Invalid token response');
    }
    // The token was just issued, so its lifetime is the time left.
    return {
      token: result,
      ttlMs: result.expiresIn * 1000
    };
  }

}
