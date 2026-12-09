/** A stand-in for NinjaOne: issues a token, answers a few endpoints, and records every request it sees. */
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
  seen: SeenRequest[];
  tokenRequests: string[];
  close(): Promise<void>;
}

export const MOCK_CLIENT_ID = 'e2e-client-id';
export const MOCK_CLIENT_SECRET = 'e2e-client-secret';
const TOKEN = 'mock-ninjaone-token';

export async function startMockNinjaOne(): Promise<MockNinjaOne> {
  const seen: SeenRequest[] = [];
  const tokenRequests: string[] = [];

  const server: Server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks).toString('utf8');
    const url = new URL(request.url ?? '/', 'http://mock');
    const json = (status: number, value: unknown) => {
      response.writeHead(status, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(value));
    };

    if (url.pathname === '/ws/oauth/token' && request.method === 'POST') {
      tokenRequests.push(body);
      const form = new URLSearchParams(body);
      if (form.get('client_id') !== MOCK_CLIENT_ID || form.get('client_secret') !== MOCK_CLIENT_SECRET || form.get('grant_type') !== 'client_credentials') {
        return json(400, { error: 'invalid_client' });
      }
      return json(200, { access_token: TOKEN, token_type: 'Bearer', expires_in: 3600, scope: form.get('scope') });
    }

    seen.push({ method: request.method ?? '', path: url.pathname, query: url.search, authorization: request.headers.authorization ?? '', body });
    if (request.headers.authorization !== `Bearer ${TOKEN}`) return json(401, { error: 'unauthorized' });

    if (url.pathname === '/v2/organizations') return json(200, [{ id: 1, name: 'Acme Pty Ltd' }, { id: 2, name: 'Globex' }]);
    if (url.pathname === '/v2/devices') {
      // Large on purpose, to exercise the response size limit.
      return json(200, Array.from({ length: 4000 }, (_, id) => ({ id, systemName: `HOST-${id}`, organizationId: 1, notes: 'x'.repeat(40) })));
    }
    if (url.pathname === '/v2/device/42') return json(200, { id: 42, systemName: 'HOST-42', organizationId: 1 });
    if (url.pathname === '/v2/device/404') return json(404, { resultCode: 'FAILURE', errorMessage: 'device not found' });
    return json(200, { echo: { method: request.method, path: url.pathname, query: url.search } });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    seen,
    tokenRequests,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}
