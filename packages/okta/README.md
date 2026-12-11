# @redis/okta

Secure token-based authentication for Redis clients using Okta.

## Features

- Token-based authentication using Okta
- Automatic token refresh before expiration
- Automatic re-authentication of all connections after token refresh
- Support for two authentication flows:
  - Authorization Code with PKCE flow (a person signs in to Okta in a browser)
  - Refresh token (start from a refresh token that was issued earlier)
- Built-in retry mechanisms for transient failures

## Requirements

- Node.js `>= 20.11.0`
- A Redis server that is configured to accept access tokens of your Okta authorization server
- An Okta application with the `Refresh Token` grant type enabled, and the `offline_access` scope
  allowed by the authorization server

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

## Usage Examples

### Authorization Code with PKCE

A person signs in to Okta in a browser. Your application sends the browser to Okta, Okta sends it
back to your `redirectUri`, and the provider exchanges the result for tokens. The access token is
then renewed with the refresh token, without another sign-in.

```typescript
import { createClient } from '@redis/client';
import { OktaCredentialsProviderFactory } from '@redis/okta';

const { getAuthCodeUrl, createCredentialsProvider } =
  OktaCredentialsProviderFactory.createForAuthorizationCodeWithPKCE({
    issuer: 'https://example.okta.com/oauth2/default',
    clientId: 'your-client-id',
    redirectUri: 'http://localhost:3000/redirect',
    tokenManagerConfig: {
      expirationRefreshRatio: 0.8 // Refresh token after 80% of its lifetime
    }
  });

// 1. Send the user's browser to Okta
const authCodeUrl = await getAuthCodeUrl();

// 2. Okta redirects the browser to redirectUri with `code` and `state` in the query.
//    Pass that full URL on, for example from your HTTP handler for /redirect:
const provider = createCredentialsProvider({
  redirectUrl: 'http://localhost:3000/redirect?code=...&state=...'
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

The state of a sign-in (PKCE verifier, `state` and `nonce`) is kept in memory between
`getAuthCodeUrl()` and `createCredentialsProvider()`, so both must be called in the same process.

### Refresh Token

Use this when a refresh token was issued earlier, for example by a one-time sign-in, and the
application runs without a browser. The first access token and every renewal are obtained with the
refresh token.

```typescript
import { createClient } from '@redis/client';
import { OktaCredentialsProviderFactory } from '@redis/okta';

const provider = OktaCredentialsProviderFactory.createForRefreshToken({
  issuer: 'https://example.okta.com/oauth2/default',
  clientId: 'your-client-id',
  refreshToken: 'your-refresh-token',
  onRefreshTokenChange: refreshToken => {
    // store the new refresh token
  },
  tokenManagerConfig: {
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
    username: '',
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
decided by `isRetryable`; the exported `DEFAULT_RETRY_POLICY` retries network failures:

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
