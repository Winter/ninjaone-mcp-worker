/**
 * The sign-in page. An MCP client sends the operator's browser here; the
 * operator proves they hold the server's access key and picks which access
 * classes this one client gets. The OAuth library keeps the request, binds the
 * form to the browser that opened it and issues the tokens.
 */
import { AuthorizationError, CimdFetchError, type OAuthHelpers } from '@cloudflare/workers-oauth-provider';
import type { Config, Env } from './config.ts';
import { consentPage, messagePage } from './pages.ts';
import { keyFingerprint, sameSecret } from './security.ts';

/** What a sign-in stores with its tokens. Only this file writes it. */
export interface SignInProps {
  via: 'oauth';
  /** Fingerprint of the access key used to sign in: a changed key invalidates the sign-in. */
  key: string;
  client: string;
}

const NOTICES = ['bad_key', 'no_access'] as const;
type Notice = (typeof NOTICES)[number];
const MAX_RETURN_QUERY = 8192;

/**
 * Best-effort throttle for the endpoints that need no credentials. Cloudflare
 * counts per location, so treat it as a brake, not a guarantee: the access
 * key's length is what makes guessing hopeless.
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

  // Check the key before spending the one-time handle, so a typo costs nothing but a retry.
  if (!(await sameSecret(field('access_key'), config.accessKey))) {
    logSignIn({ outcome: 'bad_key' });
    return retry(request, field('return'), 'bad_key');
  }
  // The operator can grant less than the manifest allows, never more.
  const ticked = form.getAll('scope');
  const scope = config.permissions.accessInUse.filter((access) => ticked.includes(access));
  if (!scope.length) return retry(request, field('return'), 'no_access');

  const approved = await oauth.approveConsent(request, handle, { scope });
  let client = approved.request.clientId;
  try {
    const name = (await oauth.lookupClient(approved.request.clientId))?.clientName;
    if (name) client = name.replace(/[^\x20-\x7e]/g, '?').slice(0, 80);
  } catch (error) {
    if (!(error instanceof CimdFetchError)) throw error;
  }

  const props: SignInProps = { via: 'oauth', key: await keyFingerprint(config.accessKey), client };
  const { redirectTo } = await oauth.completeAuthorization({
    request: approved.request, // from the library's storage, not from the form
    userId: 'operator',
    metadata: { client, access: scope },
    scope,
    props,
  });
  logSignIn({ outcome: 'approved', client, clientId: approved.request.clientId, access: scope });
  approved.headers.set('Location', redirectTo);
  approved.headers.set('Cache-Control', 'no-store');
  return new Response(null, { status: 302, headers: approved.headers });
}

export async function handleAuthorize(request: Request, env: Env, config: Config, oauth: OAuthHelpers): Promise<Response> {
  try {
    if (request.method === 'GET') return await showConsent(request, env, config, oauth);
    if (request.method === 'POST') return await submitConsent(request, env, config, oauth);
    return new Response(null, { status: 405, headers: { Allow: 'GET, POST' } });
  } catch (error) {
    // A refused request is shown here, never bounced to the client's redirect address: anyone can
    // register a client, and this server should not become a link that forwards to their site.
    if (error instanceof AuthorizationError) {
      return messagePage('This sign-in link cannot be used', `${error.description} Start connecting again from your MCP client.`, 400);
    }
    if (error instanceof CimdFetchError) {
      console.warn(JSON.stringify({ event: 'client_metadata_failed', detail: error.detail }));
      return messagePage('This app could not be verified', 'Its published details could not be read. Try again, or use a different MCP client.', 400);
    }
    throw error;
  }
}
