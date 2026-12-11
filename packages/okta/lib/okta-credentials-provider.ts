import {
  BasicAuth, IdentityProvider, TokenManager, TokenCredentialsProvider,
  TokenCredentialsProviderOptions
} from '@redis/client/dist/lib/authx';
import { OktaToken } from './okta-identity-provider';

/**
 * A streaming credentials provider that gets its tokens from Okta.
 * Use one of the methods of `OktaCredentialsProviderFactory` to create an instance for a given
 * authentication flow.
 */
export class OktaCredentialsProvider extends TokenCredentialsProvider<OktaToken> {
  constructor(
    tokenManager: TokenManager<OktaToken>,
    idp: IdentityProvider<OktaToken>,
    options: Partial<TokenCredentialsProviderOptions<OktaToken>> = {}
  ) {
    super(tokenManager, idp, { ...options, credentialsMapper: options.credentialsMapper ?? SUB_CREDENTIALS_MAPPER });
  }
}

/**
 * Maps an Okta token to Redis credentials: the username is the `sub` claim of the access token,
 * the password is the access token.
 *
 * Redis accepts an Okta token with no username, with `default`, or with the value of the claim
 * the cluster maps to roles, which is `sub` in the documented setup.
 */
export const SUB_CREDENTIALS_MAPPER = (token: OktaToken): BasicAuth => {
  const { sub } = decodeAccessTokenClaims(token.accessToken);
  if (typeof sub !== 'string' || sub === '') {
    throw new Error('The Okta access token has no "sub" claim');
  }
  return {
    username: sub,
    password: token.accessToken
  };
};

export const DEFAULT_CREDENTIALS_MAPPER = SUB_CREDENTIALS_MAPPER;

/**
 * Reads the claims of a JWT access token without verifying it. Redis verifies the token.
 */
export function decodeAccessTokenClaims(accessToken: string): Record<string, unknown> {
  const payload = accessToken.split('.')[1];
  if (!payload) {
    throw new Error('The Okta access token is not a JWT');
  }
  try {
    return JSON.parse(Buffer.from(payload, 'base64url').toString());
  } catch {
    throw new Error('The Okta access token is not a JWT');
  }
}
