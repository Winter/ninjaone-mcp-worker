<p align="center">
  <img src=".github/assets/banner.png" alt="NinjaOne MCP Worker: a circuit-board chip with traces running out to connected endpoints" width="100%">
</p>

<p align="center">
  <strong>Your NinjaOne account, for AI assistants, on your terms.</strong><br>
  A community MCP server for the NinjaOne API, running on your own Cloudflare Worker with deny-by-default permissions.
</p>

<p align="center">
  <a href="#deploy">Deploy</a> ·
  <a href="#connect-a-client">Connect</a> ·
  <a href="#how-the-assistant-sees-the-tools">Tools</a> ·
  <a href="#permissions">Permissions</a> ·
  <a href="#security">Security</a> ·
  <a href="#settings">Settings</a> ·
  <a href="#development">Development</a> ·
  <a href="#status-and-limits">Status</a> ·
  <a href="#ai-disclosure">AI disclosure</a>
</p>

---

- **Every API operation**: 315 tools, one per NinjaOne API v2 operation, generated from NinjaOne's OpenAPI document. See [docs/TOOLS.md](docs/TOOLS.md).
- **Small footprint**: the assistant gets three tools (find, describe, call), about 2 KiB in all, and looks up the rest as it needs them.
- **Off unless you turn it on**: the shipped `permissions.json` enables 78 read-only tools. Nothing that changes NinjaOne runs until you allow it.
- **Everyone signs in as themselves**: each technician connects with their own NinjaOne account, so an assistant reaches only what that technician's NinjaOne role allows. There is no shared password.
- **Your own Cloudflare account**: deploy with one click. NinjaOne secrets and tokens never leave the Worker.
- **Fails closed**: a missing secret or invalid policy stops the server instead of running it open.

> [!NOTE]
> Not affiliated with or endorsed by NinjaOne. This is version 0.1. The tools were built from the API document. Read [Status and limits](#status-and-limits) before relying on it.

## How it works

An MCP client (Claude, Cursor, VS Code and others) connects to your Worker,
which sends the technician to NinjaOne to sign in with their own account. From
then on the Worker makes every call with that technician's NinjaOne token, so
NinjaOne applies their role: the organizations and devices they may see, and
what they may do with them. The Worker has no NinjaOne access of its own.

On top of that, the Worker reads one file, `permissions.json`, to decide which
NinjaOne tools an assistant may use at all. On every call it checks the tool
and its arguments against that policy, builds the one request the tool is
allowed to make, and sends it to NinjaOne.

Hiding a tool from the assistant is only a convenience. The real control is
the check that runs on every call.

## Deploy

<!-- The repository must be public for the button to work. -->
[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/winter/ninjaone-mcp-worker)

### 1. Create a NinjaOne API application

In NinjaOne, go to **Administration → Apps → API → Client App IDs → Add**:

| Setting | Value |
|---|---|
| Application platform | **Web** |
| Redirect URIs | `https://<your-worker>/callback`. If you do not know the Worker's address yet, enter `https://localhost/callback` and correct it in step 3. |
| Scopes | **Monitoring**. Add **Management** only if you plan to enable tools that change things. |
| Allowed grant types | **Authorization Code** and **Refresh Token** |

Save, then copy the client ID and client secret. NinjaOne shows the secret only once.

### 2. Click the button and fill in the form

| Field | Value |
|---|---|
| `NINJAONE_BASE_URL` | The address you sign in to NinjaOne at: `https://app.ninjarmm.com`, `https://eu.ninjarmm.com`, `https://oc.ninjarmm.com`, `https://ca.ninjarmm.com` or `https://us2.ninjarmm.com` |
| `NINJAONE_CLIENT_ID` | From step 1 |
| `NINJAONE_CLIENT_SECRET` | From step 1 |
| `READ_ONLY` | Leave `false`, or set `true` to block every change whatever `permissions.json` says |
| `TOOL_MODE` | Leave `compact` |

Cloudflare copies this repository into your GitHub or GitLab account, creates
the storage the server needs, and deploys it. When it finishes, open the
Worker's address. The page either tells you where to point your MCP client or
lists the settings that are still missing.

### 3. Tell NinjaOne where your Worker is

The Worker's page also shows the redirect URI it needs:
`https://<your-worker>/callback`. In NinjaOne, open the API application from
step 1 and check that exact address is one of its redirect URIs. If you put
the Worker on a custom domain later, add that domain's `/callback` address as
well.

> [!TIP]
> NinjaOne can answer a sign-in request it does not accept with a bare
> `404 Not Found` instead of an explanation. If you see one, compare the API
> application's redirect URIs, scopes and grant types with step 1.

<details>
<summary><strong>Prefer to deploy from your own machine?</strong></summary>

```bash
npm install
npx wrangler secret put NINJAONE_CLIENT_ID
npx wrangler secret put NINJAONE_CLIENT_SECRET
npm run deploy
```

</details>

## Connect a client

Your server's MCP address is `https://<your-worker>/mcp`. Clients find the
sign-in on their own, and it is the same for all of them:

1. The client opens a page on your Worker. It names the client and shows where access will be sent. Tick the [access classes](#access-classes) to grant.
2. Choose **Continue to NinjaOne** and sign in with your own NinjaOne account.
3. NinjaOne sends you back to the Worker, and the client is connected.

The client then works as you. It gets the access classes you ticked, never
more than `permissions.json` enables, and only what your NinjaOne role allows.
A sign-in lasts 30 days. Anyone who can sign in to your NinjaOne account and
approve the API application can connect, each within their own role.

### Claude

1. Go to [claude.ai/plugins](https://claude.ai/plugins), choose **Add**, then **Custom connector**.
2. Enter `https://<your-worker>/mcp` and choose **Continue**.
3. Leave the sign-in method as **OAuth**, which Claude detects, and choose **Add**.
4. Complete the sign-in that opens.

### Claude Code

```bash
claude mcp add --transport http ninjaone https://<your-worker>/mcp
```

### ChatGPT

1. In ChatGPT on the web, go to [chatgpt.com/plugins](https://chatgpt.com/plugins), choose **+**, then **Add custom MCP server**.
2. Enter a name, such as `NinjaOne`, and under **Connection** enter `https://<your-worker>/mcp`.
3. Choose **OAuth** for authentication.
4. Tick **I understand and want to continue**, then choose **Create as a plugin**.
5. Complete the sign-in that opens.

To use it, type `@` in a new chat and pick the plugin. In a workspace, admins
can publish it to everyone from the Admin Console.

### Codex

```bash
codex mcp add ninjaone --url https://<your-worker>/mcp
codex mcp login ninjaone
```

<details>
<summary><strong>Prefer to edit <code>~/.codex/config.toml</code>?</strong></summary>

```toml
[mcp_servers.ninjaone]
url = "https://<your-worker>/mcp"
```

Then run `codex mcp login ninjaone` to sign in.

</details>

### Other clients

Cursor, VS Code and most other clients take the MCP address as a remote HTTP
server and start the sign-in on their own. A script or a client that cannot
open a browser cannot connect: every connection is a technician's own
sign-in.

### Check the connection

Ask the assistant what it can do in NinjaOne. It calls `ninjaone_find_tools`,
which reports what this connection may use.

## How the assistant sees the tools

Listing the 78 default tools up front would cost an assistant about 15,000 to
20,000 tokens before it did anything, and all 315 would cost several times
that. So by default the server lists three:

| Tool | What it does |
|---|---|
| `ninjaone_find_tools` | Searches the tools this connection may use, by words, category or access class. With no arguments it gives an overview. |
| `ninjaone_describe_tool` | Returns one tool's full arguments and any limits `permissions.json` puts on it. |
| `ninjaone_call_tool` | Runs a tool by name. |

A typical exchange is one search, then the call. Search results already show
each tool's arguments, so the describe step is needed only for tools with a
request body.

The search copes with loose wording:

- **Other names for things**: "restart a computer" finds `reboot_device`, and "list customers" finds `get_organizations`.
- **Word forms**: "patches", "patching" and "patch" are the same search, and the start of a word is enough.
- **Typos**: "rebot devce" finds `reboot_device`, and the result says how it read the words. Words under five letters are never corrected.

Search only decides what is suggested, never what may be called. Search and
describe show only the tools this connection may use. Tools that are off still
appear in results with the reason, so the assistant can tell you why it cannot
do something.

> [!TIP]
> Set `TOOL_MODE` to `full` to list every enabled tool individually. That
> suits a short manifest and clients that load tool definitions on demand. In
> full mode, the default 78 tools take about 56 KiB of the assistant's
> context, and all 315 take about 325 KiB.

The trade-off of compact mode: your MCP client sees one generic
`ninjaone_call_tool`, so it cannot ask for your approval per NinjaOne tool or
auto-approve only the read-only ones. The server marks that tool read-only
when the connection cannot change anything, and destructive otherwise.

## Permissions

`permissions.json` is the whole policy. Anything it does not mention is off.

```jsonc
{
  "version": 1,
  "categories": {
    "devices": ["read"],              // look up devices, nothing else
    "ticketing": ["read", "write"],   // read tickets, create and update them
    "users": "none",                  // off
    "queries": "all"                  // every access class in this category
  },
  "tools": {
    "get_device_geolocation_history": false,   // off, even though devices allows read
    "reboot_device": {                         // on, with limits on its arguments
      "enabled": true,
      "allowedValues": { "mode": ["NORMAL"] }
    }
  },
  "exposeSecureFieldValues": false
}
```

The real file is plain JSON, so leave out the comments.

### Access classes

Every tool has exactly one access class.

| Class | Meaning | Tools |
|---|---|---:|
| `read` | Look things up. Changes nothing. | 151 |
| `write` | Create and update records. | 111 |
| `delete` | Delete, decommission or remove records. | 27 |
| `execute` | Act on endpoints: run scripts, reboot, install patches, control Windows services, add policy conditions that run scripts. | 11 |
| `admin` | Accounts and access: technicians, end users, roles, device approval, installers, webhooks. | 15 |

### Categories

`activities`, `alerts`, `assets`, `backup`, `billing`, `custom-fields`,
`devices`, `documentation`, `knowledge-base`, `organizations`, `policies`,
`queries`, `scripting`, `system`, `ticketing`, `users`, `vulnerability`,
`webhooks`.

Each category takes `"none"`, `"all"` or a list of access classes. `"*"` sets
a fallback for the categories you do not list. [docs/TOOLS.md](docs/TOOLS.md)
lists every tool with its category and access class.

### Per-tool rules

Entries under `tools` override the tool's category:

| Key | Effect |
|---|---|
| `true` / `false` | Turns one tool on or off. |
| `enabled` | Turns the tool on. Limits alone do not, unless its category already allows it. |
| `allowedValues` | Restricts an argument to a list of values. |
| `forcedValues` | Sets an argument, whatever the assistant sends. |

An argument name is either a parameter name or `body.<field>` for a field in
the request body. A field that NinjaOne's API description does not list is
rejected, so a misspelt rule fails the deploy.

A rule limits only the argument it names, so name every argument that matters.
To allow one script on two devices and nothing else:

```json
"run_device_script": {
  "enabled": true,
  "allowedValues": { "id": [101, 102], "body.type": ["SCRIPT"], "body.id": [5] },
  "forcedValues": { "body.runAs": "system", "body.parameters": "" }
}
```

Once a tool has a rule on its body, the body may contain only fields that
NinjaOne documents. A look-alike such as `runas` cannot ride along next to a
pinned `runAs`.

### What wins

1. `READ_ONLY=true` turns off everything except `read`.
2. An entry under `tools`.
3. The tool's category.
4. `categories."*"`, if present.
5. Otherwise the tool is off.

On top of that, a client gets only the access classes ticked when it signed
in, and NinjaOne applies the technician's own role to every call.

<details>
<summary><strong>Secure custom fields</strong></summary>

`exposeSecureFieldValues: false` forces `showSecureValues=false` on the four
custom field report tools (`query_custom_fields`,
`query_custom_fields_detailed`, `query_scoped_custom_fields` and
`query_scoped_custom_fields_detailed`), so secure values are not sent to the
assistant in clear text.

Other custom field tools return whatever NinjaOne returns to the signed-in
technician, so keep `custom-fields` off unless you need it.

</details>

### Changing the policy

Edit `permissions.json` in your copy of the repository and push. Cloudflare
redeploys. Every deploy checks the file first: an unknown tool, category,
access class or argument name fails the deploy and suggests the nearest match,
so a typo cannot quietly change what is allowed.

```bash
npm run check         # validate permissions.json
npm run permissions   # list every tool, whether it is on, and why
```

Editors that understand JSON Schema autocomplete tool names from
`permissions.schema.json`.

## Security

| Control | How it works |
|---|---|
| Deny by default | Tools, categories and access classes are off until enabled. The check runs on every call. |
| One endpoint per tool | Arguments are validated so they cannot redirect a call to another endpoint, such as an `id` of `../organizations`. Unknown arguments are refused. |
| Each technician's own access | Every call is made with the signed-in technician's NinjaOne token, so NinjaOne applies their role. The Worker has no NinjaOne access of its own, and there is no shared key. |
| Credentials stay in the Worker | The API application's secret is a Cloudflare secret. Each technician's NinjaOne tokens are stored encrypted with their sign-in, under a key only that client's own token unlocks. Neither is given to an MCP client or written to a log. They are sent only to the NinjaOne address you configured, and never follow a redirect. `NINJAONE_BASE_URL` must be an `https` NinjaOne address. |
| Least NinjaOne scope | A sign-in granted only `read` asks NinjaOne for `monitoring`. One granted any class that changes things asks for `monitoring management`. Override with `NINJAONE_SCOPES`, for example to add `control`. |
| Sign-in | OAuth 2.1 with PKCE, from Cloudflare's [workers-oauth-provider](https://github.com/cloudflare/workers-oauth-provider), in front of NinjaOne's own sign-in. The server's tokens are stored as hashes. Each lasts at most an hour and ends before the NinjaOne token behind it. Sign-ins last 30 days. |
| Sign-in page | Shows the client's name and where access will be sent, before anything goes to NinjaOne. It cannot be framed. Its form, and NinjaOne's answer, each work once, in the browser that started the sign-in. |
| Removing access | When NinjaOne stops honouring a technician's tokens, their calls fail and the sign-in ends at its next renewal, at most an hour later. Only NinjaOne refusing that technician's own renewal ends a sign-in: an outage, or a client secret replaced in NinjaOne before the Worker was updated, makes renewals fail until it is put right and signs nobody out. Pointing the server at a different NinjaOne API application signs everyone out. |
| Audit trail | Each tool call writes one line to Workers Logs: tool, client, sign-in, access class, outcome, status and duration. Arguments, results and tokens are never logged. |
| Fails closed | Until a missing secret or invalid `permissions.json` is fixed, the server answers nothing else. Its address lists the wrong settings by name, never by value. |

> [!IMPORTANT]
> The assistant reads text from NinjaOne, such as device names, ticket text and
> notes, and that text may be written to mislead an AI. This is the main reason
> to think before enabling `execute`, `delete` and `admin`.

<details>
<summary><strong>What the server does not protect against</strong></summary>

- **It relies on NinjaOne's roles.** Which organizations and devices a
  technician reaches is decided by NinjaOne, from their role. `permissions.json`
  applies to everyone alike: it has no per-person or per-organization rules.
- **A sign-in someone is talked into.** Anyone can ask your Worker to start a
  sign-in for an app of their own. A technician who approves it and signs in
  to NinjaOne gives that app their access. The sign-in page shows the app's
  name and where access will be sent, so read it before continuing.
- **The audit trail does not name the technician.** NinjaOne's API has no way
  to ask who signed in, so each line carries a sign-in ID and the client's
  name. The sign-in ID first appears in the `sign_in` line written when the
  technician connected.
- **Rate limiting is a brake.** Each sign-in step allows ten attempts a minute
  per visitor, counted per Cloudflare location.

</details>

## Settings

| Name | Kind | Default | Purpose |
|---|---|---|---|
| `NINJAONE_BASE_URL` | variable | required | Your NinjaOne address. |
| `NINJAONE_CLIENT_ID` | secret | required | NinjaOne API application client ID. |
| `NINJAONE_CLIENT_SECRET` | secret | required | NinjaOne API application client secret. |
| `READ_ONLY` | variable | `false` | `true` turns off every tool that is not `read`. |
| `TOOL_MODE` | variable | `compact` | `compact` lists three tools; `full` lists every enabled tool. |
| `NINJAONE_SCOPES` | variable | from each sign-in | NinjaOne scopes every sign-in asks for, separated by spaces. `offline_access` is always added. |
| `NINJAONE_ALLOW_CUSTOM_HOST` | variable | `false` | `true` accepts a branded portal address that is not a NinjaOne domain. |
| `MAX_RESPONSE_CHARS` | variable | `100000` | Longest response passed to the assistant. Longer lists are cut at an item boundary, with a note. |

Variables in `wrangler.jsonc` are applied on every deploy. If you change
`READ_ONLY` or `TOOL_MODE` in the Cloudflare dashboard, change it in
`wrangler.jsonc` too, or the next deploy changes it back.

## Development

```bash
npm install
npm test              # unit tests
npm run test:e2e      # the real Worker, locally, against a stand-in NinjaOne
npm run typecheck
```

`npm run test:e2e` drives the Worker with the official MCP client through the
whole sign-in, with a stand-in NinjaOne playing the technicians.

To run the server yourself, copy `.dev.vars.example` to `.dev.vars`, fill it in, and run:

```bash
npm run dev
```

Signing in to a local server needs its address, `http://localhost:8787/callback`,
among the NinjaOne API application's redirect URIs.

<details>
<summary><strong>When NinjaOne changes its API</strong></summary>

Regenerate the tool catalog and review the diff:

```bash
npm run generate
```

Tool names, categories, access classes and search words come from
`scripts/catalog-rules.ts`. A new operation is classified by its HTTP method
(`GET` is `read`, `DELETE` is `delete`, everything else is `write`) until a
rule there says otherwise, so review new entries before enabling them.

To make a phrase findable, add words to `KEYWORD_RULES` in that file and run
`npm run generate`. `test/search-queries.ts` lists phrases with the tools they
should find. `npm test` fails if fewer than 47 of the 50 tuning phrases, or
fewer than 31 of the 35 held-out phrases, have a right tool in the first five
results.

</details>

<details>
<summary><strong>Where things are</strong></summary>

| Path | What it is |
|---|---|
| `permissions.json` | The policy. |
| `src/generated/catalog.json` | The 315 tools, generated. |
| `src/permissions.ts` | Reads and enforces the policy. |
| `src/ninjaone.ts` | Signs technicians in to NinjaOne, and builds and sends the one request each tool may make. |
| `src/mcp.ts` | The MCP endpoint and the per-call checks. |
| `src/search.ts` | Tool search: keywords, word forms and typo correction. |
| `src/auth.ts`, `src/index.ts` | Sign-in and routing. |

</details>

## Status and limits

- **Access classes are a judgement call.** They were assigned from each
  operation's method and description. Check [docs/TOOLS.md](docs/TOOLS.md) for
  the tools you enable, and open an issue if one is in the wrong class. In
  particular, `write` tools that change which policy or role applies to a
  device (`update_device`, `update_organization_policy_mappings`) indirectly
  change what runs on it.
- **Signing in with NinjaOne accounts is new.** Checked against a live
  NinjaOne account, with an API client: the authorization code sign-in,
  renewal with `offline_access`, and that a technician limited to one
  organization and one kind of device sees only those. The server's own
  sign-in has so far run only against the stand-in NinjaOne in the tests. Not
  checked yet: whether NinjaOne accepts the PKCE values the server sends,
  whether it replaces the refresh token at each renewal (the server copes
  either way), how long a refresh token lasts, how soon NinjaOne stops
  honouring the tokens of a technician you remove, whether it then refuses
  their renewal with the standard `invalid_grant` (if not, their client
  reports a server problem until they reconnect, and their calls fail either
  way), and whether NinjaOne's activity log names the technician.
- **The API document does not say which NinjaOne scope each endpoint needs.**
  A sign-in asks for `monitoring`, or `monitoring management` when it was
  granted a class that changes things. If NinjaOne answers 403 for a tool the
  technician's role allows, add the scope it needs to `NINJAONE_SCOPES` and to
  the API application.
- **Search quality is measured on made-up phrases**, not real conversations.
  All 50 phrases used while choosing the search words, and all 35 set aside
  beforehand, have a right tool in the first five results. If an assistant
  fails to find a tool, the phrase it searched for is worth an issue.
- **Downloads over 1 MB are not returned.**

## AI disclosure

This project was built quickly, with AI coding agents, to solve an immediate
problem. AI wrote most of the code, tests and documentation, including the tool
catalog and the access class given to each tool. 

Treat it accordingly: read [Status and limits](#status-and-limits), check the
access classes in [docs/TOOLS.md](docs/TOOLS.md) for every tool you enable, and
start with the read-only default before allowing anything that changes
NinjaOne.

## Project scope

ninjaone-mcp-worker exposes the NinjaOne API to MCP clients, under a policy
you control, from a Worker you own. Configuration comes from
`permissions.json` and Worker variables and secrets.

It intentionally does not include user accounts or roles of its own
(NinjaOne's are used), a way in for scripts that cannot sign in through a
browser, or a web UI for editing permissions.

## License

MIT. See [LICENSE](LICENSE).
