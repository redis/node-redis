import { strict as assert } from 'node:assert';
import { OktaIdentityProvider, OktaToken } from './okta-identity-provider';

describe('OktaIdentityProvider', () => {
  it('returns the token with its lifetime in milliseconds', async () => {
    const token = { accessToken: 'access-token', expiresIn: 3600 } as OktaToken;
    const idp = new OktaIdentityProvider(async () => token);

    assert.deepEqual(await idp.requestToken(), { token, ttlMs: 3_600_000 });
  });

  it('asks for a token on every request', async () => {
    let calls = 0;
    const idp = new OktaIdentityProvider(async () => {
      calls++;
      return { accessToken: `access-token-${calls}`, expiresIn: 60 } as OktaToken;
    });

    assert.equal((await idp.requestToken()).token.accessToken, 'access-token-1');
    assert.equal((await idp.requestToken()).token.accessToken, 'access-token-2');
  });

  it('rejects a response without an access token or a lifetime', async () => {
    for (const token of [null, {}, { accessToken: 'access-token' }, { expiresIn: 60 }]) {
      const idp = new OktaIdentityProvider(async () => token as unknown as OktaToken);
      await assert.rejects(idp.requestToken(), /Invalid token response/);
    }
  });

  it('passes on the error of the token source', async () => {
    const idp = new OktaIdentityProvider(() => Promise.reject(new Error('boom')));
    await assert.rejects(idp.requestToken(), /boom/);
  });
});
