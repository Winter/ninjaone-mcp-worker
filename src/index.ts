/**
 * Worker entry point.
 *
 *   /mcp               the MCP endpoint: a bearer token from a sign-in is required
 *   /authorize         the sign-in page an MCP client opens in the technician's browser
 *   /callback          where NinjaOne sends the browser back once the technician has signed in there
 *   /oauth/*, /.well-known/*   OAuth plumbing, served by @cloudflare/workers-oauth-provider
 *   /                  a page that says where to point an MCP client
 */
import { getOAuthApi, OAuthError, OAuthProvider, type OAuthHelpers, type OAuthProviderOptions, type OAuthResourceAuth } from '@cloudflare/workers-oauth-provider';
import { appId, callbackUrl, handleAuthorize, handleCallback, isRateLimited, type SignInProps } from './auth.ts';
import { getConfig, type Config, type Env } from './config.ts';
import { handleMcp, type Grant } from './mcp.ts';
import { refreshTokens, SignInRefused, UpstreamError } from './ninjaone.ts';
import { landingPage, messagePage, misconfiguredResponse } from './pages.ts';
import { ACCESS_CLASSES } from './types.ts';

/** Whatever a token's sign-in stored. Anything but SignInProps is from an older version of this server and is refused. */
type Props = SignInProps | { via?: undefined } | undefined;

/**
 * A technician's NinjaOne token is renewed once it has less than this left: half the hour it lasts.
 * A client that renews early is handed a token ending when the NinjaOne one does, so the threshold
 * has to be well above any client's notice, or that client would come straight back for another.
 */
const RENEW_WITHIN_MS = 30 * 60_000;
/** A token of this server's stops working this long before the NinjaOne token it stands for. */
const EXPIRY_MARGIN_SECONDS = 60;
const ACCESS_TOKEN_TTL_SECONDS = 60 * 60;

function configOrThrow(env: Env): Config {
  const result = getConfig(env);
  if (!result.ok) throw new Error('configuration is invalid'); // The outer handler already refuses to serve in this state.
  return result.config;
}

function unauthorized(resource: string, description: string): Response {
  const metadata = new URL(resource);
  metadata.pathname = `/.well-known/oauth-protected-resource${metadata.pathname}`;
  return Response.json(
    { error: 'invalid_token', error_description: description },
    {
      status: 401,
      headers: {
        'WWW-Authenticate': `Bearer realm="OAuth", error="invalid_token", error_description="${description}", resource_metadata="${metadata.href}"`,
        'Cache-Control': 'no-store',
      },
    },
  );
}

/** One OAuth setup per address this Worker is reached at; the address is not known before the first deploy. */
interface Site {
  provider: OAuthProvider<Env>;
  helpers(env: Env): OAuthHelpers;
}

function buildSite(origin: string): Site {
  const resource = `${origin}/mcp`;

  async function serveMcp(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname !== '/mcp') return new Response(null, { status: 404 });
    const config = configOrThrow(env);
    const props = ctx.props as Props;
    const auth = (ctx as ExecutionContext & { auth?: OAuthResourceAuth }).auth;

    if (props?.via !== 'ninjaone' || !auth) return unauthorized(resource, 'Token not recognised. Sign in again.');
    if (props.app !== appId(config)) {
      // The server now signs in with a different NinjaOne application: this sign-in can never be renewed, so end it.
      const [userId, grantId] = auth.token.split(':');
      if (userId && grantId) ctx.waitUntil(site.helpers(env).revokeGrant(grantId, userId).catch(() => undefined));
      return unauthorized(resource, 'The server signs in with a different NinjaOne application now. Sign in again.');
    }
    // Cannot normally happen, because this server's token ends first. Answering 401 makes the client renew.
    if (props.ninja.expiresAt <= Date.now()) return unauthorized(resource, 'The NinjaOne sign-in needs renewing.');

    const grant: Grant = {
      access: ACCESS_CLASSES.filter((access) => auth.scope.includes(access)),
      client: props.client,
      signIn: props.id,
      ninja: { accessToken: props.ninja.accessToken, scope: props.ninja.scope },
    };
    return handleMcp(request, config, grant);
  }

  async function serveEverythingElse(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/authorize') return handleAuthorize(request, env, configOrThrow(env), site.helpers(env));
    if (url.pathname === '/callback') return handleCallback(request, env, configOrThrow(env), site.helpers(env));
    if (url.pathname === '/' && (request.method === 'GET' || request.method === 'HEAD')) return landingPage(origin, callbackUrl(origin));
    return messagePage('Not found', 'There is nothing at this address.', 404);
  }

  const options: OAuthProviderOptions<Env> = {
    apiRoute: '/mcp',
    apiHandler: { fetch: serveMcp as ExportedHandlerFetchHandler<Env> },
    defaultHandler: { fetch: serveEverythingElse as ExportedHandlerFetchHandler<Env> },
    authorizeEndpoint: '/authorize',
    tokenEndpoint: '/oauth/token',
    clientRegistrationEndpoint: '/oauth/register',
    scopesSupported: [...ACCESS_CLASSES],
    resourceMetadata: { resource, authorization_servers: [origin], resource_name: 'NinjaOne MCP server' },
    clientIdMetadataDocumentEnabled: true,
    accessTokenTTL: ACCESS_TOKEN_TTL_SECONDS,
    refreshTokenTTL: 30 * 24 * 60 * 60,

    // Runs when a sign-in is turned into tokens and at every refresh. Each token this server issues carries the
    // technician's current NinjaOne token and ends before it does, so the client comes back here in time to renew both.
    async tokenExchangeCallback({ props, env }) {
      const config = configOrThrow(env);
      const stored = props as Props;
      if (stored?.via !== 'ninjaone') throw new OAuthError('invalid_grant', { description: 'This sign-in is from an earlier version of this server. Sign in again.' });
      if (stored.app !== appId(config)) {
        throw new OAuthError('invalid_grant', { description: 'The server signs in with a different NinjaOne application now. Sign in again.' });
      }
      let ninja = stored.ninja;
      if (ninja.expiresAt - Date.now() < RENEW_WITHIN_MS) {
        try {
          ninja = await refreshTokens(config, ninja);
        } catch (error) {
          // NinjaOne ended the sign-in (the technician was removed, or revoked this server): invalid_grant also revokes it here.
          if (error instanceof SignInRefused) throw new OAuthError('invalid_grant', { description: error.message });
          // Anything else may pass, or is for whoever runs the server to fix: leave the sign-in alone so the client can try again.
          if (error instanceof UpstreamError) throw new OAuthError('temporarily_unavailable', { description: error.message, statusCode: 503 });
          throw error;
        }
      }
      const remaining = Math.floor((ninja.expiresAt - Date.now()) / 1000) - EXPIRY_MARGIN_SECONDS;
      return {
        // Kept with the sign-in, so a refresh token NinjaOne replaced is not lost.
        newProps: { ...stored, ninja } satisfies SignInProps,
        accessTokenTTL: Math.min(ACCESS_TOKEN_TTL_SECONDS, Math.max(60, remaining)),
      };
    },

    onError({ code, status, internal }) {
      if (status >= 500) console.error(JSON.stringify({ event: 'oauth_error', code, status, category: internal.category, reason: internal.reason }));
    },
  };

  let cached: { env: Env; helpers: OAuthHelpers } | undefined;
  const site: Site = {
    provider: new OAuthProvider<Env>(options),
    helpers(env) {
      if (cached?.env !== env) cached = { env, helpers: getOAuthApi(options, env) };
      return cached.helpers;
    },
  };
  return site;
}

const sites = new Map<string, Site>();
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const result = getConfig(env);
    if (!result.ok) {
      console.error(JSON.stringify({ event: 'misconfigured', problems: result.problems }));
      return misconfiguredResponse(request, result.problems);
    }

    const url = new URL(request.url);
    if (url.protocol !== 'https:' && !LOOPBACK.has(url.hostname)) {
      return messagePage('HTTPS is required', 'Use the https:// address of this server.', 400);
    }
    if (url.pathname === '/oauth/register' && request.method === 'POST' && (await isRateLimited(env, 'register', request))) {
      return Response.json(
        { error: 'temporarily_unavailable', error_description: 'Too many registrations. Try again in a minute.' },
        { status: 429, headers: { 'Retry-After': '60' } },
      );
    }

    let site = sites.get(url.origin);
    if (!site) {
      if (sites.size >= 8) sites.clear();
      site = buildSite(url.origin);
      sites.set(url.origin, site);
    }
    return site.provider.fetch(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
