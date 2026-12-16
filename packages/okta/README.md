# @redis/okta

Secure token-based authentication for Redis clients using Okta.

## Features

- Token-based authentication using Okta
- Automatic token refresh before expiration
- Automatic re-authentication of all connections after token refresh
- Support for two Okta flows:
  - Authorization Code flow with PKCE (a person signs in to Okta in a browser)
  - Refresh Token grant (start from a refresh token that was issued earlier)
- Built-in retry mechanisms for transient failures

## Requirements

- Node.js `>= 20.11.0`
- A Redis server that is configured to accept access tokens of your Okta authorization server
- An Okta application and authorization server that are set up as described in
  [Okta setup](#okta-setup)

`@redis/okta` is built on the [Okta Client SDK for JavaScript](https://github.com/okta/okta-client-javascript)
(`@okta/auth-foundation` and `@okta/oauth2-flows`), which is in beta.

## Installation

```bash
npm install @redis/client
npm install @redis/okta
```

## Getting Started

The first step to using @redis/okta is choosing the right credentials provider for your authentication needs. The `OktaCredentialsProviderFactory` class provides factory methods to create the appropriate provider:

- `createForAuthorizationCodeWithPKCE`: Use for interactive authentication flows in user applications
- `createForRefreshToken`: Use when you already have a refresh token and no browser is available

Both take the issuer URL of your Okta authorization server (for example
`https://example.okta.com/oauth2/default`) and the client ID of your Okta application.

### Supported Okta flows

The names on the right are the ones Okta uses in its documentation and in the Admin Console.

| Factory method | Okta flow | Grant type to enable on the Okta application |
| --- | --- | --- |
| `createForAuthorizationCodeWithPKCE` | [Authorization Code flow with PKCE](https://developer.okta.com/docs/guides/implement-grant-type/authcodepkce/main/) | **Authorization Code** and **Refresh Token** |
| `createForRefreshToken` | Refresh Token grant | **Refresh Token** |

With both methods the access token is renewed with the Refresh Token grant, which needs the
`offline_access` scope.

### Okta flows that are not supported

- **Device Authorization**: the Okta Client SDK for JavaScript does not have it.
- **Client Credentials**: the Okta Client SDK for JavaScript does not have it, and it accepts no
  client secret or private key.
- **Resource Owner Password**: left out on purpose, because the application would have to handle
  the user's password.
- **Token Exchange**: not exposed.

### Okta setup

The following has to be in place in the Okta Admin Console. Each line names what Okta answers when
it is missing.

| Setting | Where | If it is missing |
| --- | --- | --- |
| Application type **Native Application** or **Single-Page Application**, with client authentication **None** | Applications > your application > General | Token requests are refused. The Okta Client SDK for JavaScript supports public clients only. |
| Grant types **Authorization Code** and **Refresh Token** ticked | Applications > your application > General | The sign-in is refused, or no refresh token is returned and the token cannot be renewed. |
| **Proof of possession (DPoP)** unticked | Applications > your application > General | Token requests fail with `invalid_dpop_proof`. |
| Your `redirectUri` listed under **Sign-in redirect URIs**, character for character | Applications > your application > General | The sign-in page shows that the `redirect_uri` parameter must be a Login redirect URI. Only needed for `createForAuthorizationCodeWithPKCE`. |
| An access policy that is assigned to the application, with a rule that allows the grant type of the sign-in (**Authorization Code** for `createForAuthorizationCodeWithPKCE`) and the `offline_access` scope | Security > API > your authorization server > Access Policies | Every token request is refused. A new Okta org has no access policy. |

Use a custom authorization server, such as the one named `default` (issuer
`https://example.okta.com/oauth2/default`). Whether Redis accepts its tokens depends on how your
Redis server is configured.

## Usage Examples

### Authorization Code flow with PKCE (browser sign-in)

tip: see a runnable sample here: [samples/auth-code-pkce/index.ts](./samples/auth-code-pkce/index.ts)

A person signs in to Okta in a browser. Your application sends the browser to Okta, Okta sends it
back to your `redirectUri` with an authorization code, and the provider exchanges that code for
tokens. The access token is then renewed with the refresh token, without another sign-in.

The steps are the same as with `@redis/entraid`:

```typescript
import { createClient } from '@redis/client';
import { OktaCredentialsProviderFactory, DEFAULT_TOKEN_MANAGER_CONFIG } from '@redis/okta';

const { getPKCECodes, getAuthCodeUrl, createCredentialsProvider } =
  OktaCredentialsProviderFactory.createForAuthorizationCodeWithPKCE({
    issuer: 'https://example.okta.com/oauth2/default',
    clientId: 'your-client-id',
    redirectUri: 'http://localhost:3000/redirect',
    tokenManagerConfig: {
      ...DEFAULT_TOKEN_MANAGER_CONFIG,
      expirationRefreshRatio: 0.8 // Refresh token after 80% of its lifetime
    }
  });

// 1. Generate the PKCE codes and keep them for this user, for example in their session
const pkceCodes = await getPKCECodes();
session.pkceCodes = pkceCodes;

// 2. Send the user's browser to Okta
const authCodeUrl = await getAuthCodeUrl({
  challenge: pkceCodes.challenge,
  challengeMethod: pkceCodes.challengeMethod
});

// 3. Okta redirects the browser to redirectUri with `code` in the query.
//    In your handler for /redirect, pass it on with the verifier from step 1:
const provider = createCredentialsProvider({
  code: request.query.code,
  verifier: session.pkceCodes.verifier
});

const client = createClient({
  url: 'rediss://your-host',
  credentialsProvider: provider
});

await client.connect();
```

`redirectUri` must be one of the sign-in redirect URIs of the Okta application.

The scopes `openid` and `offline_access` are always requested. Scopes passed in `scopes` are added
to them.

The package keeps nothing between the steps: your application holds the PKCE codes. The redirect
can therefore be handled by another process or instance than the one that started the sign-in, as
long as both can read the session. An authorization code works once.

### Refresh Token grant

Use this when a refresh token was issued earlier, for example by a one-time sign-in, and the
application runs without a browser. The first access token and every renewal are obtained with the
refresh token.

```typescript
import { createClient } from '@redis/client';
import { OktaCredentialsProviderFactory, DEFAULT_TOKEN_MANAGER_CONFIG } from '@redis/okta';

const provider = OktaCredentialsProviderFactory.createForRefreshToken({
  issuer: 'https://example.okta.com/oauth2/default',
  clientId: 'your-client-id',
  refreshToken: 'your-refresh-token',
  onRefreshTokenChange: refreshToken => {
    // store the new refresh token
  },
  tokenManagerConfig: {
    ...DEFAULT_TOKEN_MANAGER_CONFIG,
    expirationRefreshRatio: 0.8
  }
});

const client = createClient({
  url: 'rediss://your-host',
  credentialsProvider: provider
});

await client.connect();
```

The refresh token must have been issued to `clientId` by `issuer`. `scopes` defaults to
`openid offline_access` and must be within the scopes the refresh token was granted.

#### Refresh token rotation

If the Okta application rotates refresh tokens, each refresh token works once and Okta returns a
new one with every renewal. The provider keeps using the newest one while it runs. Use
`onRefreshTokenChange` to store it, otherwise the refresh token you started with is of no use the
next time your application starts.

## Username

By default the provider authenticates with the `sub` claim of the access token as the username and
the access token as the password. Pass a `credentialsMapper` to send something else, for example
the token without a username:

```typescript
const provider = OktaCredentialsProviderFactory.createForRefreshToken({
  // ... other config ...
  credentialsMapper: token => ({
    password: token.accessToken
  })
});
```

## Important Limitations

### RESP2 PUB/SUB Limitations

When using RESP2 (Redis Serialization Protocol 2), there are important limitations with PUB/SUB:

- **No Re-Authentication in PUB/SUB Mode**: In RESP2, once a connection enters PUB/SUB mode, the socket is blocked and cannot process out-of-band commands like AUTH. This means that connections in PUB/SUB mode cannot be re-authenticated when tokens are refreshed.
- **Connection Eviction**: As a result, PUB/SUB connections will be closed by the server when their tokens expire. The client will need to establish new connections with fresh tokens.

### Transaction Safety

When using token-based authentication, special care must be taken with Redis transactions. The token manager runs in the background and may attempt to re-authenticate connections at any time by sending AUTH commands. This can interfere with manually constructed transactions.

#### ✅ Recommended: Use the Official Transaction API

Always use the official transaction API provided by the client:

```typescript
// Correct way to handle transactions
const multi = client.multi();
multi.set('key1', 'value1');
multi.set('key2', 'value2');
await multi.exec();
```

#### ❌ Avoid: Manual Transaction Construction

Do not manually construct transactions by sending individual MULTI/EXEC commands:

```typescript
// Incorrect and potentially dangerous
await client.sendCommand(['MULTI']);
await client.sendCommand(['SET', 'key1', 'value1']);
await client.sendCommand(['SET', 'key2', 'value2']);
await client.sendCommand(['EXEC']); // Risk of AUTH command being injected before EXEC
```

## Error Handling

The provider includes built-in retry mechanisms for transient errors. Which errors are retried is
decided by `isRetryable`; the exported `DEFAULT_RETRY_POLICY` retries requests that could not be
sent, and requests that Okta answered with HTTP 429 (rate limit) or 5xx:

```typescript
import { OktaCredentialsProviderFactory, DEFAULT_RETRY_POLICY } from '@redis/okta';

const provider = OktaCredentialsProviderFactory.createForRefreshToken({
  // ... other config ...
  tokenManagerConfig: {
    expirationRefreshRatio: 0.8,
    retry: {
      ...DEFAULT_RETRY_POLICY,
      maxAttempts: 3,
      initialDelayMs: 100,
      maxDelayMs: 1000,
      backoffMultiplier: 2
    }
  },
  onRetryableError: error => console.warn(error),
  onReAuthenticationError: error => console.error(error)
});
```

`onRetryableError` is called when a token request fails and will be retried.
`onReAuthenticationError` is called when a connection could not be re-authenticated with a renewed
token.
