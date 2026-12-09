/** The few HTML pages this Worker serves. No scripts; everything dynamic is escaped. */
import type { ConsentDescription } from '@cloudflare/workers-oauth-provider';
import type { Config } from './config.ts';
import { escapeHtml, pageHeaders } from './security.ts';
import { ACCESS_DESCRIPTIONS, type Access } from './types.ts';

const STYLE = `
:root { color-scheme: light dark; --bg: #f6f7f9; --card: #fff; --text: #16181d; --muted: #5d6470; --line: #d9dde3; --accent: #0b6bcb; --accent-text: #fff; --warn-bg: #fff4d6; --warn-text: #6b4a00; --err-bg: #fde8e8; --err-text: #8f1d1d; }
@media (prefers-color-scheme: dark) { :root { --bg: #111317; --card: #1a1d23; --text: #eceef2; --muted: #a0a7b4; --line: #2f343d; --accent: #4c9bf0; --accent-text: #08111c; --warn-bg: #3a2f10; --warn-text: #f3d27a; --err-bg: #3d1717; --err-text: #f5b5b5; } }
* { box-sizing: border-box; }
body { margin: 0; padding: 32px 16px; background: var(--bg); color: var(--text); font: 16px/1.5 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
main { max-width: 520px; margin: 0 auto; background: var(--card); border: 1px solid var(--line); border-radius: 12px; padding: 28px; }
h1 { margin: 0 0 4px; font-size: 22px; line-height: 1.25; }
p { margin: 12px 0; }
.muted { color: var(--muted); font-size: 14px; }
.note { border-radius: 8px; padding: 10px 12px; font-size: 14px; margin: 14px 0; }
.warn { background: var(--warn-bg); color: var(--warn-text); }
.error { background: var(--err-bg); color: var(--err-text); }
fieldset { border: 1px solid var(--line); border-radius: 8px; padding: 6px 14px 10px; margin: 18px 0; }
legend { padding: 0 6px; font-weight: 600; font-size: 14px; }
label.access { display: flex; gap: 10px; align-items: flex-start; padding: 8px 0; }
label.access + label.access { border-top: 1px solid var(--line); }
label.access input { margin-top: 5px; }
label.access strong { display: block; }
label.access span { color: var(--muted); font-size: 14px; }
.actions { display: flex; gap: 10px; margin-top: 20px; }
button { font: inherit; padding: 10px 18px; border-radius: 8px; border: 1px solid var(--line); background: transparent; color: inherit; cursor: pointer; }
button.primary { background: var(--accent); border-color: var(--accent); color: var(--accent-text); font-weight: 600; }
code { font: 14px ui-monospace, SFMono-Regular, Menlo, monospace; overflow-wrap: anywhere; }
ul { padding-left: 20px; }
`;

function page(title: string, body: string, status = 200, headers?: Headers): Response {
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${escapeHtml(title)}</title>
<style>${STYLE}</style>
</head>
<body><main>${body}</main></body>
</html>`;
  return new Response(html, { status, headers: pageHeaders(headers) });
}

export function landingPage(origin: string, redirectUri: string): Response {
  return page(
    'NinjaOne MCP server',
    `<h1>NinjaOne MCP server</h1>
<p>This server is running. Add it to your MCP client with this address:</p>
<p><code>${escapeHtml(origin)}/mcp</code></p>
<p class="muted">Your client will open a sign-in page that takes you to NinjaOne. You sign in there with your own NinjaOne account, and the client works within what that account may do.</p>
<p class="muted">Setting this server up? Its NinjaOne API application needs this redirect URI:</p>
<p><code>${escapeHtml(redirectUri)}</code></p>`,
  );
}

export function messagePage(title: string, message: string, status: number, headers?: Headers): Response {
  return page(title, `<h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p>`, status, headers);
}

export function misconfiguredResponse(request: Request, problems: string[]): Response {
  if ((request.headers.get('Accept') ?? '').includes('text/html')) {
    return page(
      'Setup is not finished',
      `<h1>Setup is not finished</h1>
<p>This server refuses to run until these are fixed:</p>
<ul>${problems.map((problem) => `<li>${escapeHtml(problem)}</li>`).join('')}</ul>
<p class="muted">Set them in the Cloudflare dashboard under Workers &amp; Pages &rarr; this Worker &rarr; Settings &rarr; Variables and Secrets, or fix permissions.json and deploy again.</p>`,
      503,
    );
  }
  return Response.json({ error: 'server_misconfigured', problems }, { status: 503, headers: { 'Cache-Control': 'no-store' } });
}

export interface ConsentPageOptions {
  details: ConsentDescription;
  handle: string;
  /** The original authorization query, so a failed attempt can start again cleanly. */
  returnQuery: string;
  config: Config;
  notice?: 'no_access';
  headers: Headers;
}

export function consentPage({ details, handle, returnQuery, config, notice, headers }: ConsentPageOptions): Response {
  const name = escapeHtml(details.clientName);
  const offered = config.permissions.accessInUse;
  const counts = new Map<Access, number>();
  for (const entry of config.permissions.tools.values()) {
    if (entry.enabled) counts.set(entry.tool.access, (counts.get(entry.tool.access) ?? 0) + 1);
  }
  // Tick what the client asked for; if it asked for nothing in particular, start with read only.
  const requested = offered.filter((access) => details.scope.includes(access));
  const ticked = requested.length ? requested : offered.filter((access) => access === 'read');

  const origin = details.clientDomain
    ? `Published by <strong>${escapeHtml(details.clientDomain)}</strong>.`
    : 'This app registered itself, so its name is not verified.';
  const notices: Record<NonNullable<ConsentPageOptions['notice']>, string> = {
    no_access: 'Choose at least one kind of access.',
  };

  const choices = offered
    .map((access) => {
      const total = counts.get(access) ?? 0;
      return `<label class="access"><input type="checkbox" name="scope" value="${access}"${ticked.includes(access) ? ' checked' : ''}>
<div><strong>${access} <span>&middot; ${total} tool${total === 1 ? '' : 's'}</span></strong><span>${escapeHtml(ACCESS_DESCRIPTIONS[access])}</span></div></label>`;
    })
    .join('\n');

  const body = `<h1>Connect ${name} to NinjaOne?</h1>
<p class="muted">${origin} Access will be sent to <strong>${escapeHtml(details.redirectHost)}</strong>.</p>
${details.redirectIsLoopback ? '<p class="note warn"><strong>This sends access to an app on your computer.</strong> Continue only if you just started connecting from it.</p>' : ''}
${notice ? `<p class="note error" role="alert">${notices[notice]}</p>` : ''}
${
  offered.length
    ? ''
    : '<p class="note warn">This server\'s permissions.json does not enable any tools, so there is nothing to grant.</p>'
}
<form method="post" action="/authorize" autocomplete="off">
<input type="hidden" name="handle" value="${escapeHtml(handle)}">
<input type="hidden" name="return" value="${escapeHtml(returnQuery)}">
<fieldset><legend>What ${name} may do</legend>
${choices}
</fieldset>
<p class="muted">Only what this server's permissions.json enables is offered here${config.permissions.readOnly ? ', and READ_ONLY is on' : ''}. You can grant less, never more.</p>
<p>Next you sign in to NinjaOne with your own account. ${name} then works as you: it can reach only what your NinjaOne role allows, within the access ticked above. Continue only if you started connecting it yourself.</p>
<div class="actions">
<button class="primary" type="submit" name="decision" value="approve">Continue to NinjaOne</button>
<button type="submit" name="decision" value="deny">Cancel</button>
</div>
</form>`;
  return page(`Connect ${details.clientName} to NinjaOne`, body, notice ? 400 : 200, headers);
}
