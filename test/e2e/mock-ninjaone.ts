/**
 * A stand-in for NinjaOne: signs technicians in with the authorization code
 * grant, issues and renews their tokens, answers a few endpoints with what
 * each technician may see, and records every request.
 */
import { createHash, randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface SeenRequest {
  method: string;
  path: string;
  query: string;
  authorization: string;
  body: string;
}

export interface MockNinjaOne {
  url: string;
  /** API requests, in order. */
  seen: SeenRequest[];
  /** Bodies posted to the token endpoint, in order. */
  tokenRequests: string[];
  /** Query strings of the visits to the sign-in page, in order. */
  authorizeRequests: string[];
  /** Who is at the keyboard: the technician the next visit to the sign-in page signs in as. Unset, the visit is refused. */
  technician: string | undefined;
  /** Lifetime, in seconds, of the access tokens issued from now on. */
  expiresIn: number;
  /** While true the token endpoint answers 503, as NinjaOne having a bad minute would. */
  outage: boolean;
  /** While true the token endpoint refuses the server's own credentials, as it would after the client secret was replaced in NinjaOne. */
  secretReplaced: boolean;
  /** Removes a technician: their tokens stop working and cannot be renewed. */
  remove(technician: string): void;
  close(): Promise<void>;
}

export const MOCK_CLIENT_ID = 'e2e-client-id';
/** A second API application in the same NinjaOne account, for when the server is pointed at a new one. */
export const REPLACEMENT_CLIENT_ID = 'e2e-replacement-client-id';
export const MOCK_CLIENT_SECRET = 'e2e-client-secret';

const SCOPES = new Set(['monitoring', 'management', 'control', 'offline_access']);

/** What each technician's role lets them see. */
const ORGANIZATIONS: Record<string, { id: number; name: string }[]> = {
  alice: [{ id: 1, name: 'Acme Pty Ltd' }, { id: 2, name: 'Globex' }],
  bob: [{ id: 2, name: 'Globex' }],
  carol: [{ id: 1, name: 'Acme Pty Ltd' }],
};

interface PendingCode {
  technician: string;
  clientId: string;
  redirectUri: string;
  challenge: string;
  scope: string;
}

interface Session {
  technician: string;
  clientId: string;
  scope: string;
}

export async function startMockNinjaOne(options: { redirectUris: string[] }): Promise<MockNinjaOne> {
  const codes = new Map<string, PendingCode>();
  const refreshTokens = new Map<string, Session>();
  const accessTokens = new Map<string, { technician: string; expiresAt: number }>();
  const issued = new Map<string, number>();
  const removed = new Set<string>();

  const mock: MockNinjaOne = {
    url: '',
    seen: [],
    tokenRequests: [],
    authorizeRequests: [],
    technician: undefined,
    expiresIn: 3600,
    outage: false,
    secretReplaced: false,
    remove: (technician) => void removed.add(technician),
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };

  /** A new access token, and a new refresh token in place of any the session had: NinjaOne's stand-in rotates them. */
  function issue(session: Session): Record<string, unknown> {
    const count = (issued.get(session.technician) ?? 0) + 1;
    issued.set(session.technician, count);
    const accessToken = `access-${session.technician}-${count}`;
    accessTokens.set(accessToken, { technician: session.technician, expiresAt: Date.now() + mock.expiresIn * 1000 });
    const reply: Record<string, unknown> = { access_token: accessToken, token_type: 'Bearer', expires_in: mock.expiresIn, scope: session.scope };
    if (session.scope.split(' ').includes('offline_access')) {
      const refreshToken = `refresh-${session.technician}-${count}`;
      refreshTokens.set(refreshToken, session);
      reply.refresh_token = refreshToken;
    }
    return reply;
  }

  const server: Server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks).toString('utf8');
    const url = new URL(request.url ?? '/', 'http://mock');
    const json = (status: number, value: unknown) => {
      response.writeHead(status, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(value));
    };

    if (url.pathname === '/ws/oauth/authorize' && request.method === 'GET') {
      mock.authorizeRequests.push(url.search);
      const query = url.searchParams;
      const clientId = query.get('client_id') ?? '';
      const redirectUri = query.get('redirect_uri') ?? '';
      const scope = query.get('scope') ?? '';
      const known = [MOCK_CLIENT_ID, REPLACEMENT_CLIENT_ID].includes(clientId) && options.redirectUris.includes(redirectUri);
      // Like the real thing: a request it cannot read gets a bare 404, not an OAuth error.
      if (!known || query.get('response_type') !== 'code' || !scope || !scope.split(' ').every((entry) => SCOPES.has(entry)) || query.get('code_challenge_method') !== 'S256') {
        return json(404, { resultCode: 'FAILURE', errorMessage: 'HTTP 404 Not Found' });
      }
      const back = new URL(redirectUri);
      back.searchParams.set('state', query.get('state') ?? '');
      if (!mock.technician || removed.has(mock.technician)) {
        back.searchParams.set('error', 'access_denied');
      } else {
        const code = randomUUID();
        codes.set(code, { technician: mock.technician, clientId, redirectUri, challenge: query.get('code_challenge') ?? '', scope });
        back.searchParams.set('code', code);
      }
      response.writeHead(302, { Location: back.href });
      return response.end();
    }

    if (url.pathname === '/ws/oauth/token' && request.method === 'POST') {
      mock.tokenRequests.push(body);
      if (mock.outage) return json(503, { resultCode: 'FAILURE', errorMessage: 'Service Unavailable' });
      // Not known to be how NinjaOne words it: the least helpful shape it could take, with no OAuth error code.
      if (mock.secretReplaced) return json(401, { resultCode: 'FAILURE', errorMessage: 'Unauthorized' });
      const form = new URLSearchParams(body);
      const clientId = form.get('client_id') ?? '';
      if (![MOCK_CLIENT_ID, REPLACEMENT_CLIENT_ID].includes(clientId) || form.get('client_secret') !== MOCK_CLIENT_SECRET) return json(401, { error: 'invalid_client' });

      if (form.get('grant_type') === 'authorization_code') {
        const code = form.get('code') ?? '';
        const pending = codes.get(code);
        codes.delete(code); // works once
        const challenge = createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url');
        if (!pending || pending.clientId !== clientId || pending.redirectUri !== form.get('redirect_uri') || pending.challenge !== challenge) {
          return json(400, { error: 'invalid_grant', error_description: 'code not valid' });
        }
        return json(200, issue({ technician: pending.technician, clientId, scope: pending.scope }));
      }
      if (form.get('grant_type') === 'refresh_token') {
        const token = form.get('refresh_token') ?? '';
        const session = refreshTokens.get(token);
        if (!session || session.clientId !== clientId || removed.has(session.technician)) return json(400, { error: 'invalid_grant', error_description: 'token not valid' });
        refreshTokens.delete(token); // replaced by the one issued now
        return json(200, issue(session));
      }
      return json(400, { error: 'unsupported_grant_type' });
    }

    const authorization = request.headers.authorization ?? '';
    mock.seen.push({ method: request.method ?? '', path: url.pathname, query: url.search, authorization, body });
    const token = accessTokens.get(authorization.replace(/^Bearer /, ''));
    if (!token || token.expiresAt <= Date.now() || removed.has(token.technician)) return json(401, { error: 'unauthorized' });

    if (url.pathname === '/v2/organizations') return json(200, ORGANIZATIONS[token.technician] ?? []);
    if (url.pathname === '/v2/devices') {
      // Large on purpose, to exercise the response size limit.
      return json(200, Array.from({ length: 4000 }, (_, id) => ({ id, systemName: `HOST-${id}`, organizationId: 1, notes: 'x'.repeat(40) })));
    }
    if (url.pathname === '/v2/device/42') return json(200, { id: 42, systemName: 'HOST-42', organizationId: 1 });
    if (url.pathname === '/v2/device/404') return json(404, { resultCode: 'FAILURE', errorMessage: 'device not found' });
    return json(200, { echo: { method: request.method, path: url.pathname, query: url.search } });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  mock.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return mock;
}
