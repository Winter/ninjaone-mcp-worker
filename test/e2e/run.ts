/**
 * End-to-end check: runs the real Worker in `wrangler dev` against a stand-in
 * NinjaOne and drives it with the official MCP client, once with the access
 * key as a bearer token and once through the browser sign-in.
 *
 *   npm run test:e2e
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client, StreamableHTTPClientTransport, type OAuthClientProvider } from '@modelcontextprotocol/client';
import { MOCK_CLIENT_ID, MOCK_CLIENT_SECRET, startMockNinjaOne } from './mock-ninjaone.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const PORT = 8791;
const ORIGIN = `http://localhost:${PORT}`;
const KEY = 'e2e-0123456789abcdef0123456789abcdef-key';
const NEW_KEY = 'e2e-fedcba9876543210fedcba9876543210-new';
const REDIRECT = 'http://127.0.0.1:9/callback';
const WINDOWS = process.platform === 'win32';

let passed = 0;
const failures: string[] = [];
function check(name: string, condition: unknown, detail?: unknown): void {
  if (condition) {
    passed++;
    console.log(`  ok   ${name}`);
  } else {
    failures.push(name);
    console.log(`  FAIL ${name}${detail === undefined ? '' : `\n       ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`}`);
  }
}

async function startWorker(ninjaUrl: string, accessKey: string, state: string, extra: Record<string, string> = {}): Promise<ChildProcess> {
  const vars = {
    ...extra,
    NINJAONE_BASE_URL: ninjaUrl,
    NINJAONE_ALLOW_CUSTOM_HOST: 'true',
    NINJAONE_CLIENT_ID: MOCK_CLIENT_ID,
    NINJAONE_CLIENT_SECRET: MOCK_CLIENT_SECRET,
    MCP_ACCESS_KEY: accessKey,
    MAX_RESPONSE_CHARS: '20000',
  };
  // Wrangler's own script, run with this Node: `npx` is a .cmd file on Windows, which spawn cannot start.
  const args = [join(root, 'node_modules/wrangler/bin/wrangler.js'), 'dev', '--port', String(PORT), '--ip', '127.0.0.1', '--persist-to', state, '--show-interactive-dev-session=false'];
  for (const [name, value] of Object.entries(vars)) args.push('--var', `${name}:${value}`);
  const child = spawn(process.execPath, args, { cwd: root, env: { ...process.env, WRANGLER_SEND_METRICS: 'false', CI: '1' }, stdio: ['ignore', 'pipe', 'pipe'], detached: !WINDOWS });
  let output = '';
  child.stdout!.on('data', (chunk) => (output += chunk));
  child.stderr!.on('data', (chunk) => (output += chunk));
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`wrangler dev exited early:\n${output}`);
    try {
      const response = await fetch(`${ORIGIN}/`);
      if (response.status === 200 || response.status === 503) {
        if (response.status === 503) throw new Error(`worker reports misconfiguration: ${await response.text()}`);
        return child;
      }
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('worker reports')) throw error;
    }
    await new Promise((done) => setTimeout(done, 500));
  }
  await stopWorker(child).catch(() => undefined);
  throw new Error(`wrangler dev did not start in time:\n${output}`);
}

async function stopWorker(child: ChildProcess): Promise<void> {
  // wrangler starts workerd, so stop the whole process tree: a process group, or taskkill on Windows.
  const signal = (name: NodeJS.Signals) => {
    try {
      if (WINDOWS) spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
      else process.kill(-child.pid!, name);
    } catch {
      // already gone
    }
  };
  if (child.exitCode === null) {
    const exited = new Promise((done) => child.once('exit', done));
    signal('SIGTERM');
    await Promise.race([exited, new Promise((done) => setTimeout(done, 5000))]);
  }
  signal('SIGKILL');
  // Wait until the port is really free before anything else starts on it.
  for (let attempt = 0; attempt < 40; attempt++) {
    try {
      await fetch(`${ORIGIN}/`);
    } catch {
      return;
    }
    await new Promise((done) => setTimeout(done, 250));
  }
  throw new Error('the previous Worker is still answering');
}

/** Runs a NinjaOne tool the way an assistant does in the default (compact) mode. */
function run(client: Client, name: string, args: Record<string, unknown>) {
  return client.callTool({ name: 'ninjaone_call_tool', arguments: { name, arguments: args } });
}

function textOf(result: unknown): string {
  const content = (result as { content?: { type: string; text?: string }[] }).content ?? [];
  return content.map((part) => part.text ?? '').join('\n');
}

/** Just enough of a browser: keeps cookies, never follows redirects on its own. */
class Browser {
  private cookies = new Map<string, string>();
  async request(url: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    if (this.cookies.size) headers.set('Cookie', [...this.cookies].map(([name, value]) => `${name}=${value}`).join('; '));
    headers.set('Accept', 'text/html');
    const response = await fetch(url, { ...init, headers, redirect: 'manual' });
    for (const cookie of response.headers.getSetCookie()) {
      const [pair] = cookie.split(';');
      const index = pair!.indexOf('=');
      const name = pair!.slice(0, index);
      const value = pair!.slice(index + 1);
      if (/max-age=0/i.test(cookie) || value === '') this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
    return response;
  }
}

function hidden(html: string, name: string): string {
  const match = html.match(new RegExp(`name="${name}" value="([^"]*)"`));
  if (!match) throw new Error(`no hidden field "${name}" in page`);
  return match[1]!.replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)));
}

class MemoryOAuthProvider implements OAuthClientProvider {
  authorizationUrl?: URL;
  private info?: unknown;
  private stored?: unknown;
  private verifier = '';
  get redirectUrl(): string {
    return REDIRECT;
  }
  get clientMetadata() {
    return {
      client_name: 'E2E <b>Test</b> Client',
      redirect_uris: [REDIRECT],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    };
  }
  clientInformation() {
    return this.info as never;
  }
  saveClientInformation(info: unknown) {
    this.info = info;
  }
  tokens() {
    return this.stored as never;
  }
  saveTokens(tokens: unknown) {
    this.stored = tokens;
  }
  currentTokens(): { access_token: string; refresh_token?: string } | undefined {
    return this.stored as never;
  }
  redirectToAuthorization(url: URL) {
    this.authorizationUrl = url;
  }
  saveCodeVerifier(verifier: string) {
    this.verifier = verifier;
  }
  codeVerifier() {
    return this.verifier;
  }
}

async function main(): Promise<void> {
  const ninja = await startMockNinjaOne();
  const state = await mkdtemp(join(tmpdir(), 'ninjaone-mcp-worker-e2e-'));
  let worker = await startWorker(ninja.url, KEY, state);

  try {
    console.log('\nDiscovery and refusal without credentials');
    const landing = await fetch(`${ORIGIN}/`);
    const landingHtml = await landing.text();
    check('landing page names the MCP address', landingHtml.includes(`${ORIGIN}/mcp`));
    check('landing page forbids scripts and framing', (landing.headers.get('content-security-policy') ?? '').includes("default-src 'none'"));

    const initialize = { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} };
    const anonymous = await fetch(`${ORIGIN}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, body: JSON.stringify(initialize) });
    check('no token: 401', anonymous.status === 401, anonymous.status);
    check('no token: challenge points at resource metadata', (anonymous.headers.get('www-authenticate') ?? '').includes(`${ORIGIN}/.well-known/oauth-protected-resource/mcp`), anonymous.headers.get('www-authenticate'));

    const wrong = await fetch(`${ORIGIN}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${KEY.slice(0, -1)}x` }, body: JSON.stringify(initialize) });
    check('wrong access key: 401', wrong.status === 401, wrong.status);

    const resourceMeta = (await (await fetch(`${ORIGIN}/.well-known/oauth-protected-resource/mcp`)).json()) as Record<string, unknown>;
    check('resource metadata names this server', resourceMeta.resource === `${ORIGIN}/mcp`, resourceMeta);
    const serverMeta = (await (await fetch(`${ORIGIN}/.well-known/oauth-authorization-server`)).json()) as Record<string, unknown>;
    check('authorization metadata lists endpoints', serverMeta.authorization_endpoint === `${ORIGIN}/authorize` && serverMeta.token_endpoint === `${ORIGIN}/oauth/token` && serverMeta.registration_endpoint === `${ORIGIN}/oauth/register`, serverMeta);
    check('nothing has reached NinjaOne yet', ninja.seen.length === 0 && ninja.tokenRequests.length === 0);

    console.log('\nAccess key as bearer token');
    const keyClient = new Client({ name: 'e2e-key', version: '1.0.0' });
    await keyClient.connect(new StreamableHTTPClientTransport(new URL(`${ORIGIN}/mcp`), { authProvider: { token: async () => KEY } }));
    const keyTools = (await keyClient.listTools()).tools;
    check('lists three tools, not one per NinjaOne operation', keyTools.map((tool) => tool.name).join() === 'ninjaone_find_tools,ninjaone_describe_tool,ninjaone_call_tool', keyTools.map((tool) => tool.name));
    check('the whole tool list is under 2.5 KiB', JSON.stringify(keyTools).length < 2560, JSON.stringify(keyTools).length);
    check('with a read-only manifest the call tool is marked read-only', keyTools[2]?.annotations?.readOnlyHint === true, keyTools[2]?.annotations);
    const overview = textOf(await keyClient.callTool({ name: 'ninjaone_find_tools', arguments: {} }));
    check('overview reports what is available', overview.includes('78 of 315 NinjaOne tools are available') && overview.includes('devices: 22 tools (read)'), overview);
    const found = textOf(await keyClient.callTool({ name: 'ninjaone_find_tools', arguments: { query: 'organizations' } }));
    check('search finds enabled tools with their arguments', found.includes('get_organizations(pageSize, after, of) [read]'), found.slice(0, 300));
    const searchOff = textOf(await keyClient.callTool({ name: 'ninjaone_find_tools', arguments: { query: 'reboot' } }));
    check('search does not offer disabled tools, and says why', searchOff.includes('No available tool matches') && searchOff.includes('reboot_device [execute]: switched off'), searchOff);
    const described = await keyClient.callTool({ name: 'ninjaone_describe_tool', arguments: { name: 'get_device' } });
    check('describe returns the argument schema', !described.isError && JSON.parse(textOf(described)).arguments.required[0] === 'id', textOf(described).slice(0, 200));
    check('search and describe did not call NinjaOne', ninja.seen.length === 0 && ninja.tokenRequests.length === 0);

    const organizations = await run(keyClient, 'get_organizations', { pageSize: 5 });
    check('get_organizations returns NinjaOne data', textOf(organizations).includes('Acme Pty Ltd') && !organizations.isError, textOf(organizations).slice(0, 200));
    const lastSeen = ninja.seen.at(-1);
    check('NinjaOne saw GET /v2/organizations?pageSize=5 with the service token', lastSeen?.method === 'GET' && lastSeen.path === '/v2/organizations' && lastSeen.query === '?pageSize=5' && lastSeen.authorization === 'Bearer mock-ninjaone-token', lastSeen);
    check('read-only manifest asks NinjaOne for the monitoring scope only', new URLSearchParams(ninja.tokenRequests[0]).get('scope') === 'monitoring', ninja.tokenRequests[0]);

    await run(keyClient, 'get_device', { id: 42 });
    check('NinjaOne token is reused, not requested per call', ninja.tokenRequests.length === 1, ninja.tokenRequests.length);

    const before = ninja.seen.length;
    const denied = await run(keyClient, 'reboot_device', { id: 42, mode: 'NORMAL' });
    check('disabled tool is refused even when called by name', denied.isError === true && textOf(denied).includes('switched off'), textOf(denied));
    const traversal = await run(keyClient, 'get_device', { id: '../organizations' });
    check('path parameter cannot redirect the call', traversal.isError === true, textOf(traversal));
    const extra = await run(keyClient, 'get_device', { id: 42, admin: true });
    check('unknown argument is refused', extra.isError === true, textOf(extra));
    check('none of the refused calls reached NinjaOne', ninja.seen.length === before, ninja.seen.slice(before));

    const customFields = await run(keyClient, 'query_custom_fields', { showSecureValues: true });
    check('a category set to "none" is off', customFields.isError === true && ninja.seen.length === before, textOf(customFields));

    const missing = await run(keyClient, 'get_device', { id: 404 });
    check('NinjaOne errors come back as tool errors', missing.isError === true && textOf(missing).includes('404'), textOf(missing));
    const big = await run(keyClient, 'get_devices', {});
    check('oversized responses are cut to the limit with a notice', textOf(big).length < 25_000 && /truncat/i.test(textOf(big)), textOf(big).length);
    await keyClient.close();

    console.log('\nBrowser sign-in');
    const provider = new MemoryOAuthProvider();
    const firstTransport = new StreamableHTTPClientTransport(new URL(`${ORIGIN}/mcp`), { authProvider: provider });
    const oauthClient = new Client({ name: 'e2e-oauth', version: '1.0.0' });
    let needsSignIn = false;
    try {
      await oauthClient.connect(firstTransport);
    } catch {
      needsSignIn = true;
    }
    check('client is sent to the sign-in page', needsSignIn && provider.authorizationUrl?.origin === ORIGIN && provider.authorizationUrl.pathname === '/authorize', String(provider.authorizationUrl));
    const authorizeUrl = provider.authorizationUrl!.href;

    const browser = new Browser();
    const page = await browser.request(authorizeUrl);
    const html = await page.text();
    check('sign-in page renders', page.status === 200 && html.includes('Server access key'), page.status);
    check('client-supplied name is escaped', !html.includes('<b>Test</b>') && html.includes('&#60;b&#62;Test'), html.match(/<h1>.*<\/h1>/)?.[0]);
    check('page shows where access is sent and warns about local apps', html.includes('<strong>127.0.0.1</strong>') && html.includes('app on your computer'));
    check('only access the manifest enables is offered', html.includes('value="read"') && !html.includes('value="write"') && !html.includes('value="admin"'));
    check('page cannot be framed or cached', page.headers.get('x-frame-options') === 'DENY' && page.headers.get('cache-control') === 'no-store');

    const form = (fields: Record<string, string>) => ({ method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(fields).toString() });
    const badKey = await browser.request(`${ORIGIN}/authorize`, form({ handle: hidden(html, 'handle'), return: hidden(html, 'return'), decision: 'approve', scope: 'read', access_key: 'not-the-key' }));
    const badLocation = badKey.headers.get('location') ?? '';
    check('wrong key: sent back to the sign-in page, never to the client', badKey.status === 303 && badLocation.startsWith('/authorize?') && badLocation.includes('notice=bad_key'), badLocation);

    const stolen = await new Browser().request(`${ORIGIN}/authorize`, form({ handle: hidden(html, 'handle'), return: hidden(html, 'return'), decision: 'approve', scope: 'read', access_key: KEY }));
    check('form posted from another browser is rejected', stolen.status === 400 && !stolen.headers.get('location'), stolen.status);

    const retryPage = await browser.request(`${ORIGIN}${badLocation}`);
    const retryHtml = await retryPage.text();
    check('retry page explains the wrong key', retryHtml.includes('That access key is not correct'), retryPage.status);

    const greedy = await browser.request(`${ORIGIN}/authorize`, form({ handle: hidden(retryHtml, 'handle'), return: hidden(retryHtml, 'return'), decision: 'approve', scope: 'admin', access_key: KEY }));
    check('asking for access the manifest does not enable grants nothing', greedy.status === 303 && (greedy.headers.get('location') ?? '').includes('notice=no_access'), greedy.headers.get('location'));

    const approved = await browser.request(`${ORIGIN}/authorize`, form({ handle: hidden(retryHtml, 'handle'), return: hidden(retryHtml, 'return'), decision: 'approve', scope: 'read', access_key: KEY }));
    const callback = new URL(approved.headers.get('location') ?? 'http://invalid');
    check('right key: redirected to the client with a code', approved.status === 302 && callback.href.startsWith(REDIRECT) && callback.searchParams.has('code'), approved.headers.get('location'));

    const replay = await browser.request(`${ORIGIN}/authorize`, form({ handle: hidden(retryHtml, 'handle'), return: hidden(retryHtml, 'return'), decision: 'approve', scope: 'read', access_key: KEY }));
    check('the same form cannot be submitted twice', replay.status === 400, replay.status);

    await firstTransport.finishAuth(callback.searchParams);
    const signedIn = new Client({ name: 'e2e-oauth', version: '1.0.0' });
    await signedIn.connect(new StreamableHTTPClientTransport(new URL(`${ORIGIN}/mcp`), { authProvider: provider }));
    const oauthTools = (await signedIn.listTools()).tools;
    check('signed-in client lists the tools', oauthTools.length === 3, oauthTools.length);
    const viaOauth = await run(signedIn, 'get_organizations', {});
    check('signed-in client can call a tool', textOf(viaOauth).includes('Globex'), textOf(viaOauth).slice(0, 200));
    const who = await signedIn.callTool({ name: 'ninjaone_find_tools', arguments: {} });
    check('connection is labelled with the client name and its grant', textOf(who).includes('signed-in client "E2E ') && textOf(who).includes('access granted: read.'), textOf(who).slice(0, 200));
    await signedIn.close();

    const second = new MemoryOAuthProvider();
    const secondTransport = new StreamableHTTPClientTransport(new URL(`${ORIGIN}/mcp`), { authProvider: second });
    await new Client({ name: 'e2e-cancel', version: '1.0.0' }).connect(secondTransport).catch(() => undefined);
    const cancelBrowser = new Browser();
    const cancelHtml = await (await cancelBrowser.request(second.authorizationUrl!.href)).text();
    const cancelled = await cancelBrowser.request(`${ORIGIN}/authorize`, form({ handle: hidden(cancelHtml, 'handle'), return: hidden(cancelHtml, 'return'), decision: 'deny' }));
    check('Cancel returns access_denied to the client', cancelled.status === 302 && (cancelled.headers.get('location') ?? '').includes('error=access_denied'), cancelled.headers.get('location'));

    const forged = await browser.request(`${ORIGIN}/authorize?response_type=code&client_id=nope&redirect_uri=${encodeURIComponent('https://evil.example/cb')}&state=x`);
    check('unknown client is shown an error, not redirected', forged.status === 400 && !forged.headers.get('location'), forged.status);

    const clientId = (provider.clientInformation() as { client_id: string }).client_id;
    const refused = await browser.request(`${ORIGIN}/authorize?response_type=token&client_id=${clientId}&redirect_uri=${encodeURIComponent(REDIRECT)}&state=x`);
    check('a refused request from a registered client is shown here, not forwarded to its address', refused.status === 400 && !refused.headers.get('location'), `${refused.status} ${refused.headers.get('location')}`);

    console.log('\nChanging MCP_ACCESS_KEY signs clients out');
    const oldTokens = provider.currentTokens()!;
    await stopWorker(worker);
    worker = await startWorker(ninja.url, NEW_KEY, state, { TOOL_MODE: 'full' });
    const call = (token: string) =>
      fetch(`${ORIGIN}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${token}` }, body: JSON.stringify(initialize) });
    check('token from before the change is refused', (await call(oldTokens.access_token)).status === 401);
    check('old access key is refused', (await call(KEY)).status === 401);
    const refresh = await fetch(`${ORIGIN}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: oldTokens.refresh_token ?? '', client_id: (provider.clientInformation() as { client_id: string }).client_id }).toString(),
    });
    check('refresh token from before the change is refused', oldTokens.refresh_token !== undefined && refresh.status === 400, `${refresh.status} ${await refresh.text()}`);
    const newKeyResponse = await call(NEW_KEY);
    check('new access key works', newKeyResponse.status === 200, newKeyResponse.status);

    console.log('\nTOOL_MODE=full lists every enabled tool');
    const fullClient = new Client({ name: 'e2e-full', version: '1.0.0' });
    await fullClient.connect(new StreamableHTTPClientTransport(new URL(`${ORIGIN}/mcp`), { authProvider: { token: async () => NEW_KEY } }));
    const fullTools = (await fullClient.listTools()).tools;
    const names = new Set(fullTools.map((tool) => tool.name));
    check('lists the 78 enabled tools plus ninjaone_permissions', fullTools.length === 79, fullTools.length);
    check('read tools are listed, write tools and individually disabled tools are not', names.has('get_organizations') && !names.has('create_ticket') && !names.has('get_device_geolocation_history'));
    const direct = await fullClient.callTool({ name: 'get_device', arguments: { id: 42 } });
    check('a listed tool can be called directly', textOf(direct).includes('HOST-42'), textOf(direct).slice(0, 200));
    const directOff = await fullClient.callTool({ name: 'reboot_device', arguments: { id: 42, mode: 'NORMAL' } });
    check('an unlisted tool is still refused', directOff.isError === true, textOf(directOff));
    await fullClient.close();
  } finally {
    await stopWorker(worker);
    await ninja.close();
    await rm(state, { recursive: true, force: true });
  }

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) {
    for (const name of failures) console.log(`  - ${name}`);
    process.exitCode = 1;
  }
}

await main();
