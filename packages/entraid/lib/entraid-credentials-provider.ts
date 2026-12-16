import { AuthenticationResult } from '@azure/msal-common/node';
import { AccessToken } from '@azure/core-auth';
import {
  BasicAuth, IdentityProvider, TokenManager, TokenCredentialsProvider,
  TokenCredentialsProviderOptions
} from '@redis/client/dist/lib/authx';

/**
 * A streaming credentials provider that uses the Entraid identity provider to provide credentials.
 * Please use one of the factory functions in `entraid-credetfactories.ts` to create an instance of this class for the different
 * type of authentication flows.
 */

export type AuthenticationResponse = AuthenticationResult | AccessToken

export class EntraidCredentialsProvider extends TokenCredentialsProvider<AuthenticationResponse> {
  constructor(
    tokenManager: TokenManager<AuthenticationResponse>,
    idp: IdentityProvider<AuthenticationResponse>,
    options: Partial<TokenCredentialsProviderOptions<AuthenticationResponse>> = {}
  ) {
    super(tokenManager, idp, { ...options, credentialsMapper: options.credentialsMapper ?? DEFAULT_CREDENTIALS_MAPPER });
  }
}

export const DEFAULT_CREDENTIALS_MAPPER = (token: AuthenticationResponse): BasicAuth => {
  if (isAuthenticationResult(token)) {
    return {
      username: token.uniqueId,
      password: token.accessToken
    }
  } else {
    return OID_CREDENTIALS_MAPPER(token)
  }
};

export const OID_CREDENTIALS_MAPPER = (token: (AuthenticationResult | AccessToken)) => {

  if (isAuthenticationResult(token)) {
    // Client credentials flow is app-only authentication (no user context),
    // so only access token is provided without user-specific claims (uniqueId, idToken, ...)
    // this means that we need to extract the oid from the access token manually
    const accessToken = JSON.parse(Buffer.from(token.accessToken.split('.')[1], 'base64').toString());

    return ({
      username: accessToken.oid,
      password: token.accessToken
    })
  } else {
    const accessToken = JSON.parse(Buffer.from(token.token.split('.')[1], 'base64').toString());

    return ({
      username: accessToken.oid,
      password: token.token
    })
  }

}

/**
 * Type guard to check if a token is an MSAL AuthenticationResult
 * 
 * @param auth - The token to check
 * @returns true if the token is an AuthenticationResult
 */
export function isAuthenticationResult(auth: AuthenticationResult | AccessToken): auth is AuthenticationResult {
  return typeof (auth as AuthenticationResult).accessToken === 'string' && 
         !('token' in auth)
}

/**
 * Type guard to check if a token is an Azure Identity AccessToken
 * 
 * @param auth - The token to check
 * @returns true if the token is an AccessToken
 */
export function isAccessToken(auth: AuthenticationResult | AccessToken): auth is AccessToken {
  return typeof (auth as AccessToken).token === 'string' && 
         !('accessToken' in auth);
}