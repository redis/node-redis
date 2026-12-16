import {
  BasicAuth, IdentityProvider, TokenManager, TokenCredentialsProvider,
  TokenCredentialsProviderOptions
} from '@redis/client/dist/lib/authx';
import { OAuthToken } from './oauth-identity-provider';

/**
 * A streaming credentials provider that gets its tokens from an OAuth 2.0 authorization server.
 * Use one of the methods of `OAuthCredentialsProviderFactory` to create an instance for a given
 * authentication flow.
 */
export class OAuthCredentialsProvider extends TokenCredentialsProvider<OAuthToken> {
  constructor(
    tokenManager: TokenManager<OAuthToken>,
    idp: IdentityProvider<OAuthToken>,
    options: Partial<TokenCredentialsProviderOptions<OAuthToken>> = {}
  ) {
    super(tokenManager, idp, { ...options, credentialsMapper: options.credentialsMapper ?? SUB_CREDENTIALS_MAPPER });
  }
}

/**
 * Maps a token to Redis credentials: the username is the `sub` claim of the access token, the
 * password is the access token. The access token must be a JWT.
 *
 * `sub` is the claim Redis identifies the caller by unless the server is configured otherwise.
 * Pass a `credentialsMapper` to the factory when the server expects another username.
 */
export const SUB_CREDENTIALS_MAPPER = (token: OAuthToken): BasicAuth => {
  const { sub } = decodeAccessTokenClaims(token.accessToken);
  if (typeof sub !== 'string' || sub === '') {
    throw new Error('The access token has no "sub" claim');
  }
  return {
    username: sub,
    password: token.accessToken
  };
};

/**
 * Reads the claims of a JWT access token without verifying it. Redis verifies the token.
 */
export function decodeAccessTokenClaims(accessToken: string): Record<string, unknown> {
  const payload = accessToken.split('.')[1];
  if (!payload) {
    throw new Error('The access token is not a JWT');
  }
  try {
    return JSON.parse(Buffer.from(payload, 'base64url').toString());
  } catch {
    throw new Error('The access token is not a JWT');
  }
}
