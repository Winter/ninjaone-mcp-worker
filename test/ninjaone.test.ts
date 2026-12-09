import { describe, expect, it, vi } from 'vitest';
import { catalog } from '../src/catalog.ts';
import type { Config } from '../src/config.ts';
import {
  ArgumentError,
  authorizeUrl,
  buildRequest,
  callNinjaOne,
  exchangeCode,
  fitToBudget,
  refreshTokens,
  scopesFor,
  SignInRefused,
  UpstreamError,
  type NinjaSession,
  type NinjaTokens,
} from '../src/ninjaone.ts';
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
  function config(fetcher: Config['fetch'], overrides: Partial<Config> = {}): Config {
    return {
      baseUrl: BASE,
      clientId: 'id',
      clientSecret: 'secret',
      maxResponseChars: 10_000,
      toolMode: 'full',
      permissions: resolvePermissions({ version: 1, categories: { '*': 'all' } }, catalog.tools),
      fetch: fetcher,
      ...overrides,
    };
  }
  const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });
  const session: NinjaSession = { accessToken: 't1', scope: 'monitoring offline_access' };

  it('makes exactly one request, with the technician\'s own token', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const cfg = config(async (url, init) => {
      calls.push({ url, init });
      return json([{ id: 1 }]);
    });
    const first = await callNinjaOne(cfg, tool('get_organizations'), {}, session);
    await callNinjaOne(cfg, tool('get_organizations'), {}, { ...session, accessToken: 't2' });
    expect(first).toMatchObject({ ok: true, status: 200, text: '[{"id":1}]' });
    // No token is fetched on the server's own account: the only calls are the two API requests.
    expect(calls.map((call) => call.url)).toEqual([`${BASE}/v2/organizations`, `${BASE}/v2/organizations`]);
    expect(calls.map((call) => new Headers(call.init!.headers).get('Authorization'))).toEqual(['Bearer t1', 'Bearer t2']);
    for (const call of calls) expect(call.init!.redirect).toBe('manual');
  });

  it('does not retry when NinjaOne rejects the token, and says to sign in again', async () => {
    let apiCalls = 0;
    const cfg = config(async () => {
      apiCalls++;
      return json({ error: 'nope' }, 401);
    });
    const result = await callNinjaOne(cfg, tool('get_organizations'), {}, session);
    expect(result).toMatchObject({ ok: false, status: 401 });
    expect(result.text).toMatch(/reconnect this server/);
    expect(apiCalls).toBe(1);
  });

  it('explains a refusal by the technician\'s role or the sign-in\'s scopes', async () => {
    const cfg = config(async () => json({ errorMessage: 'forbidden' }, 403));
    const read = await callNinjaOne(cfg, tool('get_organizations'), {}, session);
    expect(read.text).toContain("technician's NinjaOne role");
    expect(read.text).toContain('it has: monitoring offline_access');
    expect(read.text).not.toContain('"management"');
    const change = await callNinjaOne(cfg, tool('reboot_device'), { id: 1, mode: 'NORMAL' }, session);
    expect(change.text).toContain('changing data needs "management"');
  });

  it('never follows a redirect', async () => {
    const urls: string[] = [];
    const cfg = config(async (url) => {
      urls.push(url);
      return new Response(null, { status: 302, headers: { Location: 'https://evil.example/steal' } });
    });
    const result = await callNinjaOne(cfg, tool('get_organizations'), {}, session);
    expect(result.ok).toBe(false);
    expect(result.status).toBe(302);
    expect(urls.some((url) => url.includes('evil.example'))).toBe(false);
  });

  it('never puts the client secret or the token in an error', async () => {
    const cfg = config(async () => {
      throw new TypeError('connect ECONNREFUSED secret t1');
    });
    const error = await callNinjaOne(cfg, tool('get_organizations'), {}, session).catch((caught: Error) => caught);
    expect(error).toBeInstanceOf(UpstreamError);
    expect((error as Error).message).not.toContain('secret');
    expect((error as Error).message).not.toContain('t1');
  });

  it('reports NinjaOne errors with a hint and fits long responses to the budget', async () => {
    const cfg = config(
      async (url) => {
        if (url.includes('/v2/device/')) return json({ errorMessage: 'no such device' }, 404);
        return json(Array.from({ length: 2000 }, (_, id) => ({ id })));
      },
      { maxResponseChars: 1000 },
    );
    const missing = await callNinjaOne(cfg, tool('get_device'), { id: 1 }, session);
    expect(missing.ok).toBe(false);
    expect(missing.text).toContain('404');
    expect(missing.text).toContain('no such device');
    const long = await callNinjaOne(cfg, tool('get_devices'), {}, session);
    expect(long.ok).toBe(true);
    expect(long.text.length).toBeLessThan(1600);
  });

  it('returns small downloads as a file', async () => {
    const cfg = config(async () => new Response(new Uint8Array([1, 2, 3]), { headers: { 'Content-Type': 'application/pdf' } }));
    const result = await callNinjaOne(cfg, tool('download_knowledge_base_article'), { articleId: 5 }, session);
    expect(result.blob).toEqual({ mimeType: 'application/pdf', base64: 'AQID' });
  });
});

describe('signing a technician in', () => {
  const REDIRECT = 'https://mcp.example.com/callback';
  const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });

  function config(fetcher: Config['fetch']): Config {
    return {
      baseUrl: BASE,
      clientId: 'id',
      clientSecret: 'secret',
      maxResponseChars: 10_000,
      toolMode: 'full',
      permissions: resolvePermissions({ version: 1, categories: { '*': 'all' } }, catalog.tools),
      fetch: fetcher,
    };
  }
  const current: NinjaTokens = { accessToken: 'a1', refreshToken: 'r1', expiresAt: 0, scope: 'monitoring offline_access' };

  it('asks NinjaOne for the right to change things only when the sign-in was granted it', () => {
    const cfg = config(undefined);
    expect(scopesFor(cfg, ['read'])).toBe('monitoring offline_access');
    expect(scopesFor(cfg, ['read', 'write'])).toBe('monitoring management offline_access');
    expect(scopesFor(cfg, ['execute'])).toBe('monitoring management offline_access');
    // NINJAONE_SCOPES replaces the choice; the refresh token is still asked for.
    expect(scopesFor({ ...cfg, scopes: 'monitoring control' }, ['read'])).toBe('monitoring control offline_access');
  });

  it('sends the browser to NinjaOne with the scopes spelt the way NinjaOne reads them', () => {
    const url = authorizeUrl(config(undefined), { redirectUri: REDIRECT, scope: 'monitoring offline_access', state: 'st+a/te', codeChallenge: 'challenge' });
    expect(url.startsWith(`${BASE}/ws/oauth/authorize?`)).toBe(true);
    expect(url).toContain('scope=monitoring%20offline_access');
    expect(Object.fromEntries(new URL(url).searchParams)).toEqual({
      response_type: 'code',
      client_id: 'id',
      redirect_uri: REDIRECT,
      scope: 'monitoring offline_access',
      state: 'st+a/te',
      code_challenge: 'challenge',
      code_challenge_method: 'S256',
    });
    expect(url).not.toContain('secret');
  });

  it('swaps the code for tokens, as this server, without following redirects', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const cfg = config(async (url, init) => {
      calls.push({ url, init });
      return json({ access_token: 'a1', refresh_token: 'r1', expires_in: 3600, scope: 'monitoring offline_access' });
    });
    const before = Date.now();
    const tokens = await exchangeCode(cfg, { code: 'the-code', redirectUri: REDIRECT, codeVerifier: 'verifier', scope: 'monitoring offline_access' });
    expect(tokens).toMatchObject({ accessToken: 'a1', refreshToken: 'r1', scope: 'monitoring offline_access' });
    expect(tokens.expiresAt).toBeGreaterThanOrEqual(before + 3_600_000);
    expect(tokens.expiresAt).toBeLessThanOrEqual(Date.now() + 3_600_000);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(`${BASE}/ws/oauth/token`);
    expect(calls[0]!.init!.redirect).toBe('manual');
    expect(Object.fromEntries(new URLSearchParams(calls[0]!.init!.body as string))).toEqual({
      grant_type: 'authorization_code',
      code: 'the-code',
      redirect_uri: REDIRECT,
      code_verifier: 'verifier',
      client_id: 'id',
      client_secret: 'secret',
    });
  });

  it('refuses a sign-in NinjaOne refused, or one that could not be renewed later', async () => {
    const refused = exchangeCode(config(async () => json({ error: 'invalid_grant', error_description: 'bad code' }, 400)), { code: 'x', redirectUri: REDIRECT, codeVerifier: 'v', scope: 'monitoring' });
    await expect(refused).rejects.toThrow(SignInRefused);
    await expect(refused).rejects.toThrow(/HTTP 400, invalid_grant\).*redirect URI "https:\/\/mcp\.example\.com\/callback"/);
    const noRefresh = exchangeCode(config(async () => json({ access_token: 'a1', expires_in: 3600 })), { code: 'x', redirectUri: REDIRECT, codeVerifier: 'v', scope: 'monitoring' });
    await expect(noRefresh).rejects.toThrow(/Refresh Token grant/);
    // NinjaOne having a bad minute is not a refusal.
    const busy = await exchangeCode(config(async () => json({}, 503)), { code: 'x', redirectUri: REDIRECT, codeVerifier: 'v', scope: 'monitoring' }).catch((error: Error) => error);
    expect(busy).toBeInstanceOf(UpstreamError);
    expect(busy).not.toBeInstanceOf(SignInRefused);
  });

  it('renews with the refresh token and keeps whichever refresh token is current', async () => {
    const bodies: string[] = [];
    const rotating = config(async (_url, init) => {
      bodies.push(init!.body as string);
      return json({ access_token: 'a2', refresh_token: 'r2', expires_in: 1800 });
    });
    const before = Date.now();
    const rotated = await refreshTokens(rotating, current);
    expect(rotated).toMatchObject({ accessToken: 'a2', refreshToken: 'r2', scope: 'monitoring offline_access' });
    expect(rotated.expiresAt).toBeGreaterThanOrEqual(before + 1_800_000);
    expect(rotated.expiresAt).toBeLessThanOrEqual(Date.now() + 1_800_000);
    expect(Object.fromEntries(new URLSearchParams(bodies[0]))).toEqual({ grant_type: 'refresh_token', refresh_token: 'r1', client_id: 'id', client_secret: 'secret' });
    // NinjaOne may not issue a new refresh token each time: then the old one is still the one to use.
    const kept = await refreshTokens(config(async () => json({ access_token: 'a2', expires_in: 3600 })), current);
    expect(kept.refreshToken).toBe('r1');
  });

  it('tells an ended sign-in apart from a NinjaOne outage or a misconfigured server', async () => {
    const outcome = (response: () => Response | Promise<Response>) => refreshTokens(config(async () => response()), current).catch((error: Error) => error);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    // Over for good: the technician was removed, or revoked this server. Only NinjaOne saying so ends a sign-in.
    expect(await outcome(() => json({ error: 'invalid_grant' }, 400))).toBeInstanceOf(SignInRefused);
    expect(error).not.toHaveBeenCalled();
    // Worth another try, with the sign-in left alone: an outage...
    for (const response of [() => json({}, 500), () => json({}, 429), () => json({ ok: true })]) {
      const temporary = await outcome(response);
      expect(temporary).toBeInstanceOf(UpstreamError);
      expect(temporary).not.toBeInstanceOf(SignInRefused);
    }
    const unreachable = await outcome(() => {
      throw new TypeError('fetch failed');
    });
    expect(unreachable).not.toBeInstanceOf(SignInRefused);
    const refusalsLogged = () => error.mock.calls.filter((call) => String(call[0]).includes('ninjaone_refresh_refused')).length;
    expect(refusalsLogged()).toBe(0);
    // ...or something whoever runs the server has to fix, such as a client secret that was replaced in NinjaOne.
    const misconfigured = [
      () => json({ error: 'invalid_client' }, 401),
      () => json({ error: 'unauthorized_client' }, 400),
      () => json({ resultCode: 'FAILURE' }, 401),
      () => new Response('<html>blocked</html>', { status: 403 }),
      () => json({ resultCode: 'FAILURE', errorMessage: 'HTTP 404 Not Found' }, 404),
    ];
    for (const response of misconfigured) {
      const refused = await outcome(response);
      expect(refused).toBeInstanceOf(UpstreamError);
      expect(refused).not.toBeInstanceOf(SignInRefused);
    }
    expect(refusalsLogged()).toBe(misconfigured.length);
    expect(((await outcome(misconfigured[0]!)) as Error).message).toMatch(/NINJAONE_CLIENT_SECRET/);
    error.mockRestore();
  });

  it('never puts a token, a code or the client secret in an error', async () => {
    const secrets = ['secret', 'the-code', 'verifier', 'r1', 'leaked-token'];
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    // NinjaOne's own description of what went wrong may quote what it was sent, so it is not passed on.
    const quoting = (status: number, code: string) => async () =>
      json({ error: code, error_description: 'Invalid: the-code verifier r1 secret', access_token: 'leaked-token', refresh_token: 'leaked-token' }, status);
    const errors = [
      await exchangeCode(config(quoting(400, 'invalid_grant')), { code: 'the-code', redirectUri: REDIRECT, codeVerifier: 'verifier', scope: 'monitoring' }).catch((error: Error) => error),
      await exchangeCode(config(quoting(503, 'the-code')), { code: 'the-code', redirectUri: REDIRECT, codeVerifier: 'verifier', scope: 'monitoring' }).catch((error: Error) => error),
      await refreshTokens(config(quoting(400, 'invalid_grant')), current).catch((error: Error) => error),
      await refreshTokens(config(quoting(401, 'invalid_client')), current).catch((error: Error) => error),
      await refreshTokens(config(quoting(503, 'server_error')), current).catch((error: Error) => error),
    ];
    for (const error of errors) {
      expect(error).toBeInstanceOf(UpstreamError);
      // "secret" is also an ordinary word in the setting's name, which is not the secret itself.
      const message = (error as Error).message.replaceAll('NINJAONE_CLIENT_SECRET', '');
      for (const value of secrets) expect(message).not.toContain(value);
    }
    expect(logged).toHaveBeenCalled();
    for (const call of logged.mock.calls) for (const value of secrets) expect(String(call[0])).not.toContain(value);
    logged.mockRestore();
  });
});
