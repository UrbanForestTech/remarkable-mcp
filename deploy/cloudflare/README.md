# remarkable-mcp on Cloudflare

This folder holds Urban Forest's hosted version of the server. The plan is in
[`docs/urban-forest/spec-cloudflare.md`](../../docs/urban-forest/spec-cloudflare.md)
(section 2.9). Build steps 2, 3 and 4 are done: the gateway is deployed through
Workers Builds from `release`, the timing test passed, and Microsoft 365 sign-in
and the OneDrive/SharePoint tool went live on 2026-11-30 (see "Microsoft 365
sign-in (build step 4)" below). Build step 5 is next. Every point that needs the
owner's yes is marked **⚑ Approval**.

## What is here

| File | What it does |
|---|---|
| `Dockerfile` | The container image: `python:3.12-slim` for `linux/amd64`, Tesseract from apt, this repository installed with uv from `uv.lock`. It uses the same settings as `scripts/local/Start-RemarkableCloud.ps1`: cloud only, library changes on, delete confirmations kept, Tesseract OCR, a scratch cache. It runs as a non-root user. |
| `serve.py` | Starts the server inside the container (see "Why a launcher" below), and adds the OneDrive/SharePoint tool. |
| `m365_upload.py` | The tool `remarkable_upload_from_m365`: fetches a PDF or EPUB through Microsoft Graph with the signed-in user's read-only access and uploads it with the existing cloud upload. Hosted server only. |
| `test_serve.py`, `test_m365_upload.py` | Python checks for those two files (no network). They run with the rest of the Python tests. |
| `wrangler.jsonc` | The Worker and container settings: instance type `basic`, at most 2 instances (one per user), a Durable Object class per container, the OAuth provider's KV namespace, no preview addresses. |
| `worker/src/index.ts` | Connects everything to Cloudflare: the OAuth provider (Workers OAuth Provider 1.4) in front of `/mcp`, and the container class (port 8000, sleeps after 10 minutes), which receives the user's reMarkable token when it starts. |
| `worker/src/authorize.ts` | The sign-in pages: the consent page, the hand-off to Microsoft, and `/callback`, which checks the account against the allow list. |
| `worker/src/entra.ts` | Talking to Microsoft (Entra ID): the sign-in address with PKCE, the token calls, and the ID-token checks. |
| `worker/src/tokens.ts` | Keeps the Microsoft Graph token fresh each time the provider issues an access token. |
| `worker/src/gateway.ts` | Forwards `/mcp` to the user's container with that user's Graph token. Logs the method, user, status and milliseconds of each call, and never logs headers, bodies or tokens. |
| `worker/test/` | The gateway's tests (`npm test`). They run in plain Node with no container and no network. |
| `../../.github/workflows/cloudflare-gateway.yml` | GitHub Actions on pull requests: the gateway's typecheck and tests, plus building the image and checking that it answers. It never deploys. |

## Answers to the questions the spec left open

**What `REMARKABLE_TOKEN` expects** (step 1, checked in `remarkable_mcp/api.py` and
`remarkable_mcp/sync.py`, 2026-11-13). The variable takes **the same text as the
`~/.rmapi` file**: the JSON object `{"devicetoken": "...", "usertoken": "..."}`
that `--register` writes. A bare device token (a JWT starting `eyJ`) also works.
When the variable is set it takes priority, and the file is not read. The user
token inside is short-lived: the server swaps the device token for a new one on
first use and again whenever reMarkable answers 401. So **the variable alone is
enough**, and the container needs no start script writing `/root/.rmapi`. The
secret is the whole contents of that user's `.rmapi` file, entered as
`REMARKABLE_TOKEN_<USER>` (for example `REMARKABLE_TOKEN_DAVID`).

**Why a launcher instead of `python -m remarkable_mcp.cli --http --host 0.0.0.0`.**
The spec's command does not work. Upstream's CLI refuses wildcard addresses
("Wildcard HTTP bind addresses are not supported"). The server also answers
421 to any request whose `Host` is not its own listen address. Inside a
container the server has to listen on every interface. `serve.py` starts the
same server object on `0.0.0.0:8000` and accepts only `Host: container`, which
the gateway always sends. It also rejects any `Origin`. Upstream's code is
unchanged. This was the owner's choice on 2026-11-13. Tested locally: an MCP
`initialize` returns 200 with Host `container`, 421 with any other Host, and
403 when an Origin is present.

**`@cloudflare/containers`** (read 2026-11-13; npm 0.3.7). The package's `Container`
class has `defaultPort`, `sleepAfter` (default `"10m"`) and `envVars`, which are
read each time the container starts. `getContainer(binding, name)` returns one
instance per name. Before forwarding, it waits until the port answers, polling
every 300 ms for up to 20 seconds. Calls to `fetch` keep the request's URL
host, so the gateway rewrites it to `container`. Cloudflare's own "Get started"
page now shows a newer, lower-level API: `ctx.container` directly, with
`"scheduling_policy": "durable_object"` and `images`. That policy is beta and
cannot be changed once an application is created. This folder uses the package
and the default policy, as the spec says. Disk is **ephemeral**: an instance
that wakes from sleep starts with a fresh disk from the image (Containers
platform details page). So the render cache does not survive a sleep, as the
spec assumed.

**Workers OAuth Provider** (`@cloudflare/workers-oauth-provider`, npm 1.2.4; README and
`docs/authorization-server.md` read 2026-11-13; build step 4 uses 1.4.0, whose
docs were read 2026-11-30: the sign-in pages now use its consent and
upstream helpers, `beginConsent` … `finishUpstream`, from
`docs/upstream-sign-in.md`). For build step 4:
- **KV is needed.** The authorization server needs a KV namespace bound as `OAUTH_KV`.
- **Dynamic client registration is supported, and off by default.** Setting
  `clientRegistrationEndpoint` (for example `/oauth/register`) turns it on. Claude's
  "Register automatically" needs it.
- PKCE (RFC 7636), authorization-server metadata (RFC 8414) and protected-resource
  metadata (RFC 9728) are supported.
- Upstream sign-in (Microsoft 365 / Entra) goes in our own `/authorize` handler:
  `parseAuthRequest()`, then the Microsoft sign-in, then `completeAuthorization()`
  with the user's id in `props`. The gateway then reads `ctx.props` to choose the
  container, replacing the temporary bearer token. The package's
  `docs/upstream-sign-in.md` covers this pattern.

## How Workers Builds gets connected (build step 3, the owner's clicks)

Done 2026-11-16 (first deploy) and 2026-11-30 (secrets corrected, timing test).
Kept as the record of how it was set up. One correction from the live dashboard:
the secrets go under **Runtime variables and secrets**, not under the build's own
"Variables and secrets", which only reach the build.

1. **⚑ Approval: which Cloudflare account.** Chosen by the owner on 2026-11-16.
2. **Workers Paid** ($5/month, approved 2026-11-11). Cloudflare dashboard → the
   account → Workers & Pages → Plans.
3. **⚑ Approval: create the `release` branch** from `main` on GitHub. Each later
   merge into `release` is a production deploy.
4. **Create the Worker from the repository.** Workers & Pages → Create → Import a
   repository → GitHub → `UrbanForestTech/remarkable-mcp`. The dashboard's wording
   may differ; these menu names have not been checked on the live dashboard.
   Settings:
   - **Branch:** `release`.
   - **Root directory:** `deploy/cloudflare`.
   - **Build command:** leave empty. The deploy command installs from `package.json`.
   - **Deploy command:** `npx wrangler deploy` (the default). It builds the
     `Dockerfile` in Cloudflare's build environment, so no Docker is needed on any
     computer.
   - **Builds for non-production branches:** turn these off. `lab/*` branches are
     checked by GitHub Actions and should not upload anything to Cloudflare.
   - **Worker name:** `remarkable-mcp`, matching `wrangler.jsonc`. As far as known,
     Workers Builds fails when the two differ. Settle this on the setup screen.
5. **Secrets.** The owner enters these. They are never typed into a chat or a file
   in this repo. Worker → Settings → Variables & Secrets → Add → type **Secret**:
   - `REMARKABLE_TOKEN_DAVID`: the whole contents of `%USERPROFILE%\.rmapi` on
     the computer where the tablet was registered. Open the file in Notepad,
     select all, copy, paste into the masked field, then clear the clipboard.
   - `GATEWAY_TOKEN`: a long random string, which is the temporary password the
     clients send until OAuth replaces it in step 4. This PowerShell line puts one
     on the clipboard without printing it:
     `$b = New-Object byte[] 32; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b); [Convert]::ToBase64String($b) | Set-Clipboard`

     The verification client needs the same value later (see the timing test).
   - Instead of the dashboard, `npx wrangler secret put <NAME>` from
     `deploy/cloudflare` asks for the value at a masked prompt.
   - A changed secret applies the next time the container starts (after a sleep
     or a deploy), not to one already running.
6. **⚑ Approval: the first deploy.** This is the merge of `main` into `release`.
   Workers Builds builds the image and deploys the Worker at
   `https://remarkable-mcp.<account-subdomain>.workers.dev/mcp`.

## The timing test (build step 3, after the first deploy)

This test measures whether the container's sleep-and-wake is acceptable. It is
the number that decides whether phase 3 of the spec ever happens.

1. **The client:** `scripts/local/verify_cloud_mcp.py --url <gateway>/mcp`. It
   reads the gateway token from the `REMARKABLE_GATEWAY_TOKEN` environment
   variable, never from the command line, and refuses a remote address that is
   not https. It prints and saves a time for every step. In PowerShell, put the
   token in the variable without showing it:
   `$env:REMARKABLE_GATEWAY_TOKEN = Read-Host -MaskInput 'Gateway token'`
   (PowerShell 7; in Windows PowerShell use
   `$s = Read-Host -AsSecureString 'Gateway token'; $env:REMARKABLE_GATEWAY_TOKEN = [Net.NetworkCredential]::new('', $s).Password`).
2. **Cold call:** leave the server idle for more than 10 minutes so the container
   sleeps, then run the verifier with `--document "/<folder>/<notebook>"`. Its
   `00 initialize` time includes the container start, and `01 remarkable_status`
   is the first real call.
3. **Warm call:** run it again right away. The same two lines are the warm times.
4. **Page render:** the `remarkable_image` line in each run is a page render. Run
   it once for a notebook and once for a PDF (`--document` names either).
   `--writes` also exercises the library changes through the gateway; there the
   disposable PDF comes from `remarkable_markdown_to_pdf`, because the hosted
   server cannot read a file on this computer.
5. **Logs:** the Worker logs one line per call (`mcp POST user=… status=… ms=…`) in
   the dashboard under Worker → Logs. Record the cold, warm and render times in a
   dated note in `docs/urban-forest/`, giving counts and timings only, with no
   document names.
6. If a long PDF runs out of memory on `basic`, change `instance_type` to
   `standard-1` in `wrangler.jsonc`. **⚑ Approval:** this costs more per running
   minute.

## Microsoft 365 sign-in (build step 4)

Done 2026-11-30: the owner registered the Entra app, granted admin consent and
entered the four secrets, then `main` was merged into `release`. The checks below
passed, Wrangler created the KV namespace by itself, and the verification script
passed through `GATEWAY_TOKEN` with `remarkable_upload_from_m365` in the tool
list. Two lessons from that deploy are folded into the steps below: every
dashboard value must be type **Secret**, and testing should wait until the
container rollout has finished.

**How it works.** Claude or ChatGPT connects to `<gateway>/mcp` and gets `401`
with a pointer to the gateway's own OAuth server. The app registers itself
(`/oauth/register`), then opens `<gateway>/authorize` in a browser. That page
asks the owner to allow the app, then sends them to Microsoft to sign in. Back at
`<gateway>/callback`, the gateway checks the Microsoft account against
`ALLOWED_EMAIL_<USER>`, keeps the user's Microsoft Graph refresh token in the
encrypted grant, and finishes. Each MCP call then reaches that user's container
with a current Graph access token in a header only the gateway sets. Each access
token lives no longer than its Graph token (at most an hour), and every refresh
also refreshes the Graph token. If Microsoft revokes the sign-in, the grant ends
and the app asks the user to sign in again.

The temporary `GATEWAY_TOKEN` still works at `/mcp` until build step 5, for the
verification script (owner's decision, 2026-11-30). It carries no Graph token, so
`remarkable_upload_from_m365` answers "no Microsoft 365 sign-in" through it.

**The owner's clicks, before the merge into `release`.** Nothing here goes in the
repository or the chat.

1. **⚑ Approval: the Entra app registration.** Microsoft Entra admin center →
   Identity → Applications → App registrations → **New registration**.
   - Name: `reMarkable gateway` (any name; users see it on Microsoft's page).
   - Supported account types: **Accounts in this organizational directory only**.
   - Redirect URI: platform **Web**, address
     `https://remarkable-mcp.<account-subdomain>.workers.dev/callback`
     (the gateway's address plus `/callback`; add the custom domain's at step 5).
2. On the registration's **Overview**, note the **Application (client) ID** and
   the **Directory (tenant) ID**.
3. **Certificates & secrets** → **New client secret** (24 months). Copy its
   **Value** right away; Entra shows it once. Put the expiry date in a calendar:
   sign-in stops working the day it expires.
4. **API permissions** → **Add a permission** → Microsoft Graph → **Delegated** →
   `Files.Read.All` and `Sites.Read.All` (read-only). `openid`, `profile`, `email`
   and `offline_access` are added the same way if they are not already listed
   (`User.Read` is there by default and can stay). Then **Grant admin consent for
   Urban Forest**: the owner is a tenant admin, and this avoids a consent prompt
   that tenant settings may block. (The button names the tenant by its legal
   name, which may differ from the brand.)
5. **Cloudflare secrets.** Worker `remarkable-mcp` → Settings → **Runtime
   variables and secrets** → Add, type **Secret**, for each. All four must be
   **Secret**, even the two IDs and the address, which are not sensitive: a
   deploy replaces the dashboard's plain-text variables with those listed in
   `wrangler.jsonc`, which lists none, so a value saved as type Text would be
   erased by the next merge into `release`. Secrets are kept across deploys.
   - `ENTRA_TENANT_ID`: the Directory (tenant) ID.
   - `ENTRA_CLIENT_ID`: the Application (client) ID.
   - `ENTRA_CLIENT_SECRET`: the client secret's Value.
   - `ALLOWED_EMAIL_DAVID`: the Microsoft 365 address the owner signs in with.
     Only this address can sign in, and it maps to `REMARKABLE_TOKEN_DAVID`.
6. **⚑ Approval: merge `main` into `release`.** Workers Builds deploys. The OAuth
   provider's KV namespace is created on this deploy (`wrangler.jsonc` lists the
   binding without an id, and Wrangler provisions it). If the build log instead
   says the namespace is missing, create one in the dashboard (Storage & Databases
   → KV, name `remarkable-mcp-oauth`), and add its id to the binding in
   `wrangler.jsonc` on a lab branch; an id is not a secret.

**Checking it after the deploy.**
- Wait until the build shows **Ready** and then a minute or two more. The new
  Worker reaches every Cloudflare location within about a minute (until then
  some requests still get the old one), and the container application switches
  to the new image separately: Containers → `remarkable-mcp-remarkablecontainer`
  → Versions shows the new version at 100% when it is done. A call running at
  that moment is cut off (the verification script stops with `ExceptionGroup`);
  run it again.
- `<gateway>/mcp` without a token answers `401` with a `WWW-Authenticate` header
  that names `<gateway>/.well-known/oauth-protected-resource/mcp`.
- `<gateway>/.well-known/oauth-authorization-server` lists `/authorize`,
  `/oauth/token` and `/oauth/register`.
- The verification script with `GATEWAY_TOKEN` still passes (read checks), and
  its saved `summary.json` lists `remarkable_upload_from_m365` among the tools.
- Worker → Settings → Bindings shows `OAUTH_KV` bound to a KV namespace
  (Wrangler named it `remarkable-mcp-oauth-kv`).
- The full sign-in through Claude is build step 5, when the connector is added.

## The permanent address (build step 5)

**Decided 2026-12-01:** `https://remarkable.jdrurban.com/mcp`. The owner moved
`jdrurban.com`'s DNS from Name.com to this Cloudflare account (all records kept
DNS only, so the website and Microsoft 365 email were untouched) and started the
registrar transfer to Cloudflare. A Workers custom domain needs only the DNS
zone on the account, not the registration.

- `wrangler.jsonc` lists the address under `routes` with `custom_domain: true`.
  On the next deploy Cloudflare creates the `remarkable` DNS record and its
  certificate; nothing is added to the zone by hand. Keeping it in the file
  means a deploy cannot drop it.
- The gateway reads its origin from each request, so the OAuth metadata,
  `/callback` and the protected-resource address follow whichever address a
  client used. The `workers.dev` address keeps working.
- **The owner's click before the deploy:** Entra → the `reMarkable gateway`
  registration → **Authentication** → Web → add the redirect URI
  `https://remarkable.jdrurban.com/callback` next to the existing one, and save.
  Without it, Microsoft refuses sign-ins that start at the new address.
- **⚑ Approval:** the merge into `release`. Afterwards, the same checks as
  build step 4, run against `https://remarkable.jdrurban.com`.

Connectors are added with the new address: in Claude, Settings → Connectors →
Add custom connector, URL `https://remarkable.jdrurban.com/mcp`; in ChatGPT the
same URL. Each opens the gateway's consent page and then Microsoft's sign-in.

## Points that need the owner's yes, in order

1. ⚑ Merge this pull request into `main`.
2. ⚑ Which Cloudflare account.
3. ⚑ Create `release`, connect Workers Builds, enter the two secrets.
4. ⚑ First merge into `release`: the first deploy, followed by the timing test.
5. ⚑ Any change of instance type.
6. ⚑ OAuth (build step 4): the Entra app registration is the owner's click. It
   includes the read-only file scopes for OneDrive/SharePoint pushes, with admin
   consent granted by the owner. Then the four new secrets and a merge into
   `release` (see "Microsoft 365 sign-in (build step 4)"). Done 2026-11-30.
7. ⚑ Custom domain and the Claude and ChatGPT connectors (build step 5).

## Known limits to settle before relying on it

- **Uploading a file from a computer will not work through the hosted server.**
  `remarkable_upload(file_path, …)` reads a file on the server's own disk, which
  in the cloud is the container's, not the user's computer.
  `remarkable_markdown_to_pdf` works because the content travels inside the
  request. **Decided 2026-11-16:** the PDFs live mostly in OneDrive and
  SharePoint, so build step 4 adds `remarkable_upload_from_m365`, which fetches
  them through Microsoft Graph with the signed-in user's read-only access (spec
  section 2.4.1). It takes a OneDrive/SharePoint link or a path in the user's own
  OneDrive, PDF or EPUB, up to 64 MB (`REMARKABLE_M365_MAX_MB` in the
  `Dockerfile`). Files from a computer's own disk still go through the local server.
- The sign-in code is tested against a stand-in for Microsoft, not yet against
  Entra itself. The first real sign-in is at build step 5.
- Cold start, measured 2026-11-30: about 9–10 seconds from sleep to the first
  answer, then warm speed. See
  `docs/urban-forest/timing-2026-11-30-cloudflare-gateway.md`.
- The image builds in Cloudflare's environment (first deploy, 2026-11-16).
  GitHub Actions also builds the same `Dockerfile` on every pull request.

## Working on these files

From `deploy/cloudflare`: `npm ci`, `npm run typecheck`, `npm test`. From the
repository root: `uv run ruff format .`, `uv run ruff check .`, `uv run pytest -v`.
Never run `wrangler deploy` by hand. Deploys happen only through Workers Builds
from `release`.
