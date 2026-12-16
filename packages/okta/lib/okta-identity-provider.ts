import type { Token } from '@okta/auth-foundation' with { 'resolution-mode': 'import' };
import { IdentityProvider, TokenResponse } from '@redis/client/dist/lib/authx';

/**
 * The token type of the Okta SDK (`@okta/auth-foundation`).
 */
export type OktaToken = Token;

/**
 * An identity provider backed by the Okta SDK.
 * `getToken` is called for the first token and again for every renewal.
 */
export class OktaIdentityProvider implements IdentityProvider<OktaToken> {
  private readonly getToken: () => Promise<OktaToken>;

  constructor(getToken: () => Promise<OktaToken>) {
    this.getToken = getToken;
  }

  async requestToken(): Promise<TokenResponse<OktaToken>> {
    const result = await this.getToken();

    if (!result?.accessToken || typeof result.expiresIn !== 'number') {
      throw new Error('Invalid token response');
    }
    // `expiresIn` is the lifetime in seconds as Okta returned it. The token was just issued, so
    // this is the time left. `expiresAt` is not used: the SDK computes it on a clock it aligns
    // with the Okta server, which can differ from the local clock.
    return {
      token: result,
      ttlMs: result.expiresIn * 1000
    };
  }

}
