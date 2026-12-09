import { beforeEach, describe, expect, it, vi } from 'vitest';
import { catalog } from '../src/catalog.ts';
import type { Config } from '../src/config.ts';
import { callTool, listTools, type Grant } from '../src/mcp.ts';
import { resolvePermissions, type Manifest } from '../src/permissions.ts';
import { ACCESS_CLASSES } from '../src/types.ts';

interface Seen {
  method: string;
  url: string;
  body?: string;
  /** Present only when it is not the token of the admin signed in as `everything`. */
  authorization?: string;
}

function setup(manifest: Manifest, options: { readOnly?: boolean; toolMode?: Config['toolMode'] } = {}) {
  const seen: Seen[] = [];
  const config: Config = {
    baseUrl: 'https://app.ninjarmm.com',
    clientId: 'id',
    clientSecret: 'secret',
    maxResponseChars: 10_000,
    toolMode: options.toolMode ?? 'full',
    permissions: resolvePermissions(manifest, catalog.tools, options),
    fetch: async (url, init) => {
      const authorization = new Headers(init?.headers).get('Authorization') ?? '';
      seen.push({
        method: init?.method ?? 'GET',
        url,
        body: typeof init?.body === 'string' ? init.body : undefined,
        ...(authorization === 'Bearer admin-token' ? {} : { authorization }),
      });
      return Response.json({ ok: true });
    },
  };
  return { config, seen };
}

const everything: Grant = { access: [...ACCESS_CLASSES], client: 'Admin client', signIn: 'sign-in-1', ninja: { accessToken: 'admin-token', scope: 'monitoring management offline_access' } };
const readOnlyGrant: Grant = { access: ['read'], client: 'Test client', signIn: 'sign-in-2', ninja: { accessToken: 'reader-token', scope: 'monitoring offline_access' } };
const text = (result: { content: unknown[] }) => (result.content as { text?: string }[]).map((part) => part.text ?? '').join('\n');

describe('callTool', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  it('calls an enabled tool', async () => {
    const { config, seen } = setup({ version: 1, categories: { devices: ['read'] } });
    const result = await callTool(config, everything, 'get_device', { id: 7 });
    expect(result.isError).toBeUndefined();
    expect(seen).toEqual([{ method: 'GET', url: 'https://app.ninjarmm.com/v2/device/7', body: undefined }]);
  });

  it('calls NinjaOne as the technician who signed in, never as anyone else', async () => {
    const { config, seen } = setup({ version: 1, categories: { devices: ['read'] } });
    await callTool(config, readOnlyGrant, 'get_device', { id: 7 });
    await callTool(config, everything, 'get_device', { id: 7 });
    await callTool(config, readOnlyGrant, 'get_device', { id: 8 });
    expect(seen.map((entry) => entry.authorization ?? 'Bearer admin-token')).toEqual(['Bearer reader-token', 'Bearer admin-token', 'Bearer reader-token']);
    // Nothing but the API call itself goes to NinjaOne: no token is fetched on the server's own account.
    expect(seen.every((entry) => entry.url.includes('/v2/device/'))).toBe(true);
  });

  it('refuses tools the manifest leaves off, without calling NinjaOne', async () => {
    const { config, seen } = setup({ version: 1, categories: { devices: ['read'] } });
    for (const [name, args] of [
      ['reboot_device', { id: 7, mode: 'NORMAL' }],
      ['update_device', { id: 7, body: {} }],
      ['get_organizations', {}],
      ['no_such_tool', {}],
      ['__proto__', {}],
      ['constructor', {}],
    ] as const) {
      const result = await callTool(config, everything, name, args);
      expect(result.isError, name).toBe(true);
    }
    expect(seen).toEqual([]);
  });

  it('refuses what the connection was not granted, even if the manifest allows it', async () => {
    const { config, seen } = setup({ version: 1, categories: { devices: 'all' } });
    const refused = await callTool(config, readOnlyGrant, 'reboot_device', { id: 7, mode: 'NORMAL' });
    expect(refused.isError).toBe(true);
    expect(text(refused)).toContain('"execute"');
    expect(seen).toEqual([]);
    const allowed = await callTool(config, everything, 'reboot_device', { id: 7, mode: 'NORMAL' });
    expect(allowed.isError).toBeUndefined();
    expect(seen).toHaveLength(1);
  });

  it('a connection with no grant can do nothing', async () => {
    const { config, seen } = setup({ version: 1, categories: { '*': 'all' } });
    const nobody: Grant = { ...readOnlyGrant, access: [] };
    expect((await callTool(config, nobody, 'get_device', { id: 7 })).isError).toBe(true);
    expect(listTools(config, nobody).map((tool) => tool.name)).toEqual(['ninjaone_permissions']);
    expect(seen).toEqual([]);
  });

  it('READ_ONLY beats the manifest and the grant', async () => {
    const { config, seen } = setup({ version: 1, categories: { '*': 'all' }, tools: { reboot_device: true } }, { readOnly: true });
    expect((await callTool(config, everything, 'reboot_device', { id: 7, mode: 'NORMAL' })).isError).toBe(true);
    expect((await callTool(config, everything, 'get_device', { id: 7 })).isError).toBeUndefined();
    expect(seen).toHaveLength(1);
    expect(listTools(config, everything).every((tool) => tool.name === 'ninjaone_permissions' || tool.annotations?.readOnlyHint)).toBe(true);
  });

  it('enforces allowed values on arguments', async () => {
    const { config, seen } = setup({
      version: 1,
      categories: {},
      tools: { reboot_device: { enabled: true, allowedValues: { mode: ['NORMAL'], id: [7, 8] } } },
    });
    expect((await callTool(config, everything, 'reboot_device', { id: 7, mode: 'FORCED' })).isError).toBe(true);
    expect((await callTool(config, everything, 'reboot_device', { id: 9, mode: 'NORMAL' })).isError).toBe(true);
    expect((await callTool(config, everything, 'reboot_device', { id: [7], mode: 'NORMAL' })).isError).toBe(true);
    expect(seen).toEqual([]);
    expect((await callTool(config, everything, 'reboot_device', { id: 8, mode: 'NORMAL' })).isError).toBeUndefined();
    expect(seen.map((entry) => entry.url)).toEqual(['https://app.ninjarmm.com/v2/device/8/reboot/NORMAL']);
  });

  it('forces values the caller cannot override, in the query and in the body', async () => {
    const { config, seen } = setup({
      version: 1,
      categories: { 'custom-fields': ['read'] },
      tools: { run_device_script: { enabled: true, forcedValues: { 'body.runAs': 'system' }, allowedValues: { 'body.id': [101] } } },
    });
    await callTool(config, everything, 'query_custom_fields', { showSecureValues: true });
    expect(new URL(seen[0]!.url).searchParams.get('showSecureValues')).toBe('false');

    await callTool(config, everything, 'run_device_script', { id: 7, body: { type: 'SCRIPT', id: 101, runAs: 'loggedonuser' } });
    expect(JSON.parse(seen[1]!.body!)).toMatchObject({ id: 101, runAs: 'system' });
    const other = await callTool(config, everything, 'run_device_script', { id: 7, body: { type: 'SCRIPT', id: 999 } });
    expect(other.isError).toBe(true);
    expect(seen).toHaveLength(2);
  });

  it('a limited body accepts only the fields NinjaOne documents, so a limit cannot be sidestepped', async () => {
    const { config, seen } = setup({
      version: 1,
      categories: {},
      tools: { run_device_script: { enabled: true, allowedValues: { 'body.type': ['SCRIPT'], 'body.id': [101] }, forcedValues: { 'body.runAs': 'system' } } },
    });
    const call = (body: unknown) => callTool(config, everything, 'run_device_script', { id: 7, body });
    // A built-in action in place of the allowed script.
    expect((await call({ type: 'ACTION', id: 101, uid: '0b8f3c3e-2a65-4b0e-9a1d-5f0a1c2d3e4f' })).isError).toBe(true);
    // Look-alike and undocumented fields.
    expect((await call({ type: 'SCRIPT', id: 101, runas: 'admin' })).isError).toBe(true);
    expect((await call({ type: 'SCRIPT', id: 101, RunAs: 'admin' })).isError).toBe(true);
    expect((await call({ type: 'SCRIPT', id: 101, somethingElse: true })).isError).toBe(true);
    expect((await call('{"type":"SCRIPT","id":101}')).isError).toBe(true);
    expect((await call([{ type: 'SCRIPT', id: 101 }])).isError).toBe(true);
    expect(seen).toEqual([]);
    expect((await call({ type: 'SCRIPT', id: 101, parameters: '-Verbose' })).isError).toBeUndefined();
    expect(JSON.parse(seen[0]!.body!)).toEqual({ type: 'SCRIPT', id: 101, parameters: '-Verbose', runAs: 'system' });
  });

  it('a limited multipart body accepts only its documented parts', async () => {
    const { config, seen } = setup({ version: 1, categories: {}, tools: { create_ticket_comment: { enabled: true, forcedValues: { 'body.comment.public': false } } } });
    const call = (body: unknown) => callTool(config, everything, 'create_ticket_comment', { ticketId: 3, body });
    expect((await call({ comment: { body: 'hi', Public: true } })).isError).toBe(true);
    expect((await call({ comment: { body: 'hi' }, extra: 1 })).isError).toBe(true);
    expect(seen).toEqual([]);
    expect((await call({ comment: { body: 'hi', public: true } })).isError).toBeUndefined();
    expect(seen).toHaveLength(1);
  });

  it('anything that can make devices run scripts needs execute', async () => {
    const { config, seen } = setup({ version: 1, categories: { policies: ['read', 'write'], scripting: ['read'], devices: ['read', 'write'] } });
    const writer: Grant = { ...everything, access: ['read', 'write'] };
    const body = { scripts: [{ scriptId: 9, runAs: 'SYSTEM' }] };
    expect((await callTool(config, writer, 'create_custom_fields_policy_condition', { policy_id: 3, body })).isError).toBe(true);
    expect((await callTool(config, writer, 'create_windows_event_policy_condition', { policy_id: 3, body })).isError).toBe(true);
    expect((await callTool(config, writer, 'run_device_script', { id: 1, body: { type: 'SCRIPT', id: 9 } })).isError).toBe(true);
    expect(seen).toEqual([]);
    // Every tool whose request can name a script to run is in the execute class.
    for (const tool of catalog.tools) {
      if (tool.body && /"(scriptId|runAs)"/.test(JSON.stringify(tool.body))) expect(tool.access, tool.name).toBe('execute');
    }
  });

  it('refuses malformed arguments', async () => {
    const { config, seen } = setup({ version: 1, categories: { '*': 'all' } });
    for (const args of ['id=7', [7], 7]) expect((await callTool(config, everything, 'get_device', args)).isError).toBe(true);
    expect((await callTool(config, everything, 'get_device', { id: '../organizations' })).isError).toBe(true);
    expect(seen).toEqual([]);
  });

  it('writes an audit line that names the sign-in, without arguments, results or tokens', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { config } = setup({ version: 1, categories: { ticketing: 'all' } });
    await callTool(config, readOnlyGrant, 'create_ticket', { body: { subject: 'TOP-SECRET-SUBJECT' } });
    await callTool(config, everything, 'create_ticket', { body: { subject: 'TOP-SECRET-SUBJECT' } });
    const lines = log.mock.calls.map((call) => String(call[0]));
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0]!)).toMatchObject({ event: 'tool_call', tool: 'create_ticket', outcome: 'denied', reason: 'grant', client: 'Test client', signIn: 'sign-in-2' });
    expect(JSON.parse(lines[1]!)).toMatchObject({ event: 'tool_call', tool: 'create_ticket', outcome: 'ok', status: 200, access: 'write', signIn: 'sign-in-1' });
    expect(lines.join('\n')).not.toContain('TOP-SECRET');
    expect(lines.join('\n')).not.toMatch(/admin-token|reader-token/);
  });
});

describe('listTools', () => {
  it('lists only what the manifest enables and the connection was granted', () => {
    const { config } = setup({ version: 1, categories: { devices: 'all', ticketing: ['read'] } });
    const all = listTools(config, everything).map((tool) => tool.name);
    const readable = listTools(config, readOnlyGrant).map((tool) => tool.name);
    expect(all).toContain('reboot_device');
    expect(all).not.toContain('create_ticket');
    expect(readable).toContain('get_device');
    expect(readable).not.toContain('reboot_device');
    expect(readable.length).toBeLessThan(all.length);
  });

  it('describes every tool with a valid input schema', () => {
    const { config } = setup({ version: 1, categories: { '*': 'all' } });
    const tools = listTools(config, everything);
    expect(tools).toHaveLength(catalog.tools.length + 1);
    for (const tool of tools) {
      expect(tool.name).toMatch(/^[a-z0-9_]{1,64}$/);
      expect(tool.inputSchema.type).toBe('object');
      expect(tool.inputSchema.additionalProperties).toBe(false);
      expect(tool.description.length).toBeGreaterThan(10);
    }
  });

  it('ninjaone_permissions reports the connection without calling NinjaOne', async () => {
    const { config, seen } = setup({ version: 1, categories: { devices: 'all' }, tools: { reboot_device: { allowedValues: { mode: ['NORMAL'] } } } });
    const report = text(await callTool(config, readOnlyGrant, 'ninjaone_permissions', { includeDisabled: true }));
    expect(report).toContain('signed-in client "Test client"');
    expect(report).toContain('calls run as the technician who signed in');
    expect(report).toContain('granted to this connection: read');
    expect(report).not.toContain('reader-token');
    expect(report).toContain('+ get_device (read)');
    expect(report).toContain('- reboot_device (execute): this connection was not granted "execute"');
    expect(seen).toEqual([]);
  });
});

describe('compact mode', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });
  const compact = (manifest: Manifest, options: { readOnly?: boolean } = {}) => setup(manifest, { ...options, toolMode: 'compact' });
  const find = async (config: Config, grant: Grant, args: Record<string, unknown>) => text(await callTool(config, grant, 'ninjaone_find_tools', args));

  it('lists three small tools however many are enabled', () => {
    const { config } = compact({ version: 1, categories: { '*': 'all' } });
    const tools = listTools(config, everything);
    expect(tools.map((tool) => tool.name)).toEqual(['ninjaone_find_tools', 'ninjaone_describe_tool', 'ninjaone_call_tool']);
    expect(JSON.stringify(tools).length).toBeLessThan(2500);
  });

  it('marks the call tool read-only only when the connection cannot change anything', () => {
    const { config } = compact({ version: 1, categories: { devices: 'all' } });
    const callTool_ = (grant: Grant) => listTools(config, grant).find((tool) => tool.name === 'ninjaone_call_tool')!;
    expect(callTool_(readOnlyGrant).annotations).toMatchObject({ readOnlyHint: true });
    expect(callTool_(everything).annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    const readOnlyServer = compact({ version: 1, categories: { devices: 'all' } }, { readOnly: true });
    expect(listTools(readOnlyServer.config, everything).at(-1)!.annotations).toMatchObject({ readOnlyHint: true });
  });

  it('gives an overview when called with no arguments', async () => {
    const { config, seen } = compact({ version: 1, categories: { devices: ['read'], ticketing: ['read', 'write'] } });
    const overview = await find(config, everything, {});
    expect(overview).toMatch(/\d+ of 315 NinjaOne tools are available/);
    expect(overview).toMatch(/devices: \d+ tools \(read\)/);
    expect(overview).toMatch(/ticketing: \d+ tools \(read, write\)/);
    expect(overview).not.toContain('billing');
    expect(seen).toEqual([]);
  });

  it('finds tools by words, ignoring filler and plurals', async () => {
    const { config } = compact({ version: 1, categories: { '*': ['read'] } });
    const lines = (result: string) => result.split('\n').filter((line) => line.startsWith('  ')).map((line) => line.trim().split('(')[0]);
    expect(lines(await find(config, everything, { query: 'device patches' }))).toEqual(expect.arrayContaining(['get_device_os_patches', 'get_device_software_patches']));
    expect(lines(await find(config, everything, { query: 'list all the policies' }))[0]).toBe('get_policies');
    expect(lines(await find(config, everything, { query: 'tickets on a board' })).slice(0, 2)).toContain('get_ticket_board_tickets');
    expect(await find(config, everything, { query: 'who is logged on' })).toContain('get_device_last_logged_on_user(id*)');
    expect(await find(config, everything, { query: 'zzzz' })).toContain('No available tool matches');
  });

  it('narrows by category, access and limit, and rejects unknown ones', async () => {
    const { config } = compact({ version: 1, categories: { '*': 'all' } });
    const ticketing = await find(config, everything, { category: 'ticketing', access: 'write' });
    expect(ticketing).toContain('create_ticket(body*) [write]');
    expect(ticketing).not.toContain('get_ticket(');
    expect((await find(config, everything, { category: 'devices', limit: 2 })).split('\n').filter((line) => line.startsWith('  '))).toHaveLength(2);
    expect((await callTool(config, everything, 'ninjaone_find_tools', { category: 'nope' })).isError).toBe(true);
    expect((await callTool(config, everything, 'ninjaone_find_tools', { access: 'root' })).isError).toBe(true);
  });

  it('never offers a tool the connection cannot call, but says why it is missing', async () => {
    const { config } = compact({ version: 1, categories: { devices: 'all' } });
    const asReader = await find(config, readOnlyGrant, { query: 'reboot' });
    expect(asReader).toContain('No available tool matches');
    expect(asReader).toContain('reboot_device [execute]: this connection was not granted "execute"');
    expect(await find(config, everything, { query: 'reboot' })).toContain('reboot_device(id*, mode*, body) [execute]');
    const off = await find(config, everything, { query: 'create ticket' });
    expect(off).toContain('create_ticket [write]: switched off on this server');
  });

  it('describes a tool with its schema and this server\'s limits', async () => {
    const { config } = compact({ version: 1, categories: { devices: ['read'] }, tools: { reboot_device: { enabled: true, allowedValues: { mode: ['NORMAL'] } } } });
    const described = JSON.parse(text(await callTool(config, everything, 'ninjaone_describe_tool', { name: 'reboot_device' })));
    expect(described).toMatchObject({ name: 'reboot_device', access: 'execute', category: 'devices', limitsOnThisServer: ['mode must be one of ["NORMAL"]'] });
    expect(described.arguments.required).toEqual(['id', 'mode']);
    expect((await callTool(config, readOnlyGrant, 'ninjaone_describe_tool', { name: 'reboot_device' })).isError).toBe(true);
    expect((await callTool(config, everything, 'ninjaone_describe_tool', { name: 'update_device' })).isError).toBe(true);
    expect((await callTool(config, everything, 'ninjaone_describe_tool', { name: 'nope' })).isError).toBe(true);
  });

  it('calls through the same checks as a direct call', async () => {
    const { config, seen } = compact({ version: 1, categories: { devices: ['read'] }, tools: { reboot_device: { enabled: true, allowedValues: { mode: ['NORMAL'] } } } });
    const call = (grant: Grant, name: unknown, args?: unknown, extra: Record<string, unknown> = {}) => callTool(config, grant, 'ninjaone_call_tool', { name, arguments: args, ...extra });

    expect((await call(everything, 'get_device', { id: 7 })).isError).toBeUndefined();
    expect(seen.map((entry) => `${entry.method} ${entry.url}`)).toEqual(['GET https://app.ninjarmm.com/v2/device/7']);

    for (const refused of [
      call(everything, 'update_device', { id: 7, body: {} }), // off in the manifest
      call(readOnlyGrant, 'reboot_device', { id: 7, mode: 'NORMAL' }), // not granted
      call(everything, 'reboot_device', { id: 7, mode: 'FORCED' }), // argument rule
      call(everything, 'get_device', { id: '../organizations' }), // endpoint redirection
      call(everything, 'get_device', { id: 7, extra: 1 }), // unknown argument
      call(everything, 'get_device', 'id=7'), // arguments not an object
      call(everything, 'ninjaone_call_tool', { name: 'get_device', arguments: { id: 7 } }), // no nesting
      call(everything, 'ninjaone_find_tools', {}),
      call(everything, '', {}),
      call(everything, 42, {}),
      call(everything, 'get_device', undefined, { id: 7 }), // arguments in the wrong place
    ]) {
      expect((await refused).isError).toBe(true);
    }
    expect(seen).toHaveLength(1);

    expect((await call(everything, 'reboot_device', { id: 7, mode: 'NORMAL' })).isError).toBeUndefined();
    expect(seen.at(-1)).toMatchObject({ method: 'POST', url: 'https://app.ninjarmm.com/v2/device/7/reboot/NORMAL' });
  });

  it('audits the real tool, not the wrapper', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { config } = compact({ version: 1, categories: { devices: ['read'] } });
    await callTool(config, readOnlyGrant, 'ninjaone_call_tool', { name: 'get_device', arguments: { id: 7 } });
    await callTool(config, readOnlyGrant, 'ninjaone_call_tool', { name: 'reboot_device', arguments: { id: 7, mode: 'NORMAL' } });
    const records = log.mock.calls.map((entry) => JSON.parse(String(entry[0])));
    expect(records).toMatchObject([
      { event: 'tool_call', tool: 'get_device', outcome: 'ok' },
      { event: 'tool_call', tool: 'reboot_device', outcome: 'denied' },
    ]);
  });
});
