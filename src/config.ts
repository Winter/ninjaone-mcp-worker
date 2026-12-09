/**
 * Reads and validates the Worker's settings. Anything missing or malformed is
 * reported as a problem, and the Worker refuses to serve until it is fixed:
 * it is never "open by accident".
 */
import manifestJson from '../permissions.json' with { type: 'json' };
import { catalog } from './catalog.ts';
import { ManifestError, resolvePermissions, type Permissions } from './permissions.ts';

export interface Env {
  NINJAONE_BASE_URL?: string;
  NINJAONE_CLIENT_ID?: string;
  NINJAONE_CLIENT_SECRET?: string;
  NINJAONE_SCOPES?: string;
  NINJAONE_ALLOW_CUSTOM_HOST?: string | boolean;
  MCP_ACCESS_KEY?: string;
  READ_ONLY?: string | boolean;
  MAX_RESPONSE_CHARS?: string | number;
  TOOL_MODE?: string;
  OAUTH_KV: KVNamespace;
  RATE_LIMITER?: { limit(options: { key: string }): Promise<{ success: boolean }> };
}

export interface Config {
  baseUrl: string;
  clientId: string;
  clientSecret: string;
  scopes: string;
  accessKey: string;
  maxResponseChars: number;
  /** compact: three tools (find, describe, call). full: every enabled tool listed individually. */
  toolMode: 'compact' | 'full';
  permissions: Permissions;
  /** Test seam: replaces the platform's fetch for calls to NinjaOne. */
  fetch?: (input: string, init?: RequestInit) => Promise<Response>;
}

export const MIN_ACCESS_KEY_LENGTH = 32;
const DEFAULT_MAX_RESPONSE_CHARS = 100_000;

// Hosts NinjaOne serves its API from. A branded portal address needs
// NINJAONE_ALLOW_CUSTOM_HOST=true, so a typo can't send the client secret elsewhere.
const NINJAONE_HOST_SUFFIXES = ['.ninjarmm.com', '.ninjaone.com', '.rmmservice.com', '.rmmservice.eu', '.rmmservice.ca', '.rmmservice.com.au'];

const PLACEHOLDER = /^(change[-_ ]?me|your[-_ ]|<|replace|example|xxx)/i;

function parseFlag(value: unknown, name: string, problems: string[]): boolean {
  if (value === undefined || value === null || value === '' || value === false) return false;
  if (value === true) return true;
  const text = String(value).trim().toLowerCase();
  if (['true', '1', 'yes', 'on'].includes(text)) return true;
  if (['false', '0', 'no', 'off'].includes(text)) return false;
  problems.push(`${name} must be true or false`);
  return true; // Unreachable in practice: any problem stops the Worker from serving.
}

function secret(value: unknown, name: string, problems: string[]): string {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) problems.push(`${name} is not set`);
  else if (PLACEHOLDER.test(text)) problems.push(`${name} still has its placeholder value`);
  return text;
}

export type ConfigResult = { ok: true; config: Config } | { ok: false; problems: string[] };

export function loadConfig(env: Env): ConfigResult {
  const problems: string[] = [];

  let baseUrl = '';
  const rawBase = typeof env.NINJAONE_BASE_URL === 'string' ? env.NINJAONE_BASE_URL.trim() : '';
  if (!rawBase) {
    problems.push('NINJAONE_BASE_URL is not set (for example https://app.ninjarmm.com)');
  } else {
    const allowCustomHost = parseFlag(env.NINJAONE_ALLOW_CUSTOM_HOST, 'NINJAONE_ALLOW_CUSTOM_HOST', problems);
    let url: URL | undefined;
    try {
      url = new URL(rawBase);
    } catch {
      problems.push('NINJAONE_BASE_URL is not a valid URL');
    }
    if (url) {
      const host = url.hostname.toLowerCase();
      // Plain http is accepted for one case only: a stand-in NinjaOne on this machine while developing.
      const localStandIn = allowCustomHost && url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(host);
      if (url.protocol !== 'https:' && !localStandIn) problems.push('NINJAONE_BASE_URL must start with https://');
      else if (url.username || url.password || url.search || url.hash || (url.pathname !== '/' && url.pathname !== '')) {
        problems.push('NINJAONE_BASE_URL must be just the address, e.g. https://eu.ninjarmm.com');
      } else if (!allowCustomHost && !NINJAONE_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))) {
        problems.push(
          'NINJAONE_BASE_URL is not a NinjaOne address (such as https://app.ninjarmm.com). If it is your branded portal, set NINJAONE_ALLOW_CUSTOM_HOST to true',
        );
      } else {
        baseUrl = url.origin;
      }
    }
  }

  const clientId = secret(env.NINJAONE_CLIENT_ID, 'NINJAONE_CLIENT_ID', problems);
  const clientSecret = secret(env.NINJAONE_CLIENT_SECRET, 'NINJAONE_CLIENT_SECRET', problems);
  const accessKey = secret(env.MCP_ACCESS_KEY, 'MCP_ACCESS_KEY', problems);
  if (accessKey && !PLACEHOLDER.test(accessKey)) {
    if (accessKey.length < MIN_ACCESS_KEY_LENGTH) {
      problems.push(`MCP_ACCESS_KEY must be at least ${MIN_ACCESS_KEY_LENGTH} characters; generate one with "openssl rand -hex 32"`);
    } else if (/[\s:]/.test(accessKey)) {
      problems.push('MCP_ACCESS_KEY must not contain spaces or colons; generate one with "openssl rand -hex 32"');
    } else if (new Set(accessKey).size < 8) {
      problems.push('MCP_ACCESS_KEY is too repetitive to be a secret; generate one with "openssl rand -hex 32"');
    }
  }
  if (!env.OAUTH_KV) problems.push('the OAUTH_KV KV namespace binding is missing (see wrangler.jsonc)');

  const readOnly = parseFlag(env.READ_ONLY, 'READ_ONLY', problems);

  let maxResponseChars = DEFAULT_MAX_RESPONSE_CHARS;
  if (env.MAX_RESPONSE_CHARS !== undefined && env.MAX_RESPONSE_CHARS !== '') {
    const parsed = Number(env.MAX_RESPONSE_CHARS);
    if (!Number.isInteger(parsed) || parsed < 1000 || parsed > 2_000_000) {
      problems.push('MAX_RESPONSE_CHARS must be a whole number between 1000 and 2000000');
    } else {
      maxResponseChars = parsed;
    }
  }

  const rawMode = typeof env.TOOL_MODE === 'string' ? env.TOOL_MODE.trim().toLowerCase() : '';
  if (rawMode && rawMode !== 'compact' && rawMode !== 'full') problems.push('TOOL_MODE must be compact or full');
  const toolMode = rawMode === 'full' ? 'full' : 'compact';

  let permissions: Permissions | undefined;
  try {
    permissions = resolvePermissions(manifestJson, catalog.tools, { readOnly });
  } catch (error) {
    if (!(error instanceof ManifestError)) throw error;
    problems.push(...error.problems.map((problem) => `permissions.json: ${problem}`));
  }

  let scopes = typeof env.NINJAONE_SCOPES === 'string' ? env.NINJAONE_SCOPES.trim().split(/[\s,]+/).filter(Boolean).join(' ') : '';
  if (scopes && !/^[a-z]+( [a-z]+)*$/.test(scopes)) {
    problems.push('NINJAONE_SCOPES must be a space-separated list such as "monitoring management"');
  }
  if (!scopes && permissions) {
    // Only ask NinjaOne for the right to change things when a tool that changes things is on.
    scopes = permissions.accessInUse.some((access) => access !== 'read') ? 'monitoring management' : 'monitoring';
  }

  if (problems.length || !permissions) return { ok: false, problems };
  return { ok: true, config: { baseUrl, clientId, clientSecret, scopes, accessKey, maxResponseChars, toolMode, permissions } };
}

// Settings cannot change within an isolate's lifetime, so they are parsed once per `env` object.
const cache = new WeakMap<object, ConfigResult>();

export function getConfig(env: Env): ConfigResult {
  let result = cache.get(env);
  if (!result) {
    result = loadConfig(env);
    cache.set(env, result);
  }
  return result;
}
