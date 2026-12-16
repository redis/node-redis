# @redis/oauth

Secure token-based authentication for Redis clients using any OAuth 2.0 authorization server.

## Features

- Token-based authentication with the OAuth 2.0 Client Credentials flow (client ID and client secret)
- Not tied to one identity provider: works with authorization servers that publish OpenID Connect discovery metadata
- Automatic token refresh before expiration
- Automatic re-authentication of all connections after token refresh
- Built-in retry mechanisms for transient failures

## Requirements

- Node.js `>= 20`
- A Redis server that is configured to accept access tokens of your authorization server
- A client (application) registered at the authorization server that may use the Client Credentials flow, with a client secret

`@redis/oauth` is built on [`openid-client`](https://github.com/panva/openid-client).

## Installation

```bash
npm install @redis/client
npm install @redis/oauth
```

## Getting Started

The `OAuthCredentialsProviderFactory` class provides factory methods to create a credentials
provider for an authentication flow:

- `createForClientCredentials`: Use for service-to-service authentication, where the application
  authenticates as itself with a client secret and no user is involved

It takes the issuer URL of your authorization server (for example
`https://idp.example.com/realms/my-realm`), from which the server's endpoints are discovered, and
the client ID and client secret of your application.

### Supported OAuth 2.0 flows

| Factory method | OAuth 2.0 flow | Grant type | Who authenticates |
| --- | --- | --- | --- |
| `createForClientCredentials` | Client Credentials | `client_credentials` | The application, with its client secret |

For a person signing in to Okta or Microsoft Entra ID in a browser, see
[`@redis/okta`](../okta) and [`@redis/entraid`](../entraid).

## Usage Examples

### Client Credentials flow with a client secret

```typescript
import { createClient } from '@redis/client';
import { OAuthCredentialsProviderFactory, DEFAULT_TOKEN_MANAGER_CONFIG } from '@redis/oauth';

const provider = OAuthCredentialsProviderFactory.createForClientCredentials({
  issuer: 'https://idp.example.com/realms/my-realm',
  clientId: 'your-client-id',
  clientSecret: 'your-client-secret',
  tokenManagerConfig: {
    ...DEFAULT_TOKEN_MANAGER_CONFIG,
    expirationRefreshRatio: 0.8 // Refresh token after 80% of its lifetime
  }
});

const client = createClient({
  url: 'rediss://your-host',
  credentialsProvider: provider
});

await client.connect();
```

This flow has no refresh token. The first access token and every renewal are requested with the
client ID and the client secret, so the client secret must stay available to the application.

### Options

```typescript
const provider = OAuthCredentialsProviderFactory.createForClientCredentials({
  issuer: 'https://idp.example.com/realms/my-realm',
  clientId: 'your-client-id',
  clientSecret: 'your-client-secret',

  // Scopes to request. Without them the server issues its default scopes for the client.
  scopes: ['redis'],

  // Other parameters for the token request, for servers that need them.
  tokenParameters: { audience: 'https://redis.example.com' },

  // How the client secret is sent: in the request body (the default) or in the
  // Authorization header.
  clientAuthentication: 'client_secret_basic',

  tokenManagerConfig: {
    ...DEFAULT_TOKEN_MANAGER_CONFIG,
    expirationRefreshRatio: 0.8
  }
});
```

| Option | Default | Use it when |
| --- | --- | --- |
| `scopes` | none | The server issues the right access token only for certain scopes |
| `tokenParameters` | none | The server needs another parameter, such as `audience` or `resource` |
| `clientAuthentication` | `client_secret_post` | The server accepts the client secret only in the `Authorization` header |

When the certificate of the authorization server is signed by a private certificate authority,
start Node with [`NODE_EXTRA_CA_CERTS`](https://nodejs.org/api/cli.html#node_extra_ca_certsfile)
set to the path of that authority's certificate.

## Username

By default the provider authenticates with the `sub` claim of the access token as the username and
the access token as the password. For the Client Credentials flow, `sub` identifies the
application, not a person. The access token must be a JWT for this.

Use `credentialsMapper` when your Redis server expects something else:

```typescript
const provider = OAuthCredentialsProviderFactory.createForClientCredentials({
  // ... other config ...
  credentialsMapper: token => ({
    username: 'default',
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
sent, requests the server did not answer in time, and requests it answered with HTTP 429 (rate
limit) or 5xx:

```typescript
import { OAuthCredentialsProviderFactory, DEFAULT_RETRY_POLICY } from '@redis/oauth';

const provider = OAuthCredentialsProviderFactory.createForClientCredentials({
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

When the authorization server refuses a token request, the error is an `OAuthTokenError`. Its
`error` is the OAuth error code (for example `invalid_client`), `errorDescription` is the server's
explanation and `status` is the HTTP status. These errors are not retried, unless the status is
429 or 5xx.
