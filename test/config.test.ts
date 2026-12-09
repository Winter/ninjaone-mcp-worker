import { describe, expect, it } from 'vitest';
import { loadConfig, type Env } from '../src/config.ts';
import { escapeHtml, pkcePair } from '../src/security.ts';

const good = (overrides: Partial<Record<keyof Env, unknown>> = {}): Env =>
  ({
    NINJAONE_BASE_URL: 'https://eu.ninjarmm.com',
    NINJAONE_CLIENT_ID: 'abc123',
    NINJAONE_CLIENT_SECRET: 'def456',
    OAUTH_KV: {},
    ...overrides,
  }) as unknown as Env;

function problems(overrides: Partial<Record<keyof Env, unknown>>): string {
  const result = loadConfig(good(overrides));
  return result.ok ? '' : result.problems.join('\n');
}

describe('loadConfig', () => {
  it('accepts a complete setup, with no shared key and no fixed NinjaOne scopes', () => {
    const result = loadConfig(good());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.config.baseUrl).toBe('https://eu.ninjarmm.com');
    expect(result.config.scopes).toBeUndefined();
    expect(result.config.toolMode).toBe('compact');
    const full = loadConfig(good({ TOOL_MODE: 'Full' }));
    expect(full.ok && full.config.toolMode).toBe('full');
    expect(result.config.permissions.accessInUse).toEqual(['read']);
  });

  it.each([
    ['NINJAONE_BASE_URL', undefined, 'NINJAONE_BASE_URL is not set'],
    ['NINJAONE_BASE_URL', 'http://app.ninjarmm.com', 'https://'],
    ['NINJAONE_BASE_URL', 'https://app.ninjarmm.com/v2', 'just the address'],
    ['NINJAONE_BASE_URL', 'https://user:pw@app.ninjarmm.com', 'just the address'],
    ['NINJAONE_BASE_URL', 'https://app.ninjarmm.com.evil.example', 'not a NinjaOne address'],
    ['NINJAONE_BASE_URL', 'https://evilninjarmm.com', 'not a NinjaOne address'],
    ['NINJAONE_BASE_URL', 'http://localhost:9000', 'https://'],
    ['NINJAONE_CLIENT_ID', '', 'NINJAONE_CLIENT_ID is not set'],
    ['NINJAONE_CLIENT_SECRET', undefined, 'NINJAONE_CLIENT_SECRET is not set'],
    ['NINJAONE_CLIENT_SECRET', 'your-client-secret', 'placeholder'],
    ['NINJAONE_CLIENT_ID', 'your-ninjaone-client-id', 'placeholder'],
    ['OAUTH_KV', undefined, 'OAUTH_KV'],
    ['READ_ONLY', 'maybe', 'READ_ONLY must be true or false'],
    ['MAX_RESPONSE_CHARS', '12', 'MAX_RESPONSE_CHARS'],
    ['NINJAONE_SCOPES', 'monitoring; DROP', 'NINJAONE_SCOPES'],
    ['TOOL_MODE', 'tiny', 'TOOL_MODE must be compact or full'],
  ] as const)('refuses to run when %s is %j', (name, value, expected) => {
    expect(problems({ [name]: value })).toContain(expected);
  });

  it('never repeats a secret in a problem message', () => {
    const text = problems({ NINJAONE_CLIENT_SECRET: 'your-secret-value-here', READ_ONLY: 'x' });
    expect(text).toContain('NINJAONE_CLIENT_SECRET');
    expect(text).not.toContain('your-secret-value-here');
    // Values are never echoed, whatever field they were pasted into.
    const pasted = problems({ READ_ONLY: 'pasted-secret', NINJAONE_BASE_URL: 'https://pasted-secret.example', NINJAONE_ALLOW_CUSTOM_HOST: 'pasted-secret' });
    expect(pasted).not.toContain('pasted-secret');
  });

  it('accepts a branded portal or a local stand-in only with the opt-in', () => {
    expect(loadConfig(good({ NINJAONE_BASE_URL: 'https://rmm.example.com', NINJAONE_ALLOW_CUSTOM_HOST: 'true' })).ok).toBe(true);
    expect(loadConfig(good({ NINJAONE_BASE_URL: 'http://127.0.0.1:9000', NINJAONE_ALLOW_CUSTOM_HOST: 'true' })).ok).toBe(true);
    expect(loadConfig(good({ NINJAONE_BASE_URL: 'http://rmm.example.com', NINJAONE_ALLOW_CUSTOM_HOST: 'true' })).ok).toBe(false);
  });

  it('READ_ONLY and NINJAONE_SCOPES are honoured', () => {
    const readOnly = loadConfig(good({ READ_ONLY: 'true' }));
    expect(readOnly.ok && readOnly.config.permissions.readOnly).toBe(true);
    const scoped = loadConfig(good({ NINJAONE_SCOPES: 'monitoring, management  control' }));
    expect(scoped.ok && scoped.config.scopes).toBe('monitoring management control');
    // offline_access is always asked for, so naming it changes nothing.
    const offline = loadConfig(good({ NINJAONE_SCOPES: 'monitoring offline_access' }));
    expect(offline.ok && offline.config.scopes).toBe('monitoring');
  });

  it('no longer needs, or reads, a shared access key', () => {
    expect(loadConfig({ ...good(), MCP_ACCESS_KEY: 'short' } as Env).ok).toBe(true);
  });
});

describe('security helpers', () => {
  it('makes a fresh PKCE secret each time, with the challenge NinjaOne can check it against', async () => {
    const first = await pkcePair();
    const second = await pkcePair();
    expect(first.verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(first.challenge).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(second.verifier).not.toBe(first.verifier);
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(first.verifier)));
    expect(first.challenge).toBe(Buffer.from(digest).toString('base64url'));
  });

  it('escapes everything that could leave an HTML attribute or element', () => {
    expect(escapeHtml(`<img src=x onerror="a('b')">&\``)).not.toMatch(/[<>"'`]|&(?!#\d+;)/);
  });
});
