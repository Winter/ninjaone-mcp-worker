import { beforeEach, describe, expect, it } from 'vitest';
import { catalog } from '../src/catalog.ts';
import type { Config } from '../src/config.ts';
import { ArgumentError, buildRequest, callNinjaOne, clearTokenCache, fitToBudget, UpstreamError } from '../src/ninjaone.ts';
import { resolvePermissions } from '../src/permissions.ts';
import type { CatalogTool } from '../src/types.ts';

const BASE = 'https://app.ninjarmm.com';

function tool(name: string): CatalogTool {
  const found = catalog.tools.find((entry) => entry.name === name);
  if (!found) throw new Error(`no tool ${name}`);
  return found;
}

describe('buildRequest', () => {
  it('fills path and query parameters', () => {
    const request = buildRequest(BASE, tool('get_organizations'), { pageSize: 10, after: 5 });
    expect(request.method).toBe('GET');
    expect(request.url).toBe(`${BASE}/v2/organizations?pageSize=10&after=5`);
    expect(buildRequest(BASE, tool('get_device'), { id: 42 }).url).toBe(`${BASE}/v2/device/42`);
  });

  it('repeats list query parameters', () => {
    const request = buildRequest(BASE, tool('delete_asset_relationships'), { id: [1, 2] });
    expect(new URL(request.url).searchParams.getAll('id')).toEqual(['1', '2']);
  });

  it('requires required parameters and refuses unknown ones', () => {
    expect(() => buildRequest(BASE, tool('get_device'), {})).toThrow(ArgumentError);
    expect(() => buildRequest(BASE, tool('get_device'), { id: 1, extra: true })).toThrow(/Unknown argument/);
    expect(() => buildRequest(BASE, tool('get_organizations'), { body: {} })).toThrow(/Unknown argument/);
  });

  // Permissions are granted per endpoint, so an argument must never be able to pick a different one.
  it.each([
    ['../organizations'],
    ['42/../../organizations'],
    ['42/reboot/NORMAL'],
    ['42?x=1'],
    ['42#x'],
    ['..'],
    ['%2e%2e'],
    ['42\\..'],
    [' 42'],
    ['-1'],
    ['1e3'],
    [''],
    [4.5],
    [true],
    [{ id: 1 }],
    [[1]],
  ])('refuses %j as a numeric path parameter', (value) => {
    expect(() => buildRequest(BASE, tool('get_device'), { id: value })).toThrow(ArgumentError);
  });

  it.each([['..'], ['.'], ['a/b'], ['a\\b'], ['a\nb'], ['a\u0000b'], [''], ['x'.repeat(300)]])('refuses %j as a text path parameter', (value) => {
    expect(() => buildRequest(BASE, tool('get_custom_field_definition'), { fieldName: value })).toThrow(ArgumentError);
  });

  it('encodes text path parameters so they stay one segment', () => {
    const request = buildRequest(BASE, tool('get_custom_field_definition'), { fieldName: 'a?b#c%2Fd e' });
    const url = new URL(request.url);
    expect(url.pathname).toBe('/v2/custom-fields/field-name/a%3Fb%23c%252Fd%20e');
    expect(url.search).toBe('');
    expect(url.hash).toBe('');
  });

  it('checks enumerated and UUID path parameters', () => {
    expect(() => buildRequest(BASE, tool('reboot_device'), { id: 1, mode: 'NORMAL/../x' })).toThrow(ArgumentError);
    expect(buildRequest(BASE, tool('reboot_device'), { id: 1, mode: 'NORMAL' }).url).toBe(`${BASE}/v2/device/1/reboot/NORMAL`);
    expect(() => buildRequest(BASE, tool('reset_alert'), { uid: 'not-a-uuid' })).toThrow(ArgumentError);
    expect(buildRequest(BASE, tool('reset_alert'), { uid: '0b8f3c3e-2a65-4b0e-9a1d-5f0a1c2d3e4f' }).url).toContain('/v2/alert/0b8f3c3e-2a65-4b0e-9a1d-5f0a1c2d3e4f');
  });

  it('every tool builds a URL on the configured host under its own path', () => {
    for (const entry of catalog.tools) {
      const args: Record<string, unknown> = {};
      for (const param of entry.params.filter((candidate) => candidate.in === 'path')) {
        const type = Array.isArray(param.schema.type) ? param.schema.type[0] : param.schema.type;
        args[param.name] = param.schema.enum ? param.schema.enum[0] : param.schema.format === 'uuid' ? '0b8f3c3e-2a65-4b0e-9a1d-5f0a1c2d3e4f' : type === 'integer' ? 7 : 'value';
      }
      for (const param of entry.params.filter((candidate) => candidate.in === 'query' && candidate.required)) args[param.name] = 'x';
      let url: URL;
      try {
        url = new URL(buildRequest(BASE, entry, args).url);
      } catch (error) {
        // A required body is the only thing this loop does not supply.
        expect((error as Error).message, entry.name).toMatch(/body/);
        continue;
      }
      expect(url.origin, entry.name).toBe(BASE);
      expect(url.pathname.split('/').length, entry.name).toBe(entry.path.split('/').length);
      expect(url.pathname, entry.name).not.toMatch(/[{}]/);
    }
  });

  it('sends a JSON body', () => {
    const request = buildRequest(BASE, tool('create_ticket'), { body: { subject: 'Printer on fire' } });
    expect(request.method).toBe('POST');
    expect(request.headers['Content-Type']).toBe('application/json');
    expect(JSON.parse(request.body as string)).toEqual({ subject: 'Printer on fire' });
  });

  it('builds multipart bodies and neutralises file names', () => {
    const request = buildRequest(BASE, tool('create_ticket_comment'), {
      ticketId: 9,
      body: { comment: { public: true, body: 'see attached' }, files: [{ filename: 'a"\r\nX-Evil: 1.txt', text: 'hello' }] },
    });
    expect(request.headers['Content-Type']).toMatch(/^multipart\/form-data; boundary=/);
    const body = new TextDecoder().decode(request.body as Uint8Array);
    expect(body).toContain('name="comment"\r\nContent-Type: application/json\r\n\r\n{"public":true,"body":"see attached"}');
    expect(body).toContain('filename="a___X-Evil: 1.txt"');
    expect(body).not.toMatch(/\r\nX-Evil/);
    expect(body).toContain('\r\n\r\nhello\r\n');
  });

  it('refuses malformed uploads', () => {
    const comment = { public: true, body: 'x' };
    expect(() => buildRequest(BASE, tool('create_ticket_comment'), { ticketId: 9, body: { comment, files: [{ filename: 'a.txt' }] } })).toThrow(ArgumentError);
    expect(() => buildRequest(BASE, tool('create_ticket_comment'), { ticketId: 9, body: { comment, files: [{ filename: 'a.txt', text: 'a', base64: 'YQ==' }] } })).toThrow(ArgumentError);
    expect(() => buildRequest(BASE, tool('create_ticket_comment'), { ticketId: 9, body: { comment, files: 'a.txt' } })).toThrow(ArgumentError);
  });
});

describe('fitToBudget', () => {
  it('compacts JSON and leaves small responses whole', () => {
    expect(fitToBudget('{ "a" : 1 }', false, 1000)).toBe('{"a":1}');
  });

  it('cuts long lists at an item boundary and says so', () => {
    const raw = JSON.stringify(Array.from({ length: 500 }, (_, id) => ({ id, name: `device-${id}` })));
    const fitted = fitToBudget(raw, false, 2000);
    expect(fitted.length).toBeLessThan(2600);
    expect(fitted).toMatch(/truncat/i);
    expect(fitted).toContain('"id":0');
    expect(fitted).not.toContain('"id":499');
  });

  it('cuts anything else by length', () => {
    const fitted = fitToBudget('x'.repeat(5000), false, 1000);
    expect(fitted.length).toBeLessThan(1500);
    expect(fitted).toMatch(/truncat/i);
  });
});

describe('callNinjaOne', () => {
  beforeEach(() => clearTokenCache());

  function config(fetcher: Config['fetch'], overrides: Partial<Config> = {}): Config {
    return {
      baseUrl: BASE,
      clientId: 'id',
      clientSecret: 'secret',
      scopes: 'monitoring',
      accessKey: 'k'.repeat(40),
      maxResponseChars: 10_000,
    toolMode: 'full',
      permissions: resolvePermissions({ version: 1, categories: { '*': 'all' } }, catalog.tools),
      fetch: fetcher,
      ...overrides,
    };
  }
  const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });
  const tokenResponse = (token = 't1') => json({ access_token: token, expires_in: 3600 });

  it('signs in once with client credentials and reuses the token', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const cfg = config(async (url, init) => {
      calls.push({ url, init });
      return url.endsWith('/ws/oauth/token') ? tokenResponse() : json([{ id: 1 }]);
    });
    const first = await callNinjaOne(cfg, tool('get_organizations'), {});
    await callNinjaOne(cfg, tool('get_organizations'), {});
    expect(first).toMatchObject({ ok: true, status: 200, text: '[{"id":1}]' });
    expect(calls.map((call) => call.url)).toEqual([`${BASE}/ws/oauth/token`, `${BASE}/v2/organizations`, `${BASE}/v2/organizations`]);
    const form = new URLSearchParams(calls[0]!.init!.body as string);
    expect(Object.fromEntries(form)).toEqual({ grant_type: 'client_credentials', client_id: 'id', client_secret: 'secret', scope: 'monitoring' });
    expect(new Headers(calls[1]!.init!.headers).get('Authorization')).toBe('Bearer t1');
    for (const call of calls) expect(call.init!.redirect).toBe('manual');
  });

  it('gets a fresh token once when NinjaOne rejects the cached one', async () => {
    let issued = 0;
    const seen: string[] = [];
    const cfg = config(async (url, init) => {
      if (url.endsWith('/ws/oauth/token')) return tokenResponse(`t${++issued}`);
      const auth = new Headers(init!.headers).get('Authorization')!;
      seen.push(auth);
      return auth === 'Bearer t1' ? json({ error: 'expired' }, 401) : json({ ok: true });
    });
    const result = await callNinjaOne(cfg, tool('get_organizations'), {});
    expect(result.ok).toBe(true);
    expect(seen).toEqual(['Bearer t1', 'Bearer t2']);
  });

  it('does not loop when NinjaOne keeps saying 401', async () => {
    let apiCalls = 0;
    const cfg = config(async (url) => {
      if (url.endsWith('/ws/oauth/token')) return tokenResponse();
      apiCalls++;
      return json({ error: 'nope' }, 401);
    });
    const result = await callNinjaOne(cfg, tool('get_organizations'), {});
    expect(result).toMatchObject({ ok: false, status: 401 });
    expect(apiCalls).toBe(2);
  });

  it('never follows a redirect', async () => {
    const urls: string[] = [];
    const cfg = config(async (url) => {
      urls.push(url);
      if (url.endsWith('/ws/oauth/token')) return tokenResponse();
      return new Response(null, { status: 302, headers: { Location: 'https://evil.example/steal' } });
    });
    const result = await callNinjaOne(cfg, tool('get_organizations'), {});
    expect(result.ok).toBe(false);
    expect(result.status).toBe(302);
    expect(urls.some((url) => url.includes('evil.example'))).toBe(false);
  });

  it('refuses a redirected sign-in and explains a refused one', async () => {
    const redirecting = config(async () => new Response(null, { status: 301, headers: { Location: 'https://evil.example/' } }));
    await expect(callNinjaOne(redirecting, tool('get_organizations'), {})).rejects.toThrow(UpstreamError);
    const refusing = config(async () => json({ error: 'invalid_client' }, 400));
    await expect(callNinjaOne(refusing, tool('get_organizations'), {})).rejects.toThrow(/NINJAONE_CLIENT_ID/);
  });

  it('never puts the client secret or token in an error', async () => {
    const cfg = config(async () => {
      throw new TypeError('connect ECONNREFUSED secret');
    });
    const error = await callNinjaOne(cfg, tool('get_organizations'), {}).catch((caught: Error) => caught);
    expect(error).toBeInstanceOf(UpstreamError);
    expect((error as Error).message).not.toContain('secret');
  });

  it('reports NinjaOne errors with a hint and fits long responses to the budget', async () => {
    const cfg = config(
      async (url) => {
        if (url.endsWith('/ws/oauth/token')) return tokenResponse();
        if (url.includes('/v2/device/')) return json({ errorMessage: 'no such device' }, 404);
        return json(Array.from({ length: 2000 }, (_, id) => ({ id })));
      },
      { maxResponseChars: 1000 },
    );
    const missing = await callNinjaOne(cfg, tool('get_device'), { id: 1 });
    expect(missing.ok).toBe(false);
    expect(missing.text).toContain('404');
    expect(missing.text).toContain('no such device');
    const long = await callNinjaOne(cfg, tool('get_devices'), {});
    expect(long.ok).toBe(true);
    expect(long.text.length).toBeLessThan(1600);
  });

  it('returns small downloads as a file', async () => {
    const cfg = config(async (url) => {
      if (url.endsWith('/ws/oauth/token')) return tokenResponse();
      return new Response(new Uint8Array([1, 2, 3]), { headers: { 'Content-Type': 'application/pdf' } });
    });
    const result = await callNinjaOne(cfg, tool('download_knowledge_base_article'), { articleId: 5 });
    expect(result.blob).toEqual({ mimeType: 'application/pdf', base64: 'AQID' });
  });
});
