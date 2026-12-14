// Browser sign-in with Okta (Authorization Code Flow with PKCE), then a Redis connection that
// authenticates with the user's access token.
//
// Environment:
//   OKTA_ISSUER      issuer of the Okta authorization server, e.g. https://example.okta.com/oauth2/default
//   OKTA_CLIENT_ID   client ID of the Okta application
//   REDIRECT_URI     optional, default http://localhost:3000/redirect. It must be one of the
//                    "Sign-in redirect URIs" of the Okta application.
//   REDIS_HOST, REDIS_PORT   the database, default localhost:6379
//   REDIS_CA_CERT    optional, path of the CA certificate of the database
//
// Run `npm run start:auth-pkce -w @redis/okta` and open http://localhost:3000/login

import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, IncomingMessage, ServerResponse } from 'node:http';
import { createClient } from '@redis/client';
import { DEFAULT_TOKEN_MANAGER_CONFIG, OktaCredentialsProviderFactory } from '../../lib/okta-credentials-provider-factory';

const { OKTA_ISSUER, OKTA_CLIENT_ID, REDIS_CA_CERT } = process.env;
if (!OKTA_ISSUER || !OKTA_CLIENT_ID) {
  console.error('Set OKTA_ISSUER and OKTA_CLIENT_ID');
  process.exit(1);
}

const REDIRECT_URI = process.env.REDIRECT_URI ?? 'http://localhost:3000/redirect';
const PORT = Number(new URL(REDIRECT_URI).port || 80);

const {
  getPKCECodes,
  getAuthCodeUrl,
  createCredentialsProvider
} = OktaCredentialsProviderFactory.createForAuthorizationCodeWithPKCE({
  issuer: OKTA_ISSUER,
  clientId: OKTA_CLIENT_ID,
  redirectUri: REDIRECT_URI,
  tokenManagerConfig: DEFAULT_TOKEN_MANAGER_CONFIG
});

// The PKCE verifier of each sign-in, by session. A real application keeps it in its session
// store, so that the redirect can arrive at another instance.
const sessions = new Map<string, { verifier: string }>();

function sessionIdOf(req: IncomingMessage): string | undefined {
  return /(?:^|;\s*)sid=([^;]+)/.exec(req.headers.cookie ?? '')?.[1];
}

async function login(res: ServerResponse) {
  const pkceCodes = await getPKCECodes();
  const sessionId = randomUUID();
  sessions.set(sessionId, { verifier: pkceCodes.verifier });

  const authUrl = await getAuthCodeUrl({
    challenge: pkceCodes.challenge,
    challengeMethod: pkceCodes.challengeMethod
  });

  res.writeHead(302, {
    'Set-Cookie': `sid=${sessionId}; HttpOnly; SameSite=Lax; Path=/`,
    Location: authUrl
  });
  res.end();
}

async function redirect(req: IncomingMessage, res: ServerResponse, query: URLSearchParams) {
  // The authorization code is in the `code` query parameter
  const code = query.get('code');
  if (!code) {
    const error = query.get('error_description') ?? query.get('error') ?? 'no authorization code in the request';
    res.writeHead(400).end(`Sign-in failed: ${error}`);
    return;
  }

  const sessionId = sessionIdOf(req);
  const session = sessionId === undefined ? undefined : sessions.get(sessionId);
  if (!session) {
    res.writeHead(400).end('PKCE codes not found in the session. Start again at /login');
    return;
  }
  sessions.delete(sessionId!);

  const credentialsProvider = createCredentialsProvider({ code, verifier: session.verifier });

  const client = createClient({
    socket: {
      host: process.env.REDIS_HOST ?? 'localhost',
      port: Number(process.env.REDIS_PORT ?? 6379),
      tls: true,
      ...(REDIS_CA_CERT ?
        // the certificate of a local test cluster does not carry the name "localhost"
        { ca: readFileSync(REDIS_CA_CERT), checkServerIdentity: () => undefined } :
        {})
    },
    credentialsProvider
  });
  client.on('error', err => console.error('Redis client error:', err));

  try {
    await client.connect();
    const whoAmI = await client.sendCommand(['ACL', 'WHOAMI']);
    const pong = await client.ping();
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end(`Connected to Redis as ${whoAmI}\nPING -> ${pong}\n`);
  } finally {
    client.destroy();
  }
}

createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', REDIRECT_URI);
  try {
    if (url.pathname === '/login') return await login(res);
    if (url.pathname === new URL(REDIRECT_URI).pathname) return await redirect(req, res, url.searchParams);
    res.writeHead(404).end('Open /login');
  } catch (err) {
    console.error(err);
    if (!res.headersSent) res.writeHead(500);
    res.end(`Error: ${err instanceof Error ? err.message : String(err)}`);
  }
}).listen(PORT, () => {
  console.log(`Open http://localhost:${PORT}/login to sign in with Okta`);
});
