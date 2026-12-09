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
- **Your own Cloudflare account**: deploy with one click. Your NinjaOne credentials never leave the Worker.
- **Fails closed**: a missing secret, weak key or invalid policy stops the server instead of running it open.

> [!NOTE]
> Not affiliated with or endorsed by NinjaOne. This is version 0.1. The tools were built from the API document. Read [Status and limits](#status-and-limits) before relying on it.

## How it works

An MCP client (Claude, Cursor, VS Code and others) connects to your Worker and
signs in with an access key you choose. The Worker reads one file,
`permissions.json`, to decide which NinjaOne tools that client may use. On
every call it checks the tool and its arguments against that policy, builds
the one request the tool is allowed to make, and sends it to NinjaOne with
credentials stored as Cloudflare secrets.

Hiding a tool from the assistant is only a convenience. The real control is
the check that runs on every call.

## Deploy

<!-- The repository must be public for the button to work. -->
[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/winter/ninjaone-mcp-worker)

### 1. Create a NinjaOne API application

In NinjaOne, go to **Administration → Apps → API → Client App IDs → Add**:

| Setting | Value |
|---|---|
| Application platform | **API Services (machine-to-machine)** |
| Allowed grant types | **Client Credentials** |
| Scopes | **Monitoring**. Add **Management** only if you plan to enable tools that change things. |

Save, then copy the client ID and client secret. NinjaOne shows the secret only once.

### 2. Make an access key

The access key is the password for your MCP server. Use at least 32 random characters:

```bash
openssl rand -hex 32
```

### 3. Click the button and fill in the form

| Field | Value |
|---|---|
| `NINJAONE_BASE_URL` | The address you sign in to NinjaOne at: `https://app.ninjarmm.com`, `https://eu.ninjarmm.com`, `https://oc.ninjarmm.com`, `https://ca.ninjarmm.com` or `https://us2.ninjarmm.com` |
| `NINJAONE_CLIENT_ID` | From step 1 |
| `NINJAONE_CLIENT_SECRET` | From step 1 |
| `MCP_ACCESS_KEY` | From step 2 |
| `READ_ONLY` | Leave `false`, or set `true` to block every change whatever `permissions.json` says |
| `TOOL_MODE` | Leave `compact` |

Cloudflare copies this repository into your GitHub or GitLab account, creates
the storage the server needs, and deploys it. When it finishes, open the
Worker's address. The page either tells you where to point your MCP client or
lists the settings that are still missing.

<details>
<summary><strong>Prefer to deploy from your own machine?</strong></summary>

```bash
npm install
npx wrangler secret put NINJAONE_CLIENT_ID
npx wrangler secret put NINJAONE_CLIENT_SECRET
npx wrangler secret put MCP_ACCESS_KEY
npm run deploy
```

</details>

## Connect a client

Your server's MCP address is `https://<your-worker>/mcp`. A client can sign in
to it in two ways:

| Sign-in | How it works | What the client gets |
|---|---|---|
| **Browser sign-in** | The client opens a page on your Worker. Type the access key, tick the [access classes](#access-classes) to grant, and choose **Allow**. | Only the access classes you ticked, and never more than `permissions.json` enables |
| **Access key** | The client sends the access key as a bearer token. | Everything `permissions.json` enables |

Use the browser sign-in wherever you can. Clients find it on their own, and it
is the only way to give a client less than the full policy. Keep the access
key for scripts and clients that cannot open a browser.

### Claude

1. Go to [claude.ai/plugins](https://claude.ai/plugins), choose **Add**, then **Custom connector**.
2. Enter `https://<your-worker>/mcp` and choose **Continue**.
3. Leave the sign-in method as **OAuth**, which Claude detects, and choose **Add**.
4. Complete the sign-in page that opens.

To use the access key instead, at step 3 change the sign-in method to
**API key** with an **Authorization: Bearer** header, enter the access key,
and choose **Add**.

### Claude Code

```bash
# Browser sign-in
claude mcp add --transport http ninjaone https://<your-worker>/mcp

# Access key
claude mcp add --transport http ninjaone https://<your-worker>/mcp --header "Authorization: Bearer <MCP_ACCESS_KEY>"
```

### ChatGPT

1. In ChatGPT on the web, go to [chatgpt.com/plugins](https://chatgpt.com/plugins), choose **+**, then **Add custom MCP server**.
2. Enter a name, such as `NinjaOne`, and under **Connection** enter `https://<your-worker>/mcp`.
3. Choose **OAuth** for authentication.
4. Tick **I understand and want to continue**, then choose **Create as a plugin**.
5. Complete the sign-in page that opens.

To use it, type `@` in a new chat and pick the plugin. In a workspace, admins
can publish it to everyone from the Admin Console.

### Codex

```bash
# Browser sign-in
codex mcp add ninjaone --url https://<your-worker>/mcp
codex mcp login ninjaone

# Access key, read from an environment variable
export NINJAONE_MCP_KEY=<MCP_ACCESS_KEY>
codex mcp add ninjaone --url https://<your-worker>/mcp --bearer-token-env-var NINJAONE_MCP_KEY
```

<details>
<summary><strong>Prefer to edit <code>~/.codex/config.toml</code>?</strong></summary>

```toml
[mcp_servers.ninjaone]
url = "https://<your-worker>/mcp"
# For the access key instead of the browser sign-in:
# bearer_token_env_var = "NINJAONE_MCP_KEY"
```

Then run `codex mcp login ninjaone` for the browser sign-in.

</details>

### Other clients

Cursor, VS Code and most other clients take the MCP address as a remote HTTP
server and start the browser sign-in on their own. For a script, or a client
that cannot open a browser, send the access key in an
`Authorization: Bearer <MCP_ACCESS_KEY>` header.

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

On top of that, a client that signed in through the browser gets only the
access classes it was granted.

<details>
<summary><strong>Secure custom fields</strong></summary>

`exposeSecureFieldValues: false` forces `showSecureValues=false` on the four
custom field report tools (`query_custom_fields`,
`query_custom_fields_detailed`, `query_scoped_custom_fields` and
`query_scoped_custom_fields_detailed`), so secure values are not sent to the
assistant in clear text.

Other custom field tools return whatever NinjaOne returns for your API
application, so keep `custom-fields` off unless you need it.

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
| Credentials stay in the Worker | NinjaOne credentials are Cloudflare secrets, sent only to the NinjaOne address you configured, and never follow a redirect. `NINJAONE_BASE_URL` must be an `https` NinjaOne address. |
| Least NinjaOne scope | A read-only manifest requests only `monitoring`. Enabling any tool that changes things requests `monitoring management`. Override with `NINJAONE_SCOPES`, for example to add `control`. |
| Sign-in | OAuth 2.1 with PKCE, from Cloudflare's [workers-oauth-provider](https://github.com/cloudflare/workers-oauth-provider). Tokens are stored as hashes. Access tokens last an hour, sign-ins 30 days. |
| Sign-in page | Shows the client's name and where access will be sent. It cannot be framed, and its form works once, in the browser that opened it. |
| Rotation | Changing `MCP_ACCESS_KEY` signs every client out. |
| Audit trail | Each tool call writes one line to Workers Logs: tool, client, access class, outcome, status and duration. Arguments and results are never logged. |
| Fails closed | Until a missing secret, short access key or invalid `permissions.json` is fixed, the server answers nothing else. Its address lists the wrong settings by name, never by value. |

> [!IMPORTANT]
> The assistant reads text from NinjaOne, such as device names, ticket text and
> notes, and that text may be written to mislead an AI. This is the main reason
> to think before enabling `execute`, `delete` and `admin`.

<details>
<summary><strong>What the server does not protect against</strong></summary>

- **No per-organization limits.** The server sees whatever the NinjaOne API
  application sees. `allowedValues` can pin individual arguments, but that is
  not tenant isolation.
- **One shared key.** There are no user accounts. Everyone who signs in uses
  the same access key, and the audit trail names the client, not a person.
- **Rate limiting is a brake.** Sign-in allows ten attempts a minute per
  visitor, counted per Cloudflare location. The length of the access key is
  what makes guessing hopeless.

</details>

## Settings

| Name | Kind | Default | Purpose |
|---|---|---|---|
| `NINJAONE_BASE_URL` | variable | required | Your NinjaOne address. |
| `NINJAONE_CLIENT_ID` | secret | required | NinjaOne API application client ID. |
| `NINJAONE_CLIENT_SECRET` | secret | required | NinjaOne API application client secret. |
| `MCP_ACCESS_KEY` | secret | required | Password for this server. At least 32 characters, with no spaces or colons. |
| `READ_ONLY` | variable | `false` | `true` turns off every tool that is not `read`. |
| `TOOL_MODE` | variable | `compact` | `compact` lists three tools; `full` lists every enabled tool. |
| `NINJAONE_SCOPES` | variable | from the manifest | NinjaOne scopes to request, separated by spaces. |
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

`npm run test:e2e` drives the Worker with the official MCP client, through both
the access key and the browser sign-in.

To run the server yourself, copy `.dev.vars.example` to `.dev.vars`, fill it in, and run:

```bash
npm run dev
```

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
| `src/ninjaone.ts` | Builds and sends the one request each tool may make. |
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
- **The API document does not say which NinjaOne scope each endpoint needs.**
  The server asks for `monitoring`, or `monitoring management` when any tool
  that changes things is on. If NinjaOne answers 403 for a tool, add the scope
  it needs to `NINJAONE_SCOPES` and to the API application.
- **Search quality is measured on made-up phrases**, not real conversations.
  All 50 phrases used while choosing the search words, and all 35 set aside
  beforehand, have a right tool in the first five results. If an assistant
  fails to find a tool, the phrase it searched for is worth an issue.
- **Downloads over 1 MB are not returned.**

## AI disclosure

This project was built quickly, with AI coding agents, to solve an immediate
problem. AI wrote most of the code, tests and documentation, including the tool
catalog and the access class given to each tool. It has not had the slow,
line-by-line human review that a longer-lived project would get.

Treat it accordingly: read [Status and limits](#status-and-limits), check the
access classes in [docs/TOOLS.md](docs/TOOLS.md) for every tool you enable, and
start with the read-only default before allowing anything that changes
NinjaOne.

## Project scope

ninjaone-mcp-worker exposes the NinjaOne API to MCP clients, under a policy
you control, from a Worker you own. Configuration comes from
`permissions.json` and Worker variables and secrets.

It intentionally does not include user accounts, per-organization tenant
isolation, or a web UI for editing permissions.

## License

MIT. See [LICENSE](LICENSE).
