/**
 * Worker entry point.
 *
 *   /mcp               the MCP endpoint: a bearer token is required (OAuth sign-in or the access key)
 *   /authorize         the sign-in page an MCP client opens in the operator's browser
 *   /oauth/*, /.well-known/*   OAuth plumbing, served by @cloudflare/workers-oauth-provider
 *   /                  a page that says where to point an MCP client
 */
import { getOAuthApi, OAuthError, OAuthProvider, type OAuthHelpers, type OAuthProviderOptions, type OAuthResourceAuth } from '@cloudflare/workers-oauth-provider';
import { handleAuthorize, isRateLimited, type SignInProps } from './auth.ts';
import { getConfig, type Config, type Env } from './config.ts';
import { handleMcp, type Grant } from './mcp.ts';
import { landingPage, messagePage, misconfiguredResponse } from './pages.ts';
import { keyFingerprint, sameSecret } from './security.ts';
import { ACCESS_CLASSES } from './types.ts';

type Props = SignInProps | { via: 'access-key' } | undefined;

const fingerprints = new WeakMap<Config, Promise<string>>();
function currentKeyFingerprint(config: Config): Promise<string> {
  let fingerprint = fingerprints.get(config);
  if (!fingerprint) {
    fingerprint = keyFingerprint(config.accessKey);
    fingerprints.set(config, fingerprint);
  }
  return fingerprint;
}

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

    let grant: Grant;
    if (props?.via === 'access-key') {
      // The key holder is the operator: everything the manifest enables.
      grant = { access: [...ACCESS_CLASSES], via: 'access-key', client: 'access-key' };
    } else if (props?.via === 'oauth' && auth) {
      if (props.key !== (await currentKeyFingerprint(config))) {
        // MCP_ACCESS_KEY changed since this client signed in: end the sign-in for good.
        const [userId, grantId] = auth.token.split(':');
        if (userId && grantId) ctx.waitUntil(site.helpers(env).revokeGrant(grantId, userId).catch(() => undefined));
        return unauthorized(resource, 'The server access key has changed. Sign in again.');
      }
      grant = { access: ACCESS_CLASSES.filter((access) => auth.scope.includes(access)), via: 'oauth', client: props.client };
    } else {
      return unauthorized(resource, 'Token not recognised.');
    }
    return handleMcp(request, config, grant);
  }

  async function serveEverythingElse(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/authorize') return handleAuthorize(request, env, configOrThrow(env), site.helpers(env));
    if (url.pathname === '/' && (request.method === 'GET' || request.method === 'HEAD')) return landingPage(origin);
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
    accessTokenTTL: 60 * 60,
    refreshTokenTTL: 30 * 24 * 60 * 60,

    // The access key itself also works as a bearer token, for clients and scripts that cannot open a browser.
    async resolveExternalToken({ token, env }) {
      const result = getConfig(env);
      if (!result.ok || !(await sameSecret(token, result.config.accessKey))) return null;
      return { props: { via: 'access-key' }, audience: resource };
    },

    // Runs when a sign-in is turned into tokens and at every refresh.
    async tokenExchangeCallback({ props, env }) {
      const stored = props as Props;
      if (stored?.via !== 'oauth' || stored.key !== (await currentKeyFingerprint(configOrThrow(env)))) {
        throw new OAuthError('invalid_grant', { description: 'The server access key has changed. Sign in again.' });
      }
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
