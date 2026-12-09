/**
 * End-to-end check: runs the real Worker in `wrangler dev` against a stand-in
 * NinjaOne and drives it with the official MCP client, signing in the way a
 * technician does: the consent page, NinjaOne's own sign-in, and back.
 *
 *   npm run test:e2e
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client, StreamableHTTPClientTransport, type OAuthClientProvider } from '@modelcontextprotocol/client';
import { MOCK_CLIENT_ID, MOCK_CLIENT_SECRET, REPLACEMENT_CLIENT_ID, startMockNinjaOne, type MockNinjaOne } from './mock-ninjaone.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const PORT = 8791;
const ORIGIN = `http://localhost:${PORT}`;
const CALLBACK = `${ORIGIN}/callback`;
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

async function startWorker(ninjaUrl: string, state: string, extra: Record<string, string> = {}): Promise<ChildProcess> {
  const vars = {
    NINJAONE_BASE_URL: ninjaUrl,
    NINJAONE_ALLOW_CUSTOM_HOST: 'true',
    NINJAONE_CLIENT_ID: MOCK_CLIENT_ID,
    NINJAONE_CLIENT_SECRET: MOCK_CLIENT_SECRET,
    MAX_RESPONSE_CHARS: '20000',
    ...extra,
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

let visitors = 0;

/**
 * Just enough of a browser: keeps each site's cookies to itself, never follows
 * redirects on its own. Each one is a different visitor, with its own address,
 * which is what the Worker's rate limiter counts by. (Cloudflare sets that
 * header itself in production; only a local Worker takes it from the caller.)
 */
class Browser {
  private cookies = new Map<string, Map<string, string>>();
  private address = `10.0.0.${++visitors}`;
  async request(url: string, init: RequestInit = {}): Promise<Response> {
    const host = new URL(url).host;
    const jar = this.cookies.get(host) ?? new Map<string, string>();
    this.cookies.set(host, jar);
    const headers = new Headers(init.headers);
    if (jar.size) headers.set('Cookie', [...jar].map(([name, value]) => `${name}=${value}`).join('; '));
    headers.set('Accept', 'text/html');
    headers.set('CF-Connecting-IP', this.address);
    const response = await fetch(url, { ...init, headers, redirect: 'manual' });
    for (const cookie of response.headers.getSetCookie()) {
      const [pair] = cookie.split(';');
      const index = pair!.indexOf('=');
      const name = pair!.slice(0, index);
      const value = pair!.slice(index + 1);
      if (/max-age=0/i.test(cookie) || value === '') jar.delete(name);
      else jar.set(name, value);
    }
    return response;
  }
}

function hidden(html: string, name: string): string {
  const match = html.match(new RegExp(`name="${name}" value="([^"]*)"`));
  if (!match) throw new Error(`no hidden field "${name}" in page`);
  return match[1]!.replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)));
}

const form = (fields: Record<string, string>) => ({ method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(fields).toString() });

interface StoredTokens {
  access_token: string;
  refresh_token?: string;
  expires_in?: number;
}

class MemoryOAuthProvider implements OAuthClientProvider {
  authorizationUrl?: URL;
  private info?: unknown;
  private stored?: unknown;
  private verifier = '';
  private discovery?: unknown;
  private name: string;
  constructor(name: string) {
    this.name = name;
  }
  get redirectUrl(): string {
    return REDIRECT;
  }
  get clientMetadata() {
    return {
      client_name: this.name,
      redirect_uris: [REDIRECT],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    };
  }
  clientInformation() {
    return this.info as never;
  }
  get clientId(): string {
    return (this.info as { client_id: string }).client_id;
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
  currentTokens(): StoredTokens {
    return this.stored as StoredTokens;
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
  // Kept so the client checks that the code came back from the server it started with.
  saveDiscoveryState(state: unknown) {
    this.discovery = state;
  }
  discoveryState() {
    return this.discovery as never;
  }
}

/** An MCP client's first contact: it is refused, and told where to send the technician's browser. */
async function startConnecting(name: string): Promise<{ provider: MemoryOAuthProvider; transport: StreamableHTTPClientTransport; refused: boolean }> {
  const provider = new MemoryOAuthProvider(name);
  const transport = new StreamableHTTPClientTransport(new URL(`${ORIGIN}/mcp`), { authProvider: provider });
  let refused = false;
  try {
    await new Client({ name: 'e2e', version: '1.0.0' }).connect(transport);
  } catch {
    refused = true;
  }
  return { provider, transport, refused };
}

/** Opens the consent page and approves it, which sends the browser on to NinjaOne. Returns where it was sent. */
async function approve(browser: Browser, provider: MemoryOAuthProvider): Promise<string> {
  const html = await (await browser.request(provider.authorizationUrl!.href)).text();
  const approved = await browser.request(`${ORIGIN}/authorize`, form({ handle: hidden(html, 'handle'), return: hidden(html, 'return'), decision: 'approve', scope: 'read' }));
  return approved.headers.get('location') ?? '';
}

/** Everything a technician and their MCP client do to connect: the consent page, NinjaOne's sign-in, and back. */
async function signIn(ninja: MockNinjaOne, technician: string, clientName: string): Promise<MemoryOAuthProvider> {
  const { provider, transport } = await startConnecting(clientName);
  const browser = new Browser();
  const toNinjaOne = await approve(browser, provider);
  ninja.technician = technician;
  const backToServer = (await browser.request(toNinjaOne)).headers.get('location') ?? '';
  const finished = await browser.request(backToServer);
  const toClient = new URL(finished.headers.get('location') ?? 'http://invalid');
  if (!toClient.searchParams.has('code')) throw new Error(`signing in as ${technician} did not finish: HTTP ${finished.status} ${await finished.text()}`);
  await transport.finishAuth(toClient.searchParams);
  return provider;
}

async function connect(provider: MemoryOAuthProvider): Promise<Client> {
  const client = new Client({ name: 'e2e', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${ORIGIN}/mcp`), { authProvider: provider }));
  return client;
}

/** One MCP request with a given token, without the client library in between. */
function mcp(token: string, method = 'tools/list', params: unknown = {}): Promise<Response> {
  return fetch(`${ORIGIN}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
}

/** What an MCP client does when its token is about to expire. Keeps the new tokens, as a client would. */
async function refresh(provider: MemoryOAuthProvider): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(`${ORIGIN}/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: provider.currentTokens().refresh_token ?? '', client_id: provider.clientId }).toString(),
  });
  const body = (await response.json()) as Record<string, unknown>;
  if (response.ok) provider.saveTokens(body);
  return { status: response.status, body };
}

const formOf = (body: string | undefined) => Object.fromEntries(new URLSearchParams(body ?? ''));

async function main(): Promise<void> {
  const ninja = await startMockNinjaOne({ redirectUris: [CALLBACK] });
  const state = await mkdtemp(join(tmpdir(), 'ninjaone-mcp-worker-e2e-'));
  let worker = await startWorker(ninja.url, state);

  try {
    console.log('\nDiscovery and refusal without credentials');
    const landing = await fetch(`${ORIGIN}/`);
    const landingHtml = await landing.text();
    check('landing page names the MCP address', landingHtml.includes(`${ORIGIN}/mcp`));
    check('landing page gives the redirect URI the NinjaOne application needs', landingHtml.includes(`<code>${CALLBACK}</code>`));
    check('landing page forbids scripts and framing', (landing.headers.get('content-security-policy') ?? '').includes("default-src 'none'"));

    const anonymous = await fetch(`${ORIGIN}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }) });
    check('no token: 401', anonymous.status === 401, anonymous.status);
    check('no token: challenge points at resource metadata', (anonymous.headers.get('www-authenticate') ?? '').includes(`${ORIGIN}/.well-known/oauth-protected-resource/mcp`), anonymous.headers.get('www-authenticate'));
    const madeUp = await mcp('e2e-0123456789abcdef0123456789abcdef-key');
    check('a token this server did not issue: 401', madeUp.status === 401, madeUp.status);

    const resourceMeta = (await (await fetch(`${ORIGIN}/.well-known/oauth-protected-resource/mcp`)).json()) as Record<string, unknown>;
    check('resource metadata names this server', resourceMeta.resource === `${ORIGIN}/mcp`, resourceMeta);
    const serverMeta = (await (await fetch(`${ORIGIN}/.well-known/oauth-authorization-server`)).json()) as Record<string, unknown>;
    check('authorization metadata lists endpoints', serverMeta.authorization_endpoint === `${ORIGIN}/authorize` && serverMeta.token_endpoint === `${ORIGIN}/oauth/token` && serverMeta.registration_endpoint === `${ORIGIN}/oauth/register`, serverMeta);
    const nowhere = await new Browser().request(`${CALLBACK}?code=anything`);
    check('the callback does nothing for a visit that is not the end of a sign-in', nowhere.status === 400 && !nowhere.headers.get('location'), nowhere.status);
    check('nothing has reached NinjaOne yet', ninja.seen.length === 0 && ninja.tokenRequests.length === 0 && ninja.authorizeRequests.length === 0);

    console.log('\nSigning in with a NinjaOne account');
    const first = await startConnecting('E2E <b>Test</b> Client');
    const alice = first.provider;
    check('client is sent to the sign-in page', first.refused && alice.authorizationUrl?.origin === ORIGIN && alice.authorizationUrl.pathname === '/authorize', String(alice.authorizationUrl));

    const browser = new Browser();
    const page = await browser.request(alice.authorizationUrl!.href);
    const html = await page.text();
    check('sign-in page renders and asks for no key or password', page.status === 200 && html.includes('Continue to NinjaOne') && !/type="?password|access key/i.test(html), page.status);
    check('client-supplied name is escaped', !html.includes('<b>Test</b>') && html.includes('&#60;b&#62;Test'), html.match(/<h1>.*<\/h1>/)?.[0]);
    check('page shows where access is sent and warns about local apps', html.includes('<strong>127.0.0.1</strong>') && html.includes('app on your computer'));
    check('only access the manifest enables is offered', html.includes('value="read"') && !html.includes('value="write"') && !html.includes('value="admin"'));
    check('page cannot be framed or cached', page.headers.get('x-frame-options') === 'DENY' && page.headers.get('cache-control') === 'no-store');

    const stolen = await new Browser().request(`${ORIGIN}/authorize`, form({ handle: hidden(html, 'handle'), return: hidden(html, 'return'), decision: 'approve', scope: 'read' }));
    check('form posted from another browser is rejected', stolen.status === 400 && !stolen.headers.get('location'), stolen.status);

    const greedy = await browser.request(`${ORIGIN}/authorize`, form({ handle: hidden(html, 'handle'), return: hidden(html, 'return'), decision: 'approve', scope: 'admin' }));
    const greedyLocation = greedy.headers.get('location') ?? '';
    check('asking for access the manifest does not enable grants nothing', greedy.status === 303 && greedyLocation.startsWith('/authorize?') && greedyLocation.includes('notice=no_access'), greedyLocation);
    const retryHtml = await (await browser.request(`${ORIGIN}${greedyLocation}`)).text();
    check('retry page says what to fix', retryHtml.includes('Choose at least one kind of access'));
    check('nothing goes to NinjaOne before the technician approves', ninja.authorizeRequests.length === 0, ninja.authorizeRequests);

    const approved = await browser.request(`${ORIGIN}/authorize`, form({ handle: hidden(retryHtml, 'handle'), return: hidden(retryHtml, 'return'), decision: 'approve', scope: 'read' }));
    const toNinjaOne = approved.headers.get('location') ?? '';
    const asked = formOf(toNinjaOne.split('?')[1]);
    check('approving sends the browser to NinjaOne to sign in', approved.status === 302 && toNinjaOne.startsWith(`${ninja.url}/ws/oauth/authorize?`), toNinjaOne);
    check('NinjaOne is asked to send the technician back to this server', asked.response_type === 'code' && asked.client_id === MOCK_CLIENT_ID && asked.redirect_uri === CALLBACK, asked);
    check('a read-only sign-in asks NinjaOne for monitoring only, and to stay signed in', asked.scope === 'monitoring offline_access' && toNinjaOne.includes('scope=monitoring%20offline_access'), toNinjaOne);
    check('the request carries a state and a PKCE challenge, and no secret', Boolean(asked.state) && asked.code_challenge_method === 'S256' && Boolean(asked.code_challenge) && !toNinjaOne.includes(MOCK_CLIENT_SECRET), asked);

    const replay = await browser.request(`${ORIGIN}/authorize`, form({ handle: hidden(retryHtml, 'handle'), return: hidden(retryHtml, 'return'), decision: 'approve', scope: 'read' }));
    check('the same form cannot be submitted twice', replay.status === 400, replay.status);

    ninja.technician = 'alice';
    const atNinjaOne = await browser.request(toNinjaOne);
    const backToServer = atNinjaOne.headers.get('location') ?? '';
    check('NinjaOne sends the browser back with a code', atNinjaOne.status === 302 && backToServer.startsWith(`${CALLBACK}?`) && backToServer.includes('code='), `${atNinjaOne.status} ${backToServer}`);

    const hijacked = await new Browser().request(backToServer);
    check('the code is no use in another browser', hijacked.status === 400 && !hijacked.headers.get('location') && ninja.tokenRequests.length === 0, hijacked.status);

    const finished = await browser.request(backToServer);
    const toClient = new URL(finished.headers.get('location') ?? 'http://invalid');
    check('back in the right browser: redirected to the client with a code', finished.status === 302 && toClient.href.startsWith(REDIRECT) && toClient.searchParams.has('code'), `${finished.status} ${finished.headers.get('location')}`);
    const exchange = formOf(ninja.tokenRequests[0]);
    check(
      'the server swaps the NinjaOne code for tokens itself, with its secret and the PKCE verifier',
      ninja.tokenRequests.length === 1 && exchange.grant_type === 'authorization_code' && exchange.redirect_uri === CALLBACK && exchange.client_secret === MOCK_CLIENT_SECRET && Boolean(exchange.code_verifier),
      { ...exchange, client_secret: '(hidden)' },
    );
    check('no NinjaOne token or code reaches the client', !/access-alice|refresh-alice/.test(toClient.href) && toClient.searchParams.get('code') !== new URL(backToServer).searchParams.get('code'));

    const again = await browser.request(backToServer);
    check('the callback cannot be replayed', again.status === 400 && ninja.tokenRequests.length === 1, again.status);

    await first.transport.finishAuth(toClient.searchParams);
    const lifetime = alice.currentTokens().expires_in ?? 0;
    check("this server's token ends just before the NinjaOne token it stands for", lifetime > 3400 && lifetime <= 3540, lifetime);
    check("the client's tokens are this server's own, not NinjaOne's", !/alice/.test(JSON.stringify(alice.currentTokens())));

    const signedIn = await connect(alice);
    const tools = (await signedIn.listTools()).tools;
    check('lists three tools, not one per NinjaOne operation', tools.map((tool) => tool.name).join() === 'ninjaone_find_tools,ninjaone_describe_tool,ninjaone_call_tool', tools.map((tool) => tool.name));
    check('the whole tool list is under 2.5 KiB', JSON.stringify(tools).length < 2560, JSON.stringify(tools).length);
    check('with a read-only manifest the call tool is marked read-only', tools[2]?.annotations?.readOnlyHint === true, tools[2]?.annotations);
    const overview = textOf(await signedIn.callTool({ name: 'ninjaone_find_tools', arguments: {} }));
    check('overview reports what is available', overview.includes('78 of 315 NinjaOne tools are available') && overview.includes('devices: 22 tools (read)'), overview);
    check('connection is labelled with the client name and its grant', overview.includes('signed-in client "E2E ') && overview.includes('access granted: read.'), overview.slice(0, 200));
    const found = textOf(await signedIn.callTool({ name: 'ninjaone_find_tools', arguments: { query: 'organizations' } }));
    check('search finds enabled tools with their arguments', found.includes('get_organizations(pageSize, after, of) [read]'), found.slice(0, 300));
    const searchOff = textOf(await signedIn.callTool({ name: 'ninjaone_find_tools', arguments: { query: 'reboot' } }));
    check('search does not offer disabled tools, and says why', searchOff.includes('No available tool matches') && searchOff.includes('reboot_device [execute]: switched off'), searchOff);
    const described = await signedIn.callTool({ name: 'ninjaone_describe_tool', arguments: { name: 'get_device' } });
    check('describe returns the argument schema', !described.isError && JSON.parse(textOf(described)).arguments.required[0] === 'id', textOf(described).slice(0, 200));
    check('search and describe did not call NinjaOne', ninja.seen.length === 0 && ninja.tokenRequests.length === 1);

    const organizations = await run(signedIn, 'get_organizations', { pageSize: 5 });
    check('get_organizations returns NinjaOne data', textOf(organizations).includes('Acme Pty Ltd') && !organizations.isError, textOf(organizations).slice(0, 200));
    const lastSeen = ninja.seen.at(-1);
    check("NinjaOne saw GET /v2/organizations?pageSize=5 with the technician's own token", lastSeen?.method === 'GET' && lastSeen.path === '/v2/organizations' && lastSeen.query === '?pageSize=5' && lastSeen.authorization === 'Bearer access-alice-1', lastSeen);
    await run(signedIn, 'get_device', { id: 42 });
    check('the sign-in is reused: NinjaOne is not asked for a token per call', ninja.tokenRequests.length === 1, ninja.tokenRequests.length);

    const before = ninja.seen.length;
    const denied = await run(signedIn, 'reboot_device', { id: 42, mode: 'NORMAL' });
    check('disabled tool is refused even when called by name', denied.isError === true && textOf(denied).includes('switched off'), textOf(denied));
    const traversal = await run(signedIn, 'get_device', { id: '../organizations' });
    check('path parameter cannot redirect the call', traversal.isError === true, textOf(traversal));
    const extra = await run(signedIn, 'get_device', { id: 42, admin: true });
    check('unknown argument is refused', extra.isError === true, textOf(extra));
    check('none of the refused calls reached NinjaOne', ninja.seen.length === before, ninja.seen.slice(before));

    const customFields = await run(signedIn, 'query_custom_fields', { showSecureValues: true });
    check('a category set to "none" is off', customFields.isError === true && ninja.seen.length === before, textOf(customFields));

    const missing = await run(signedIn, 'get_device', { id: 404 });
    check('NinjaOne errors come back as tool errors', missing.isError === true && textOf(missing).includes('404'), textOf(missing));
    const big = await run(signedIn, 'get_devices', {});
    check('oversized responses are cut to the limit with a notice', textOf(big).length < 25_000 && /truncat/i.test(textOf(big)), textOf(big).length);

    console.log('\nEach technician works within their own NinjaOne role');
    const bob = await signIn(ninja, 'bob', 'E2E second client');
    const asBob = await connect(bob);
    const bobSees = textOf(await run(asBob, 'get_organizations', {}));
    check('a second technician sees only what their NinjaOne role allows', bobSees.includes('Globex') && !bobSees.includes('Acme'), bobSees);
    check("NinjaOne saw that technician's own token", ninja.seen.at(-1)?.authorization === 'Bearer access-bob-1', ninja.seen.at(-1));
    const aliceSees = textOf(await run(signedIn, 'get_organizations', {}));
    check('the first technician is unaffected', aliceSees.includes('Acme Pty Ltd') && ninja.seen.at(-1)?.authorization === 'Bearer access-alice-1', ninja.seen.at(-1));
    await asBob.close();

    console.log('\nSign-ins that do not finish');
    const cancelling = await startConnecting('e2e-cancel');
    const cancelBrowser = new Browser();
    const cancelHtml = await (await cancelBrowser.request(cancelling.provider.authorizationUrl!.href)).text();
    const visits = ninja.authorizeRequests.length;
    const cancelled = await cancelBrowser.request(`${ORIGIN}/authorize`, form({ handle: hidden(cancelHtml, 'handle'), return: hidden(cancelHtml, 'return'), decision: 'deny' }));
    check('Cancel returns access_denied to the client without involving NinjaOne', cancelled.status === 302 && (cancelled.headers.get('location') ?? '').startsWith(REDIRECT) && (cancelled.headers.get('location') ?? '').includes('error=access_denied') && ninja.authorizeRequests.length === visits, cancelled.headers.get('location'));

    const refusing = await startConnecting('e2e-refused');
    const refusedBrowser = new Browser();
    const refusedAt = await approve(refusedBrowser, refusing.provider);
    ninja.technician = undefined; // nobody signs in, or they decline NinjaOne's own consent page
    const declined = (await refusedBrowser.request(refusedAt)).headers.get('location') ?? '';
    const tokenRequests = ninja.tokenRequests.length;
    const passedOn = await refusedBrowser.request(declined);
    check('a refusal at NinjaOne returns access_denied to the client', declined.includes('error=access_denied') && passedOn.status === 302 && (passedOn.headers.get('location') ?? '').startsWith(REDIRECT) && (passedOn.headers.get('location') ?? '').includes('error=access_denied') && ninja.tokenRequests.length === tokenRequests, passedOn.headers.get('location'));

    const failing = await startConnecting('e2e-bad-code');
    const failingBrowser = new Browser();
    const failingAt = await approve(failingBrowser, failing.provider);
    ninja.technician = 'alice';
    const realCallback = new URL((await failingBrowser.request(failingAt)).headers.get('location') ?? 'http://invalid');
    realCallback.searchParams.set('code', 'not-a-code-ninjaone-issued');
    const unfinished = await failingBrowser.request(realCallback.href);
    const unfinishedHtml = await unfinished.text();
    check('a code NinjaOne will not accept ends on a page that says what to check, not at the client', unfinished.status === 502 && !unfinished.headers.get('location') && unfinishedHtml.includes('did not finish') && unfinishedHtml.includes(CALLBACK), `${unfinished.status} ${unfinishedHtml.match(/<p>.*<\/p>/)?.[0]}`);
    check('that page does not repeat the code or the client secret', !unfinishedHtml.includes('not-a-code-ninjaone-issued') && !unfinishedHtml.includes(MOCK_CLIENT_SECRET));

    const forged = await browser.request(`${ORIGIN}/authorize?response_type=code&client_id=nope&redirect_uri=${encodeURIComponent('https://evil.example/cb')}&state=x`);
    check('unknown client is shown an error, not redirected', forged.status === 400 && !forged.headers.get('location'), forged.status);
    const refused = await browser.request(`${ORIGIN}/authorize?response_type=token&client_id=${alice.clientId}&redirect_uri=${encodeURIComponent(REDIRECT)}&state=x`);
    check('a refused request from a registered client is shown here, not forwarded to its address', refused.status === 400 && !refused.headers.get('location'), `${refused.status} ${refused.headers.get('location')}`);

    // Ten tries a minute per visitor. Twenty-one, so that more than ten land in one minute wherever the minute turns over.
    const impatient = new Browser();
    const tries: number[] = [];
    for (let attempt = 0; attempt < 21; attempt++) tries.push((await impatient.request(`${CALLBACK}?code=guess&state=guess`)).status);
    check('a visitor who keeps trying is slowed down', tries[0] === 400 && tries.includes(429), tries);
    check('without slowing anyone else down', (await new Browser().request(`${CALLBACK}?code=guess&state=guess`)).status === 400);

    console.log('\nStaying signed in');
    const requestsBefore = ninja.tokenRequests.length;
    const early = await refresh(alice);
    check('a client can renew its token', early.status === 200 && (await mcp(alice.currentTokens().access_token)).status === 200, early.status);
    check('a NinjaOne token with plenty of time left is not renewed early', ninja.tokenRequests.length === requestsBefore, ninja.tokenRequests.slice(requestsBefore));

    ninja.expiresIn = 120; // short-lived NinjaOne tokens from here, so every renewal has to go to NinjaOne
    const carol = await signIn(ninja, 'carol', 'E2E third client');
    check("a short NinjaOne token shortens this server's token to match", carol.currentTokens().expires_in === 60, carol.currentTokens().expires_in);
    check('a NinjaOne token close to expiry is renewed with the refresh token', formOf(ninja.tokenRequests.at(-1)).grant_type === 'refresh_token' && formOf(ninja.tokenRequests.at(-1)).refresh_token === 'refresh-carol-1', formOf(ninja.tokenRequests.at(-1)).grant_type);
    await mcp(carol.currentTokens().access_token, 'tools/call', { name: 'ninjaone_call_tool', arguments: { name: 'get_organizations', arguments: {} } });
    check('calls use the renewed NinjaOne token', ninja.seen.at(-1)?.authorization === 'Bearer access-carol-2', ninja.seen.at(-1));

    const renewed = await refresh(carol);
    check('when NinjaOne replaces the refresh token, the replacement is kept and used next', renewed.status === 200 && formOf(ninja.tokenRequests.at(-1)).refresh_token === 'refresh-carol-2', formOf(ninja.tokenRequests.at(-1)).refresh_token);
    await mcp(carol.currentTokens().access_token, 'tools/call', { name: 'ninjaone_call_tool', arguments: { name: 'get_organizations', arguments: {} } });
    check('and calls move to the newest NinjaOne token', ninja.seen.at(-1)?.authorization === 'Bearer access-carol-3', ninja.seen.at(-1));

    ninja.outage = true;
    const duringOutage = await refresh(carol);
    check('a NinjaOne outage is reported as temporary', duringOutage.status === 503 && duringOutage.body.error === 'temporarily_unavailable', duringOutage);
    ninja.outage = false;
    const afterOutage = await refresh(carol);
    check('and does not end the sign-in', afterOutage.status === 200 && formOf(ninja.tokenRequests.at(-1)).refresh_token === 'refresh-carol-3', afterOutage.status);

    ninja.secretReplaced = true;
    const whileMisconfigured = await refresh(carol);
    check("NinjaOne refusing the server's own credentials is reported as the server's problem", whileMisconfigured.status === 503 && whileMisconfigured.body.error === 'temporarily_unavailable', whileMisconfigured);
    ninja.secretReplaced = false;
    const onceFixed = await refresh(carol);
    check('and nobody has to sign in again once it is fixed', onceFixed.status === 200 && formOf(ninja.tokenRequests.at(-1)).refresh_token === 'refresh-carol-4', onceFixed.status);

    ninja.remove('carol');
    const afterRemoval = await mcp(carol.currentTokens().access_token, 'tools/call', { name: 'ninjaone_call_tool', arguments: { name: 'get_organizations', arguments: {} } });
    const removalText = await afterRemoval.text();
    check('a technician removed in NinjaOne is refused at once, and told to sign in again', ninja.seen.at(-1)?.authorization === 'Bearer access-carol-5' && removalText.includes('NinjaOne returned HTTP 401') && removalText.includes('sign in to NinjaOne again'), removalText.slice(0, 300));
    const carolAccess = carol.currentTokens().access_token;
    const finalRefresh = await refresh(carol);
    check('their sign-in cannot be renewed', finalRefresh.status === 400 && finalRefresh.body.error === 'invalid_grant', finalRefresh);
    check('and is ended here too', (await mcp(carolAccess)).status === 401);
    check('other technicians stay signed in', !(await run(signedIn, 'get_organizations', {})).isError);
    ninja.expiresIn = 3600;
    await signedIn.close();

    console.log('\nPointing the server at another NinjaOne application signs everyone out');
    await stopWorker(worker);
    worker = await startWorker(ninja.url, state, { NINJAONE_CLIENT_ID: REPLACEMENT_CLIENT_ID, TOOL_MODE: 'full' });
    check('token from before the change is refused', (await mcp(alice.currentTokens().access_token)).status === 401);
    const stale = await refresh(alice);
    check('refresh token from before the change is refused', stale.status === 400 && stale.body.error === 'invalid_grant', stale);
    const fresh = await signIn(ninja, 'alice', 'E2E full client');
    check('signing in again works, through the new application', formOf(ninja.authorizeRequests.at(-1)?.slice(1)).client_id === REPLACEMENT_CLIENT_ID && (await mcp(fresh.currentTokens().access_token)).status === 200, ninja.authorizeRequests.at(-1));

    console.log('\nTOOL_MODE=full lists every enabled tool');
    const fullClient = await connect(fresh);
    const fullTools = (await fullClient.listTools()).tools;
    const names = new Set(fullTools.map((tool) => tool.name));
    check('lists the 78 enabled tools plus ninjaone_permissions', fullTools.length === 79, fullTools.length);
    check('read tools are listed, write tools and individually disabled tools are not', names.has('get_organizations') && !names.has('create_ticket') && !names.has('get_device_geolocation_history'));
    const direct = await fullClient.callTool({ name: 'get_device', arguments: { id: 42 } });
    check('a listed tool can be called directly', textOf(direct).includes('HOST-42'), textOf(direct).slice(0, 200));
    const directOff = await fullClient.callTool({ name: 'reboot_device', arguments: { id: 42, mode: 'NORMAL' } });
    check('an unlisted tool is still refused', directOff.isError === true, textOf(directOff));
    const permissions = textOf(await fullClient.callTool({ name: 'ninjaone_permissions', arguments: {} }));
    check('ninjaone_permissions explains whose NinjaOne access applies', permissions.includes('calls run as the technician who signed in'), permissions.slice(0, 300));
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
