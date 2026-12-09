/**
 * Talks to the NinjaOne Public API: gets tokens with the client credentials
 * grant, turns a tool call into exactly one HTTP request to the endpoint that
 * tool is bound to, and shapes the answer.
 */
import type { Config } from './config.ts';
import type { CatalogTool, JsonSchema, MultipartField } from './types.ts';

const REQUEST_TIMEOUT_MS = 25_000;
const MAX_RESPONSE_BYTES = 6 * 1024 * 1024;
const MAX_DOWNLOAD_BYTES = 1024 * 1024;
const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** A problem with the arguments of a call. Safe to show to the caller. */
export class ArgumentError extends Error {}

/** NinjaOne could not be reached or would not issue a token. Safe to show to the caller. */
export class UpstreamError extends Error {}

export interface ApiResult {
  ok: boolean;
  status: number;
  /** Text to hand back to the model. */
  text: string;
  /** Set for downloads: the file itself. */
  blob?: { base64: string; mimeType: string };
}

// --- tokens ---------------------------------------------------------------

interface CachedToken {
  token: string;
  expiresAt: number;
}

// Tokens live in memory only: per isolate, never in KV, never in logs.
const tokens = new Map<string, CachedToken | Promise<CachedToken>>();

function tokenKey(config: Config): string {
  return `${config.baseUrl}|${config.clientId}|${config.scopes}`;
}

interface TokenReply {
  status: number;
  ok: boolean;
  /** The JSON NinjaOne answered with, or undefined when it was not JSON. */
  payload: any;
}

/** One POST to NinjaOne's token endpoint, as this server's API application. */
async function postToken(config: Config, fetcher: FetchLike, form: Record<string, string>): Promise<TokenReply> {
  const body = new URLSearchParams({ ...form, client_id: config.clientId, client_secret: config.clientSecret });
  let response: Response;
  try {
    response = await fetcher(`${config.baseUrl}/ws/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: body.toString(),
      // Never follow a redirect with the client secret in hand. (Workers has no redirect: 'error'.)
      redirect: 'manual',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    throw new UpstreamError(`Could not reach NinjaOne at ${config.baseUrl} to sign in (${describeFailure(error)}).`);
  }
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel().catch(() => {});
    throw new UpstreamError(
      `NinjaOne at ${config.baseUrl} answered the sign-in with a redirect (HTTP ${response.status}), which this server does not follow. Check that NINJAONE_BASE_URL is your region's address.`,
    );
  }
  const text = await readText(response, 64 * 1024);
  let payload: any;
  try {
    payload = JSON.parse(text.text);
  } catch {
    payload = undefined;
  }
  return { status: response.status, ok: response.ok && typeof payload?.access_token === 'string', payload };
}

/** What NinjaOne said went wrong, for an error message: its status and, when it gave one, its reason. Never a token. */
function refusal(reply: TokenReply): string {
  const reason = [reply.payload?.error, reply.payload?.error_description].filter((part) => typeof part === 'string').join(': ');
  return `HTTP ${reply.status}${reason ? `, ${reason.slice(0, 200)}` : ''}`;
}

function lifetimeMs(payload: any): number {
  const seconds = Number(payload?.expires_in);
  return (Number.isFinite(seconds) && seconds > 0 ? seconds : 3600) * 1000;
}

async function requestToken(config: Config, fetcher: FetchLike): Promise<CachedToken> {
  const reply = await postToken(config, fetcher, { grant_type: 'client_credentials', scope: config.scopes });
  if (!reply.ok) {
    throw new UpstreamError(
      `NinjaOne refused to issue an API token (${refusal(reply)}). ` +
        `Check NINJAONE_CLIENT_ID and NINJAONE_CLIENT_SECRET, that NINJAONE_BASE_URL is your region, and that the ` +
        `NinjaOne API application allows the Client Credentials grant with the scopes: ${config.scopes}.`,
    );
  }
  // Renew a minute early so a token never expires mid-request.
  return { token: reply.payload.access_token, expiresAt: Date.now() + Math.max(30_000, lifetimeMs(reply.payload) - 60_000) };
}

async function getToken(config: Config, fetcher: FetchLike): Promise<string> {
  const key = tokenKey(config);
  const cached = tokens.get(key);
  if (cached instanceof Promise) return (await cached).token;
  if (cached && cached.expiresAt > Date.now()) return cached.token;
  const pending = requestToken(config, fetcher);
  tokens.set(key, pending);
  try {
    const fresh = await pending;
    tokens.set(key, fresh);
    return fresh.token;
  } catch (error) {
    tokens.delete(key);
    throw error;
  }
}

/** Forgets cached tokens. Used by tests and after NinjaOne rejects a token. */
export function clearTokenCache(): void {
  tokens.clear();
}

// --- signing a technician in ------------------------------------------------

/** One technician's NinjaOne tokens. Kept only with their sign-in, which the OAuth library encrypts. */
export interface NinjaTokens {
  accessToken: string;
  refreshToken: string;
  /** When the access token stops working, in milliseconds since 1970. */
  expiresAt: number;
  /** The NinjaOne scopes the technician approved. */
  scope: string;
}

/** NinjaOne said no to a sign-in or to renewing one: trying the same thing again cannot work. Safe to show to the caller. */
export class SignInRefused extends UpstreamError {}

export interface AuthorizeRequest {
  /** This server's own callback address, exactly as saved on the NinjaOne API application. */
  redirectUri: string;
  scope: string;
  state: string;
  codeChallenge: string;
}

/** Where to send a browser so the technician signs in to NinjaOne and approves this server. */
export function authorizeUrl(config: Config, request: AuthorizeRequest): string {
  const query = {
    response_type: 'code',
    client_id: config.clientId,
    redirect_uri: request.redirectUri,
    scope: request.scope,
    state: request.state,
    code_challenge: request.codeChallenge,
    code_challenge_method: 'S256',
  };
  // Spaces go out as %20, not "+": NinjaOne answers a scope it cannot read with a bare 404.
  return `${config.baseUrl}/ws/oauth/authorize?${Object.entries(query).map(([name, value]) => `${name}=${encodeURIComponent(value)}`).join('&')}`;
}

function tokensFrom(payload: any, refreshToken: string, scope: string): NinjaTokens {
  return {
    accessToken: payload.access_token,
    refreshToken,
    expiresAt: Date.now() + lifetimeMs(payload),
    scope: typeof payload.scope === 'string' && payload.scope.trim() ? payload.scope.trim() : scope,
  };
}

/** NinjaOne is struggling, not refusing: the same request may work in a minute. */
function isTemporary(reply: TokenReply): boolean {
  return reply.status >= 500 || reply.status === 429 || reply.status === 408;
}

/** Turns the code NinjaOne sent to this server's callback into the technician's tokens. */
export async function exchangeCode(config: Config, input: { code: string; redirectUri: string; codeVerifier: string; scope: string }): Promise<NinjaTokens> {
  const reply = await postToken(config, config.fetch ?? fetch, {
    grant_type: 'authorization_code',
    code: input.code,
    redirect_uri: input.redirectUri,
    code_verifier: input.codeVerifier,
  });
  if (!reply.ok) {
    if (isTemporary(reply)) throw new UpstreamError(`NinjaOne could not finish the sign-in (${refusal(reply)}). Try again in a minute.`);
    throw new SignInRefused(
      `NinjaOne refused to finish the sign-in (${refusal(reply)}). Whoever runs this server should check NINJAONE_CLIENT_ID and ` +
        `NINJAONE_CLIENT_SECRET, that NINJAONE_BASE_URL is the right region, and that the NinjaOne API application allows the ` +
        `Authorization Code grant and lists this redirect URI: ${input.redirectUri}`,
    );
  }
  if (typeof reply.payload.refresh_token !== 'string' || !reply.payload.refresh_token) {
    // Without one the sign-in would silently end within the hour.
    throw new SignInRefused(
      'NinjaOne signed you in but gave this server no way to stay signed in. ' +
        'Whoever runs this server should allow the Refresh Token grant on the NinjaOne API application.',
    );
  }
  return tokensFrom(reply.payload, reply.payload.refresh_token, input.scope);
}

/**
 * Swaps a technician's refresh token for a new access token. NinjaOne may hand
 * back a new refresh token as well; if it does not, the current one stays.
 * Throws SignInRefused when the sign-in is over for good (the technician was
 * removed, or revoked this server), UpstreamError when it is worth trying again.
 */
export async function refreshTokens(config: Config, current: NinjaTokens): Promise<NinjaTokens> {
  const reply = await postToken(config, config.fetch ?? fetch, { grant_type: 'refresh_token', refresh_token: current.refreshToken });
  if (reply.ok) {
    const rotated = typeof reply.payload.refresh_token === 'string' && reply.payload.refresh_token ? reply.payload.refresh_token : current.refreshToken;
    return tokensFrom(reply.payload, rotated, current.scope);
  }
  if (reply.payload?.error === 'invalid_client') {
    // The server's own credentials were refused. That is the operator's to fix and says nothing about this technician.
    console.error(JSON.stringify({ event: 'ninjaone_client_refused', status: reply.status }));
    throw new UpstreamError(`NinjaOne refused this server's own credentials (${refusal(reply)}). Whoever runs it should check NINJAONE_CLIENT_ID and NINJAONE_CLIENT_SECRET.`);
  }
  if (isTemporary(reply) || (reply.status >= 200 && reply.status < 300)) {
    throw new UpstreamError(`NinjaOne could not renew the sign-in (${refusal(reply)}). Try again in a minute.`);
  }
  throw new SignInRefused(`NinjaOne would not renew this sign-in (${refusal(reply)}). Sign in again.`);
}

// --- building the request ---------------------------------------------------

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function typeOf(schema: JsonSchema): string | undefined {
  return Array.isArray(schema.type) ? schema.type.find((entry: string) => entry !== 'null') : schema.type;
}

/**
 * Renders one path parameter. This is a security boundary: the value must not
 * be able to change which endpoint is called (think "..", "/" or "?"), because
 * permissions are granted per endpoint.
 */
function pathSegment(name: string, schema: JsonSchema, value: unknown): string {
  if (typeof value !== 'string' && typeof value !== 'number') {
    throw new ArgumentError(`"${name}" must be a ${typeOf(schema) === 'integer' ? 'whole number' : 'string'}.`);
  }
  const text = String(value);
  if (typeOf(schema) === 'integer' || typeOf(schema) === 'number') {
    if (!/^\d{1,18}$/.test(text)) throw new ArgumentError(`"${name}" must be a whole number.`);
    return text;
  }
  if (Array.isArray(schema.enum)) {
    if (!schema.enum.includes(text)) throw new ArgumentError(`"${name}" must be one of: ${schema.enum.join(', ')}.`);
    return encodeURIComponent(text);
  }
  if (schema.format === 'uuid') {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(text)) {
      throw new ArgumentError(`"${name}" must be a UUID.`);
    }
    return text;
  }
  // eslint-disable-next-line no-control-regex
  if (!text || text.length > 256 || /^\.+$/.test(text) || /[/\\\u0000-\u001f\u007f]/.test(text)) {
    throw new ArgumentError(`"${name}" is not a valid value.`);
  }
  return encodeURIComponent(text);
}

function queryValue(name: string, value: unknown): string {
  if (typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) {
    return String(value);
  }
  throw new ArgumentError(`"${name}" must be a string, number or boolean${Array.isArray(value) ? ' (or a list of them)' : ''}.`);
}

interface UploadFile {
  filename: string;
  contentType: string;
  bytes: Uint8Array;
}

function decodeBase64(value: string, where: string): Uint8Array {
  try {
    const binary = atob(value.replace(/\s+/g, ''));
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
    return bytes;
  } catch {
    throw new ArgumentError(`${where}.base64 is not valid base64.`);
  }
}

function readFile(value: unknown, where: string): UploadFile {
  if (!isPlainObject(value)) throw new ArgumentError(`${where} must be an object with "filename" and either "text" or "base64".`);
  const { filename, contentType, text, base64 } = value;
  if (typeof filename !== 'string' || !filename.trim()) throw new ArgumentError(`${where}.filename is required.`);
  if ((typeof text === 'string') === (typeof base64 === 'string')) {
    throw new ArgumentError(`${where} needs exactly one of "text" or "base64".`);
  }
  return {
    // Strip anything that could break out of the Content-Disposition header.
    // eslint-disable-next-line no-control-regex
    filename: filename.replace(/[\u0000-\u001f\u007f"\\/]/g, '_').slice(0, 200),
    contentType: typeof contentType === 'string' && /^[\w.+-]+\/[\w.+-]+$/.test(contentType) ? contentType : 'application/octet-stream',
    bytes: typeof text === 'string' ? new TextEncoder().encode(text) : decodeBase64(base64 as string, where),
  };
}

function buildMultipart(fields: MultipartField[], body: Record<string, unknown>): { body: Uint8Array; contentType: string } {
  const boundary = `----ninjaone-mcp-worker-${crypto.randomUUID()}`;
  const encoder = new TextEncoder();
  const chunks: Uint8Array[] = [];
  const add = (headers: string[], content: Uint8Array) => {
    chunks.push(encoder.encode(`--${boundary}\r\n${headers.join('\r\n')}\r\n\r\n`), content, encoder.encode('\r\n'));
  };
  for (const field of fields) {
    const value = body[field.name];
    if (value === undefined || value === null) {
      if (field.required) throw new ArgumentError(`body.${field.name} is required.`);
      continue;
    }
    const disposition = `Content-Disposition: form-data; name="${field.name}"`;
    if (field.kind === 'json') {
      add([disposition, 'Content-Type: application/json'], encoder.encode(JSON.stringify(value)));
    } else if (field.kind === 'text') {
      add([disposition], encoder.encode(queryValue(`body.${field.name}`, value)));
    } else {
      const list = field.kind === 'files' ? value : [value];
      if (!Array.isArray(list)) throw new ArgumentError(`body.${field.name} must be a list of files.`);
      list.forEach((entry, index) => {
        const file = readFile(entry, `body.${field.name}${field.kind === 'files' ? `[${index}]` : ''}`);
        add([`${disposition}; filename="${file.filename}"`, `Content-Type: ${file.contentType}`], file.bytes);
      });
    }
  }
  chunks.push(encoder.encode(`--${boundary}--\r\n`));
  const size = chunks.reduce((total, chunk) => total + chunk.length, 0);
  if (size > MAX_UPLOAD_BYTES) throw new ArgumentError(`Uploads are limited to ${MAX_UPLOAD_BYTES / 1024 / 1024} MB per call.`);
  const merged = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.length;
  }
  return { body: merged, contentType: `multipart/form-data; boundary=${boundary}` };
}

export interface BuiltRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string | Uint8Array;
}

/** Turns validated tool arguments into the one HTTP request this tool may make. */
export function buildRequest(baseUrl: string, tool: CatalogTool, args: Record<string, unknown>): BuiltRequest {
  const known = new Set([...tool.params.map((param) => param.name), ...(tool.body ? ['body'] : [])]);
  const unknown = Object.keys(args).filter((key) => !known.has(key));
  if (unknown.length) {
    throw new ArgumentError(`Unknown argument${unknown.length > 1 ? 's' : ''}: ${unknown.join(', ')}. This tool accepts: ${[...known].join(', ') || 'no arguments'}.`);
  }

  let path = tool.path;
  const query = new URLSearchParams();
  for (const param of tool.params) {
    const value = args[param.name];
    if (value === undefined || value === null) {
      if (param.required) throw new ArgumentError(`"${param.name}" is required.`);
      continue;
    }
    if (param.in === 'path') {
      path = path.replace(`{${param.name}}`, pathSegment(param.name, param.schema, value));
    } else if (Array.isArray(value)) {
      for (const entry of value) query.append(param.name, queryValue(param.name, entry));
    } else {
      query.append(param.name, queryValue(param.name, value));
    }
  }
  if (/[{}]/.test(path)) throw new ArgumentError('A path parameter is missing.');

  const headers: Record<string, string> = { Accept: tool.response === 'binary' ? '*/*' : 'application/json' };
  let body: string | Uint8Array | undefined;
  if (tool.body) {
    const value = args.body;
    if (value === undefined || value === null) {
      if (tool.body.required) throw new ArgumentError('"body" is required.');
    } else if (tool.body.kind === 'json') {
      if (typeof value !== 'object') throw new ArgumentError('"body" must be a JSON object or array.');
      body = JSON.stringify(value);
      headers['Content-Type'] = 'application/json';
    } else {
      if (!isPlainObject(value)) throw new ArgumentError('"body" must be an object.');
      const extra = Object.keys(value).filter((key) => !tool.body || tool.body.kind !== 'multipart' || !tool.body.fields.some((field) => field.name === key));
      if (extra.length) throw new ArgumentError(`Unknown body field${extra.length > 1 ? 's' : ''}: ${extra.join(', ')}.`);
      const multipart = buildMultipart(tool.body.fields, value);
      body = multipart.body;
      headers['Content-Type'] = multipart.contentType;
    }
  }

  const search = query.toString();
  const url = `${baseUrl}${path}${search ? `?${search}` : ''}`;
  // Belt and braces: after URL normalisation the request must still be for this tool's endpoint.
  const parsed = new URL(url);
  if (parsed.origin !== baseUrl || parsed.pathname !== path) throw new ArgumentError('The arguments do not form a valid request.');
  return { url, method: tool.method, headers, body };
}

// --- reading the response ---------------------------------------------------

function describeFailure(error: unknown): string {
  if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) return 'timed out';
  // The detail goes to the operator's logs; the caller only learns that it failed.
  console.error(JSON.stringify({ event: 'upstream_failure', message: error instanceof Error ? error.message : String(error) }));
  return 'network error';
}

async function readBytes(response: Response, limit: number): Promise<{ bytes: Uint8Array; truncated: boolean }> {
  if (!response.body) return { bytes: new Uint8Array(), truncated: false };
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let truncated = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (size + value.length > limit) {
      chunks.push(value.subarray(0, limit - size));
      size = limit;
      truncated = true;
      await reader.cancel().catch(() => {});
      break;
    }
    chunks.push(value);
    size += value.length;
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return { bytes, truncated };
}

async function readText(response: Response, limit: number): Promise<{ text: string; truncated: boolean }> {
  const { bytes, truncated } = await readBytes(response, limit);
  return { text: new TextDecoder().decode(bytes), truncated };
}

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return btoa(binary);
}

const NARROW_HINT = 'Ask for less: use pageSize, cursor/after, a device filter (df) or more specific arguments.';

/** Fits a response into the character budget, keeping JSON valid where it can. */
export function fitToBudget(raw: string, truncatedUpstream: boolean, maxChars: number): string {
  if (!truncatedUpstream) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = undefined;
    }
    if (parsed !== undefined) {
      const compact = JSON.stringify(parsed);
      if (compact.length <= maxChars) return compact;
      if (Array.isArray(parsed)) {
        const kept: string[] = [];
        let used = 2;
        for (const item of parsed) {
          const text = JSON.stringify(item);
          if (used + text.length + 1 > maxChars) break;
          kept.push(text);
          used += text.length + 1;
        }
        return (
          `[${kept.join(',')}]\n\n[Truncated: showing the first ${kept.length} of ${parsed.length} items ` +
          `because the full response is ${compact.length} characters. ${NARROW_HINT}]`
        );
      }
      raw = compact;
    }
  }
  if (raw.length <= maxChars && !truncatedUpstream) return raw;
  return `${raw.slice(0, maxChars)}\n\n[Truncated: the response was cut off and is not complete JSON. ${NARROW_HINT}]`;
}

function errorHint(status: number, tool: CatalogTool, config: Config): string {
  if (status === 401) return ' NinjaOne rejected the API token.';
  if (status === 403) {
    return (
      ` NinjaOne refused this call. The NinjaOne API application may lack a scope it needs` +
      (tool.method === 'GET' ? '' : ' (changing data needs "management")') +
      `; this server currently requests: ${config.scopes}.`
    );
  }
  if (status === 404) return ' Nothing was found at that address: check the IDs.';
  if (status === 429) return ' NinjaOne is rate limiting requests: wait before retrying.';
  return '';
}

/** Makes the NinjaOne call for one tool. Throws ArgumentError for bad arguments, UpstreamError when NinjaOne is unreachable. */
export async function callNinjaOne(config: Config, tool: CatalogTool, args: Record<string, unknown>): Promise<ApiResult> {
  const request = buildRequest(config.baseUrl, tool, args);
  // Held in a local so the platform's fetch is never called as a method of `config`.
  const fetcher: FetchLike = config.fetch ?? fetch;

  const send = async (): Promise<Response> => {
    const token = await getToken(config, fetcher);
    try {
      return await fetcher(request.url, {
        method: request.method,
        headers: { ...request.headers, Authorization: `Bearer ${token}` },
        body: request.body,
        // Never follow a redirect: the token must only ever go to the configured NinjaOne host.
        redirect: 'manual',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (error) {
      throw new UpstreamError(`The request to NinjaOne failed (${describeFailure(error)}).`);
    }
  };

  let response = await send();
  if (response.status === 401) {
    // The cached token may have been revoked; get a new one and try exactly once more.
    await response.body?.cancel().catch(() => {});
    tokens.delete(tokenKey(config));
    response = await send();
  }

  const status = response.status;
  if (status >= 300 && status < 400) {
    await response.body?.cancel().catch(() => {});
    return { ok: false, status, text: `NinjaOne answered with a redirect (HTTP ${status}), which this server does not follow. Check NINJAONE_BASE_URL.` };
  }
  const ok = response.ok;
  const mimeType = (response.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
  const textual = !mimeType || mimeType.includes('json') || mimeType.startsWith('text/') || mimeType.includes('xml');

  if (ok && !textual) {
    const { bytes, truncated } = await readBytes(response, MAX_DOWNLOAD_BYTES);
    if (truncated) {
      return { ok: false, status, text: `The file is larger than ${MAX_DOWNLOAD_BYTES / 1024 / 1024} MB, which is more than this server will return.` };
    }
    return { ok: true, status, text: `Downloaded ${bytes.length} bytes (${mimeType}).`, blob: { base64: toBase64(bytes), mimeType } };
  }

  const { text, truncated } = await readText(response, MAX_RESPONSE_BYTES);
  if (!ok) {
    const detail = fitToBudget(text, truncated, 2000);
    return { ok: false, status, text: `NinjaOne returned HTTP ${status}.${errorHint(status, tool, config)}${detail ? `\n${detail}` : ''}` };
  }
  if (!text.trim()) return { ok: true, status, text: `Done (HTTP ${status}, no content).` };
  return { ok: true, status, text: fitToBudget(text, truncated, config.maxResponseChars) };
}
