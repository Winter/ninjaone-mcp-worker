/**
 * Sign-in. An MCP client sends the technician's browser to /authorize, which
 * shows what is asking and lets them pick the access classes it gets.
 * Approving sends the browser on to NinjaOne, where the technician signs in
 * with their own account. NinjaOne sends it back to /callback, and the tokens
 * NinjaOne issues there are kept with the sign-in, so every call runs as that
 * technician. The OAuth library keeps the request between the steps, binds
 * each step to the browser that started it and issues this server's own
 * tokens to the client.
 */
import { AuthorizationError, authorizationErrorRedirect, CimdFetchError, type OAuthHelpers } from '@cloudflare/workers-oauth-provider';
import type { Config, Env } from './config.ts';
import { authorizeUrl, exchangeCode, scopesFor, SignInRefused, UpstreamError, type NinjaTokens } from './ninjaone.ts';
import { consentPage, messagePage } from './pages.ts';
import { pkcePair } from './security.ts';

/** What a sign-in stores with its tokens, encrypted by the OAuth library. Only this file creates it. */
export interface SignInProps {
  via: 'ninjaone';
  /** Random label for this sign-in in the audit trail. NinjaOne's API has no way to ask who the technician is. */
  id: string;
  client: string;
  /** The NinjaOne application the tokens belong to: a sign-in ends when the server is pointed at another. */
  app: string;
  ninja: NinjaTokens;
}

/** Kept by the OAuth library while the browser is away at NinjaOne. Never sent there. */
interface PendingSignIn {
  verifier: string;
  ninjaScope: string;
}

const NOTICES = ['no_access'] as const;
type Notice = (typeof NOTICES)[number];
const MAX_RETURN_QUERY = 8192;

/** Names the NinjaOne application this server signs technicians in with. */
export function appId(config: Config): string {
  return `${config.baseUrl}|${config.clientId}`;
}

/** This server's callback address, which must be saved on the NinjaOne API application as a redirect URI. */
export function callbackUrl(origin: string): string {
  return `${origin}/callback`;
}

/**
 * Best-effort throttle for the endpoints that need no credentials. Cloudflare
 * counts per location, so treat it as a brake, not a guarantee.
 */
export async function isRateLimited(env: Env, bucket: string, request: Request): Promise<boolean> {
  if (!env.RATE_LIMITER) return false;
  const ip = request.headers.get('CF-Connecting-IP') ?? 'unknown';
  const { success } = await env.RATE_LIMITER.limit({ key: `${bucket}:${ip}` });
  return !success;
}

function logSignIn(record: Record<string, unknown>): void {
  console.log(JSON.stringify({ event: 'sign_in', ...record }));
}

function tooMany(): Response {
  const response = messagePage('Too many attempts', 'Wait a minute, then start connecting again from your MCP client.', 429);
  response.headers.set('Retry-After', '60');
  return response;
}

/** Sends the browser back to a fresh copy of the sign-in page. Only ever points at this server's own /authorize. */
function retry(request: Request, returnQuery: string, notice: Notice): Response {
  const target = new URL('/authorize', request.url);
  target.search = returnQuery.slice(0, MAX_RETURN_QUERY);
  target.searchParams.set('notice', notice);
  return new Response(null, { status: 303, headers: { Location: target.pathname + target.search, 'Cache-Control': 'no-store' } });
}

async function showConsent(request: Request, env: Env, config: Config, oauth: OAuthHelpers): Promise<Response> {
  if (await isRateLimited(env, 'consent-view', request)) return tooMany();

  // "notice" is ours, not part of the OAuth request: take it off before the library sees the URL.
  const url = new URL(request.url);
  const raw = url.searchParams.get('notice');
  const notice = NOTICES.find((candidate) => candidate === raw);
  url.searchParams.delete('notice');

  const authRequest = await oauth.parseAuthRequest(new Request(url, request));
  const details = await oauth.describeConsent(authRequest); // before beginConsent: a failed lookup leaves nothing stored
  const consent = await oauth.beginConsent(authRequest);
  return consentPage({ details, handle: consent.handle, returnQuery: url.search.replace(/^\?/, ''), config, notice, headers: consent.headers });
}

async function submitConsent(request: Request, env: Env, config: Config, oauth: OAuthHelpers): Promise<Response> {
  if (await isRateLimited(env, 'consent-submit', request)) return tooMany();

  const form = await request.formData();
  const field = (name: string): string => {
    const value = form.get(name);
    return typeof value === 'string' ? value : '';
  };
  const handle = field('handle');

  if (field('decision') !== 'approve') {
    const denied = await oauth.denyConsent(request, handle);
    logSignIn({ outcome: 'cancelled', client: denied.request.clientId });
    return new Response(null, { status: 302, headers: denied.headers });
  }

  // The technician can grant less than the manifest allows, never more.
  const ticked = form.getAll('scope');
  const scope = config.permissions.accessInUse.filter((access) => ticked.includes(access));
  if (!scope.length) return retry(request, field('return'), 'no_access');

  // Only now, with this client approved in this browser, does anything go to NinjaOne.
  const approved = await oauth.approveConsent(request, handle, { scope });
  const { verifier, challenge } = await pkcePair();
  const pending: PendingSignIn = { verifier, ninjaScope: scopesFor(config, scope) };
  const upstream = await oauth.beginUpstream(approved.request, { data: pending, headers: approved.headers });
  const origin = new URL(request.url).origin;
  upstream.headers.set('Location', authorizeUrl(config, { redirectUri: callbackUrl(origin), scope: pending.ninjaScope, state: upstream.state, codeChallenge: challenge }));
  return new Response(null, { status: 302, headers: upstream.headers });
}

async function finishSignIn(request: Request, env: Env, config: Config, oauth: OAuthHelpers): Promise<Response> {
  if (await isRateLimited(env, 'callback', request)) return tooMany();

  // The request the technician approved, recovered from storage: refused unless this is the browser that approved it, and only once.
  const resumed = await oauth.finishUpstream<PendingSignIn>(request);
  const url = new URL(request.url);
  const code = url.searchParams.get('code');
  if (url.searchParams.has('error') || !code) {
    logSignIn({ outcome: 'refused_at_ninjaone', client: resumed.request.clientId });
    resumed.headers.set('Location', authorizationErrorRedirect(resumed.request, 'access_denied', 'The NinjaOne sign-in was cancelled or refused.'));
    return new Response(null, { status: 302, headers: resumed.headers });
  }

  let ninja: NinjaTokens;
  try {
    ninja = await exchangeCode(config, { code, redirectUri: callbackUrl(url.origin), codeVerifier: resumed.data.verifier, scope: resumed.data.ninjaScope });
  } catch (error) {
    if (!(error instanceof UpstreamError)) throw error;
    // Shown here, where the person who can act on it is looking, rather than passed to the client as a bare error code.
    logSignIn({ outcome: error instanceof SignInRefused ? 'refused_by_ninjaone' : 'ninjaone_unavailable', client: resumed.request.clientId });
    return messagePage('The NinjaOne sign-in did not finish', `${error.message} Then start connecting again from your MCP client.`, 502, resumed.headers);
  }

  let client = resumed.request.clientId;
  try {
    const name = (await oauth.lookupClient(resumed.request.clientId))?.clientName;
    if (name) client = name.replace(/[^\x20-\x7e]/g, '?').slice(0, 80);
  } catch (error) {
    if (!(error instanceof CimdFetchError)) throw error;
  }

  // Checked when the form was approved; checked again in case the manifest changed while the browser was at NinjaOne.
  const scope = config.permissions.accessInUse.filter((access) => resumed.request.scope.includes(access));
  const id = crypto.randomUUID();
  const props: SignInProps = { via: 'ninjaone', id, client, app: appId(config), ninja };
  const { redirectTo } = await oauth.completeAuthorization({
    request: resumed.request, // from the library's storage, not from the callback's address
    userId: id,
    metadata: { client, access: scope },
    scope,
    props,
  });
  logSignIn({ outcome: 'approved', signIn: id, client, clientId: resumed.request.clientId, access: scope, ninjaScope: ninja.scope });
  resumed.headers.set('Location', redirectTo);
  return new Response(null, { status: 302, headers: resumed.headers });
}

/** Runs one step of the sign-in and shows its expected failures on a page of this server's own. */
async function guarded(step: () => Promise<Response>): Promise<Response> {
  try {
    return await step();
  } catch (error) {
    // A refused request is shown here, never bounced to the client's redirect address: anyone can
    // register a client, and this server should not become a link that forwards to their site.
    if (error instanceof AuthorizationError) {
      return messagePage('This sign-in link cannot be used', `${error.description.replace(/\.$/, '')}. Start connecting again from your MCP client.`, 400);
    }
    if (error instanceof CimdFetchError) {
      console.warn(JSON.stringify({ event: 'client_metadata_failed', detail: error.detail }));
      return messagePage('This app could not be verified', 'Its published details could not be read. Try again, or use a different MCP client.', 400);
    }
    throw error;
  }
}

export function handleAuthorize(request: Request, env: Env, config: Config, oauth: OAuthHelpers): Promise<Response> {
  return guarded(async () => {
    if (request.method === 'GET') return showConsent(request, env, config, oauth);
    if (request.method === 'POST') return submitConsent(request, env, config, oauth);
    return new Response(null, { status: 405, headers: { Allow: 'GET, POST' } });
  });
}

/** Where NinjaOne sends the browser once the technician has signed in there. */
export function handleCallback(request: Request, env: Env, config: Config, oauth: OAuthHelpers): Promise<Response> {
  return guarded(async () => {
    if (request.method !== 'GET') return new Response(null, { status: 405, headers: { Allow: 'GET' } });
    return finishSignIn(request, env, config, oauth);
  });
}
