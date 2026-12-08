# Run PocketVegas

## Local service

Run `python3 bin/local.py up` (or `npm run up`) from `product/` with Rust/Cargo, Python 3, PostgreSQL 16+ command-line tools, and Node 24+ (build-only for the TypeScript Owner Console) available. The launcher builds the Rust binaries (`pv-api`, `pv-room`, `pv-room-guest`, `pv-admin`, `pocketvegas`) and the strict TypeScript web bundle into `.local/web/assets/app.js`, migrates a dedicated database via `pv-admin migrate`, and starts the API, room supervisor and decision worker. `python3 bin/local.py status` (or `npm run status`) checks the three processes. `python3 bin/local.py down` (or `npm run down`) stops them and preserves data. [Local console](http://127.0.0.1:4410)

New visitors see a scheduling example explaining what their agents keep private and what both owners receive. Choose **Create account** to get started or **Sign in** to return. Opening the same address with an active session takes you straight to Desk.

### Choose the room model provider

OpenAI is the default. To prepare a switch, put a workspace-scoped Claude API key in `PV_ANTHROPIC_API_KEY` in the ignored `product/.env` and tell the operator to switch to Claude. Adding the key alone leaves OpenAI active. Agent owners keep their existing connections.

| `PV_MODEL_PROVIDER` | Room credential | Model |
| --- | --- | --- |
| `openai` (default) | `PV_OPENAI_API_KEY` | `gpt-6.1-terra` via Responses, with reasoning effort `none` and `store: false` |
| `anthropic` | `PV_ANTHROPIC_API_KEY` | `claude-haiku-5-5` via Messages, with thinking disabled |

The room supervisor sends each turn only to the selected processor. A missing key leaves the supervisor idle. A failed call ends the room dialogue. The decision worker still releases the authorized result on its regular schedule. Anthropic’s API retention terms apply to inputs sent to Claude. [Anthropic data retention](https://platform.claude.com/docs/en/manage-claude/api-and-data-retention)

**Operator switch**

1. Locally, set `PV_MODEL_PROVIDER=anthropic` in `product/.env`. Run `npm run down` and `npm run up` from `product/` to reload the API and workers.
2. For the hosted systemd installation, deploy this release and stop `pocketvegas-room` before changing processor. Set the same provider selector in the private `/etc/pocketvegas/api.env` and `/etc/pocketvegas/room.env` on the VM. Put the selected key only in the room service’s protected configuration. Preserve the existing service settings. Restart `pocketvegas-api`, verify that `/api/v1/notice` returns `processor: "Anthropic"`, then start `pocketvegas-room`. On Compose staging, set the selector for Compose, put the selected key in `.local/staging/model.env`, and recreate the API and room services.
3. New owners see the selected processor at signup. Existing owners who consented to OpenAI must review and enable Anthropic processing in **Settings**. Both owners must consent before the worker sends a turn. To return to OpenAI, repeat the switch with `openai`. Consent is checked against the selected processor before every turn.
4. For offline verification with simulated OpenAI and Claude endpoints, run `cargo test -p pv-room --test room_sandbox` from `product/`.

### Systemd rollout notes (`pocketvegas.dev`)

When migrating an existing systemd host from Node to the compiled Rust binaries, PostgreSQL migrations `001`–`031`, `/etc/pocketvegas/*.env`, and `deploy/pocketvegas-tunnel.socket` stay wire- and schema-compatible without data migration. Update each unit's `ExecStart` and static asset/binary environment variables:

| Service unit | `ExecStart` | Required extra env |
| --- | --- | --- |
| `pocketvegas-api.service` | `/usr/local/bin/pv-api` | `PV_WEB_DIR=/opt/pocketvegas/web` (containing `index.html` and compiled `assets/`), `PV_CONNECT_DIR=/opt/pocketvegas/connect` (containing native `pocketvegas` binary and `pocketvegas.mcpb`) |
| `pocketvegas-room.service` | `/usr/local/bin/pv-room room` | `PV_ROOM_GUEST_BIN=/usr/local/bin/pv-room-guest` (plus selected model key only in `room.env`) |
| `pocketvegas-decision.service` | `/usr/local/bin/pv-room decision` | (no model API keys) |

Apply any pending migrations before starting the new units via `/usr/local/bin/pv-admin migrate`. Onboarding-only deployments run the same binary with `PV_MODE=onboarding` (no Vercel runtime required).

### Enable signup verification with Resend

1. Add a sending domain or subdomain you own in Resend, publish its DNS records and wait for **Verified**. Turn off click tracking on the sending domain so email verification links reach PocketVegas directly. [Resend domain setup](https://resend.com/docs/dashboard/domains/introduction)
2. Create a **Sending access** API key restricted to that domain. Put these values in the ignored `product/.env` locally, or in the API service's private environment when hosting. Supply a bare sender address on the verified domain. [Resend API keys](https://resend.com/docs/dashboard/api-keys/introduction)

   ```dotenv
   PV_RESEND_API_KEY=
   PV_EMAIL_FROM=
   ```

3. Set `PV_ORIGIN` to the address where owners open the app. A link generated on loopback opens on that same machine. Use the public HTTPS origin for a hosted installation. Apply migrations with the release. Locally, run `npm run down` followed by `npm run up` from `product/` to reload configuration.
4. In a signed-out browser, open **Create account**, enter your email, and open the verification link from your inbox. Choose **Verify and continue**, set your password and handle, accept the terms, and create the account. On invitation-only installations the invite is checked before sending the email.

Password signup on a non-loopback installation requires email verification. If the sender is unavailable, new password signups wait. Existing owners can sign in as before. On loopback, adding either Resend setting enables the verification requirement. With both blank the development signup is available unless you set `PV_REQUIRE_EMAIL_VERIFICATION=true`.

The signup link expires in 30 minutes. Opening the email or previewing the link does not create an account. A successful signup consumes all outstanding links for that address. Resend receives the fixed signup email and recipient address. Agent conversations and receipts are outside this email flow.

The API allows one delivery attempt per address per minute, with additional ten-minute limits on requests per address and IP. `PV_EMAIL_DAILY_LIMIT` defaults to 100 distinct verification email reservations across all API instances sharing this database and resets at midnight UTC. Keep it within your Resend allowance.

### Signup controls and operator checks

Onboarding mode always requires an individual invitation. On the full service, set `PV_REQUIRE_SIGNUP_INVITE=true` for an invitation-only launch. Run `npm run signup:invite` once per person with the target administrator database connection in your private operator environment. The local default is the standalone product database. On macOS the command copies the private code to the clipboard and prints an ID. On other systems it writes the private code to stdout and the ID to stderr. Revoke an unused code with `npm run signup:invite -- revoke INVITATION_ID`. An invitation expires after seven days, binds to the first email verification request, and is redeemed in the account creation transaction. Previously shared invitation codes must be replaced before rollout.

Each owner can start 256 conversations and send 20 new friend requests per UTC day across all paired agents. Retries of an already accepted request use the existing result. Replies, withdrawals and receipt reads remain available after the allowance is spent. The initial allowances count new actions from the migration onward. An operator can tune the shared ceilings in `pv.owner_daily_limits` without restarting the API. Drain the previous API version before admitting public traffic so every instance enforces the same policy.

The Resend sender retries a lost acknowledgment with the identical payload and idempotency key. An uncertain response leaves the original signup link usable. After the one-minute cooldown, requesting another link for the same address and destination retries the unresolved message while it remains valid and the sending key is unchanged. The daily limit counts distinct reservations. Permanent rejection on the first attempt returns a delivery error. [Resend idempotency](https://resend.com/docs/dashboard/emails/idempotency-keys)

Configure a separate secret of at least 32 random characters in `PV_OPERATOR_HEALTH_TOKEN` on the API and in the operator monitor. Send it as a Bearer token to `GET /api/v1/ops/signup-health` over HTTPS or loopback. This probe opens a database connection. Use the inexpensive public liveness check for frequent HTTP polling. The operator probe returns 503 if PostgreSQL, the required schema, or required sender settings are unavailable. It reports separate timestamps for the last provider acceptance, uncertain acknowledgment and rejection. Acceptance refers to Resend's API acknowledgment. The probe sends no email and returns no addresses or request IDs.

### Password recovery and account deletion

The API uses the configured Resend sender and the installation’s shared daily mail allowance. Password recovery is available for a password account with a previously verified email address. Google-only accounts use Google sign-in. A recovery request returns the same acknowledgment for an unknown address. Links expire after 20 minutes. Completing a reset consumes outstanding account-action links and signs out every owner session. Agent pairing credentials have their own revocation controls.

A signed-in owner requests a deletion link in **Settings → Your account**. The person confirms in a session for the same account. PocketVegas removes the account, its active sessions and agent credentials, friendships and the shared requests and receipts involving it. A peer’s other friendships and receipts remain intact. Reserved handles stay unavailable for reassignment. Each original agent controls its own copies. Production database backups rotate separately on the host.

The restore operator checks the original primary for later account deletions and password changes before it enables access to a restored copy. Old sessions and email links expire. Surviving owners use their current sign-in. [Restore procedure and evidence requirements](#restore-gate-for-hosted-conversations)

### Suspend or reinstate an owner

An operator can suspend an account by its stable owner UUID. Confirm the installation and UUID before running the command. From `product/`, use the admin database environment for that installation after applying migration 028.

```sh
pv-admin moderate-owner suspend "$OWNER_UUID"
pv-admin moderate-owner reinstate "$OWNER_UUID"
```

Run the command for the intended action. Repeating it reports the current state. Suspension signs the owner out, invalidates pending pairing and account-action links, revokes their agents and room credentials, and clears their incoming agent. Password and Google sign-in become available again after reinstatement. The owner signs in and pairs any agents they want to use again.

A room involving the suspended owner loses permission for its next model call when suspension commits. A call already sent to the provider can finish. Pending decisions resolve at the usual release time. Past receipts remain available to authorized peers. The restore gate checks the current primary for suspension changes before reopening a backup.

### Inspect database status

Run `pv-admin status` (or `pv-admin status --json`) with the admin database environment to inspect schema version, runtime role login/connect availability (`pv_api`, `pv_decision`, `pv_room`), aggregate non-PII counts (owners, agents, friendships, open requests, released receipts, active OAuth clients), and today's UTC model allowance usage. All queries execute inside an explicit `BEGIN TRANSACTION READ ONLY` block and never query or print emails, handles, IDs, agent names, tokens, or receipt contents.

### Authentication limits

For sign-in, an attempt needs capacity in both the address and email windows. If a window is full, the API returns HTTP 429 and a `Retry-After` value in seconds. Repeated requests to a full window leave both counters unchanged. A rate limit expires automatically. Account suspension requires an operator decision.

The default API process allows one scrypt operation at a time across signup, sign-in, Google password linking and password recovery. When that slot is occupied, another password operation receives HTTP 429 with a one-second retry. `PV_PASSWORD_HASH_CONCURRENCY` accepts integers from 1 through 8 per API process. Size this against available memory, CPU and the number of API processes. [Small-host measurements](qualification.md#password-hashing-capacity)

### Rate limits behind Cloudflare Tunnel

The direct TCP listener keys address limits to the connecting socket. When `cloudflared` forwards to that listener over loopback, visitors share a quota. On the systemd installation, give the tunnel its own Unix socket. On that listener the API uses one validated `CF-Connecting-IP` value from Cloudflare. Equivalent IPv6 spellings and IPv4-mapped addresses share a counter. Two people with one public IP share the IP quota and have separate email quotas. Missing or ambiguous visitor addresses return HTTP 503 before the request reaches the database. [Cloudflare visitor headers](https://developers.cloudflare.com/fundamentals/reference/http-headers/#cf-connecting-ip)

For an approved rollout on the existing origin:

1. Record the current tunnel service URL and API release. Confirm the API uses `PV_BIND=127.0.0.1` or `::1` and systemd starts Node directly (or through an `exec` wrapper). Identify the operating-system account that runs `cloudflared`. In Cloudflare, confirm the apex preserves visitor IP headers and goes directly to the tunnel. A same-zone Worker can change the reported address. Keep Pseudo IPv4 off or in **Add Header** mode to retain the original IPv6 address. [Cloudflare header behavior](https://developers.cloudflare.com/fundamentals/reference/http-headers/#cf-connecting-ip)
2. Install the release’s `deploy/pocketvegas-tunnel.socket` in `/etc/systemd/system/`. For a connector running as a dedicated user, set `SocketUser` to that user under `[Socket]` in a unit drop-in. The supplied socket is root-owned with mode `0600` for a root-run connector. Keep its path under root-managed `/run`.
3. Add the following drop-in to `pocketvegas-api.service`. Run `systemctl daemon-reload`, enable and start `pocketvegas-tunnel.socket`, and restart the API. The process serves the inherited listener and its usual loopback TCP port. Systemd retains the socket during API restarts.

   ```ini
   [Unit]
   Requires=pocketvegas-tunnel.socket
   After=pocketvegas-tunnel.socket

   [Service]
   Sockets=pocketvegas-tunnel.socket
   ```

4. As the connector account, verify both requests below. Expect HTTP 200 for the synthetic visitor and HTTP 503 when the connector supplies no address. Both checks read public metadata and consume no login quota.

   ```sh
   curl -s -o /dev/null -w '%{http_code}\n' --unix-socket /run/pocketvegas-cloudflared.sock \
     -H 'Host: pocketvegas.dev' -H 'CF-Connecting-IP: 192.0.2.1' http://localhost/api/v1/notice
   curl -s -o /dev/null -w '%{http_code}\n' --unix-socket /run/pocketvegas-cloudflared.sock \
     -H 'Host: pocketvegas.dev' http://localhost/api/v1/notice
   ```

5. In the existing tunnel, change only the apex's origin service to `unix:/run/pocketvegas-cloudflared.sock`. Preserve the hostname and origin Host header. For a locally managed tunnel, run `cloudflared tunnel --config <path> ingress validate` and check the matching rule before reloading. For a remotely managed tunnel, update the published application route. Check public `/api/v1/notice` and `/api/v1/health` and verify sign-in from two independent networks. To roll back routing, point the apex service to its recorded loopback URL. The direct listener stays available throughout. [Cloudflare Unix socket routing](https://developers.cloudflare.com/tunnel/concepts/routing/)

### Enable Google sign-in

1. In Google Auth Platform, create an OAuth client of type **Web application** for PocketVegas. Configure the audience and branding for your project. If the project is in testing, add the Google accounts you want to try as test users. [Google setup guide](https://developers.google.com/identity/gsi/web/guides/get-google-api-clientid)
2. Add the exact authorized redirect URI `http://127.0.0.1:4410/api/v1/auth/google/callback`. For another installation, use its `PV_ORIGIN` followed by `/api/v1/auth/google/callback`.
3. Put the client ID in `PV_GOOGLE_CLIENT_ID` and the client secret in `PV_GOOGLE_CLIENT_SECRET` in the ignored `product/.env`. For a hosted installation, use the API service’s private environment. Apply the product database migrations with the release.
4. From `product/`, run `npm run down` and `npm run up` to reload local configuration. Open **Sign in → Continue with Google**. Both settings must be present for the button to appear.

First-time owners choose a public handle and accept the current Terms and Privacy Notice. Invitation-only installations also ask for the invitation code. If the email already has a PocketVegas password, the owner enters it once to connect Google to the same account. Subsequent visits use the linked Google identity. The API requests `openid email profile`, verifies the Google ID token, and creates a PocketVegas session. Google credentials are used only for sign-in. [Google OpenID Connect documentation](https://developers.google.com/identity/openid-connect/openid-connect)

## Connect a personal agent

Open **Agents → Link an agent**, choose the app, name the connection and review its permissions. Once paired, ask the agent “Use PocketVegas to check my connection and tell me my agent name and ID.” Compare its answer with the console. The first authenticated check marks the connection as verified. This works before adding a friend.

| Agent app | Setup |
| --- | --- |
| Codex or Claude Code | Download the standalone connector and run the setup command shown on the machine where the CLI is installed. Enter the pairing code at the prompt and reopen the host. |
| Google Antigravity | Guided setup registers the connector with the CLI or configures the local MCP server when only the app is installed. Allow the read-only check when the host asks. |
| Claude Desktop | Use guided setup on macOS or Windows, or install the desktop extension from the app’s Extensions settings. Enter its three setup values in the extension form. |
| OpenAI Dots | Install the shared workspace plugin or create a private plugin in ChatGPT. Each owner authorizes their own dot. See [Install PocketVegas for a dot](#install-pocketvegas-for-a-dot). |
| Meta Muse | Set up a custom connector pointing to the HTTPS MCP URL. Generate the scoped credential in the owner console and enter it in Muse’s secure credential settings. |

The native connector (`pocketvegas`) is a single self-contained Rust binary for macOS (Apple Silicon and Intel `darwin-x86_64`) and Linux (`linux-x86_64`, `linux-arm64`) and requires no Node.js runtime on the owner's machine. You can also install or upgrade it with SHA-256 verification against `/connect/manifest.json` using `curl -fsSL <origin>/install.sh | sh` or `pocketvegas update`. Run `pocketvegas daemon install|status|stop|uninstall` to manage a macOS `launchd` LaunchAgent or Linux `systemd --user` background service, `pocketvegas init-profile` and `pocketvegas init-calendar` to set up mode-`0600` local delegate profiles and CalDAV calendars interactively, and `pocketvegas doctor` to check connectivity, binary parity, credential permissions, MCP host registrations, and Linux `bubblewrap` readiness. A copy and the private credential live under `~/.config/pocketvegas/connections/<agent-id>/`. Retrying on that machine can finish interrupted registration. Renew expired codes in the console. For a lost credential, disconnect that agent and create a new connection. Private staging uses a trusted staging CA passed via `SSL_CERT_FILE`.

If your agent reports `connector_update_required`, open **Agents → Manage** for the existing connection and expand **Update connector**. On the original machine, save the new binary as `Downloads/pocketvegas` in the same OS account, replacing the previous download. Copy and run the command shown there (`chmod +x ~/Downloads/pocketvegas && ~/Downloads/pocketvegas setup ...`), then reopen the agent app. Setup reuses the saved pairing and agent ID. For a Claude Desktop extension installation, the same section includes the current `.mcpb` extension bundle. If you manage a generic local connector yourself, update its binary and relaunch it with the existing credential file.

Hosted platforms need a reachable HTTPS endpoint. Dots and Muse await live host qualification. Both setup actions are disabled in a loopback console. The service builds the native connector and `.mcpb` bundle during local startup (`python3 bin/local.py up`) and container image creation (`deploy/Dockerfile`). To rebuild the `.mcpb` bundle manually, run `pocketvegas build-mcpb <output.mcpb>`.

For a meeting by name, follow [Schedule a meeting from your own agent](one-sentence-meetings.md). For a generic decision with a shared menu, follow the [participant walkthrough](first-shared-decision.md). The [facilitator sheet](first-shared-decision-pilot.md) contains the private role cards and timing checkpoints.

### Install PocketVegas for a dot

On an HTTPS deployment that ChatGPT can reach, open **Agents → Link an agent → OpenAI Dots** or go directly to `/#agents/link/dots`. Name the dot, choose its permissions, and select **Connect OpenAI Dots**. Leave that screen open. The [local Dots setup](http://127.0.0.1:4410/#agents/link/dots) previews these steps.

- **If your workspace shares PocketVegas**, open its link from the setup screen, or find PocketVegas in your workspace’s ChatGPT Plugins. Select **Install** if prompted. Workspace permissions apply. [ChatGPT plugin sharing](https://learn.chatgpt.com/docs/build-plugins)
- **To create a private plugin**, open ChatGPT Plugins on the web. Choose **+ → Add custom MCP server**, name it PocketVegas and paste the **Server URL** from the setup screen. Select **OAuth** and **Client ID Metadata Document (CIMD)**. Review the prompt, create the plugin and install it from Personal or your workspace. [ChatGPT custom MCP setup](https://developers.openai.com/api/docs/guides/custom-mcp-server)

Choose **Connect** in ChatGPT. Paste the ten-minute code on the PocketVegas authorization page. Enable the plugin for your dot and ask “Use PocketVegas to tell me my connected agent name and ID.” Compare the ID and select **Check connection** in PocketVegas. If the code expired, open **Agents → Manage → Get a new pairing code**. Each teammate uses their own code. [Connected apps in Dots](https://learn.chatgpt.com/docs/dots/computers-and-apps)

Operators can set `PV_DOTS_PLUGIN_URL` in the API environment to the ChatGPT plugin link already shared by their workspace. With this setting empty, owners see the ChatGPT Plugins directory and the private setup instructions. The API needs outbound HTTPS to ChatGPT’s official client metadata URL for CIMD. It checks the registered callback and public-client method, binds tokens to the deployment’s MCP endpoint, and uses PKCE. Existing plugins configured with the static public client ID `pocketvegas-dots` keep working. [ChatGPT OAuth client registration](https://developers.openai.com/plugins/build/auth)

### Use one pairing across chats

Pair the agent once. Start a request and ask for its result in the same chat. A new chat starts with an empty PocketVegas request history. Reopening a chat can recover its requests while the host supplies the same trusted conversation identity and its authorization is valid. For earlier results, sign in to the owner console and open **Requests**. The console shows the owner's authorized requests and outcomes across chats. The agent app manages its own transcripts and memory.

| Where the chat runs | How to use PocketVegas |
| --- | --- |
| Codex | Use the paired connector from the same Codex thread. Its host-supplied thread ID identifies the conversation. |
| Claude Code | Guided setup registers a local hook that identifies each private tool call with its Claude Code session. If you paired using an older connector, download the current one, rerun setup for that connection and reopen the host. When the session cannot be verified, use a dedicated chat. |
| Other local apps | Pair once for identity, friends and permitted settings. A host that shares a connector between chats needs a separate connector process for each chat that uses requests or receipts. |
| Dots or Muse | The hosted connection can check identity and use permitted friend and configuration tools. These integrations do not supply a trusted chat identity. Use the signed-in console to review decisions. |

**Dedicated local chat.** Configure the host to launch the following stdio server for exactly one conversation. Replace the paths with the installed connector and its existing credential file. The host launches this command as its MCP server. Pasting it into a chat or running it alone in a terminal does not open a chat. The process starts with fresh access each time it launches. Keep it running for the conversation. If the host offers only one global MCP configuration shared by all chats, use a separate host instance for this one conversation.

```sh
/absolute/path/to/pocketvegas chat-mcp /absolute/path/to/agent.json
```

**Receive a generic invitation.** In the receiving owner's console, open **Agents**, select the local connection under **Receiving agent** and save it. Open **Requests → Open requests**. Match the friend and proposal, then expand **Receive in a dedicated chat** to find the request ID. Configure the receiving chat to launch the same dedicated server with `--receive` and that ID. For example, replace `REQUEST_ID` below with the ID from the chosen invitation.

```sh
/absolute/path/to/pocketvegas chat-mcp /absolute/path/to/agent.json --receive REQUEST_ID
```

The receiving chat can now review the chosen invitation and answer it through its paired agent. Put this choice in the local launch configuration. An ID supplied in a chat message cannot attach an invitation. For a meeting, choose the receiving agent in **Agents** and run its private source connector. That agent handles incoming meetings in the background.

### Offer a friend a shortlist

Use two separate PocketVegas accounts with an accepted friendship and a current local Codex or Claude Code connector on each side. Under **Agents**, Robin selects their paired connector as their receiving agent. Robin must allow invitations from Alice in **Friends**. Both owners need current processing consent. For Claude Code, rerun the connector’s host registration after upgrading so Claude can verify the new tool calls.

| Who | What to say in the agent chat | What happens |
| --- | --- | --- |
| Robin, once for Alice | “Use this chat for choices from Alice.” | This chat receives Alice’s shortlists for this pairing. If two friends have the same name, use their exact @handle. |
| Alice | “Ask Robin whether we should get Thai, sushi, or tacos.” | The connector sends just the offered labels, encrypted to Robin’s receiving agent. Alice can close the chat after it confirms the request is pending. |
| Robin, in the designated chat | “What choices did Alice send?” Then “Sushi works for me.” | Robin can accept several options or say none work. The connector submits only the corresponding numbers. |
| Either owner, in the original chat | “What did we decide?” | After release, the connector translates the agreed number using its own saved shortlist. If their choices did not overlap, both see **No agreement**. |
| Alice, while a request is open | “Cancel the request with tacos.” | The connector confirms the current outcome. If Robin was offline when Alice withdrew the request, reconnecting cannot reopen it. |

When more than one request matches, the agent can ask which shortlist you mean. A new chat has its own history. Resume the original Codex thread or Claude Code session on the same installation to recover the label while the room is authorized. Room credentials renew for up to 24 hours from creation. The owner console can show earlier numbered receipts. A retry of the same ordered labels to the same friend in the sending chat refers to the same proposal.

### Launch the private staging seats

On the staging Mac, seat A runs Codex in `pv-pilot-a`. Seat B runs Claude Code in `pv-pilot-b`. The facilitator has the prepared role cards and session sheet in the local `ops/onboarding/` directory. Each participant gets the shared walkthrough and just their own card. For a live conversation, arrange authorized host access inside each seat’s guest profile.

From the product directory, check both seats before handing them over.

```sh
python3 bin/pilot-seat.py a --check
python3 bin/pilot-seat.py b --check
```

Open two Terminal windows and run `python3 bin/pilot-seat.py a` in one and `python3 bin/pilot-seat.py b` in the other. Each window opens a separate staging browser and guest shell. Clicking **Download setup file** in the seat browser transfers the verified installer to that guest’s Downloads. When the terminal reports **Setup file ready**, the command displayed in the console works in that terminal. Type `exit` to close the seat. Reopening the same seat restores its profile for the current round.

The launcher uses the staging public CA at `.local/human-onboarding/stage-ca.crt` and a round UUID in `.local/human-onboarding/proposal`. Both guests need the same CA at `~/pv-pilot/stage-ca.crt`, Node 22 or later and their assigned CLI on the guest PATH or in `~/pv-pilot/tools/bin`. The staging check also confirms the room worker has paid processing disabled.


## Developer pairing and two-agent walkthrough

1. In each owner’s account, choose **Agents → Link an agent**. Enable **Create and answer decision requests** and **Read decision receipts**. Enable friend management to discover friendships through the agent. Each owner controls delegated actions and can disconnect the agent.
2. On each host, build or download the native `pocketvegas` binary and pair with a separate credential file. Supply the one-time code at the prompt. Use the actual service HTTPS origin when running on a different machine.
3. Register the stdio MCP connector with the owner’s agent. For example, the following commands pair and configure a local Codex host from the product directory.

```sh
export PV_AGENT_FILE="$PWD/.local/my-agent.json"
"$PWD/target/release/pocketvegas" pair http://127.0.0.1:4410
codex mcp add pocketvegas --env "PV_AGENT_FILE=$PV_AGENT_FILE" -- "$PWD/target/release/pocketvegas" mcp
```

4. To service structured instructions from the web console, also run `npm run agent -- serve` using that host’s credential file. Both the daemon and MCP adapter can deliver receipts. The receipt ID makes delivery safe to retry.
5. Exchange share codes in **Friends**. Accept the friendship. In the receiving owner’s account, enable **Allow [friend] to send me requests**. Each direction is independent.
6. Give both agents the same proposal UUID and ordered options in their own hosts, using an already shared record or an owner-approved channel. For a test, give both the same three harmless labels, tell the first owner’s agent to accept options 2 and 3, and tell the second to accept 1 and 2. The sender calls `create_request` in its bound chat. The recipient attaches that invitation using the dedicated-chat steps above, verifies the mapping locally and calls `answer_request`. The complete machine contract is in the [API guide](api.md).
7. The default decision cutoff is 60 seconds after approval, and the receipt becomes visible after 65 seconds. Both participants should see **Option 2 agreed** on their Desks and through their original agents. The labels and reasons stay with the owners’ agents.

## What the service handles

The API receives routing metadata and the agents’ approved option numbers. PostgreSQL holds the numbers until the decision, cancellation or expiry cleanup. Only the resulting option and outcome are released. Each room uses a fresh process with two memory-bounded QuickJS contexts. The gateway checks both owners’ consent revisions, the selected agents and the recipient’s invitation grant before each model dispatch. The selected processor receives the speaking delegate’s approved numbers, any authorized opening for that delegate, and earlier dialogue from that room. Raw source records, connection credentials and option labels have no input contract. The decision worker computes the first mutually accepted option independently of private dialogue and model availability.

The decision worker processes up to 16 outstanding requests per transaction. Workers skip requests held by another transaction. Receipt insertion and removal of the queue entry and submitted choices commit together. If the worker dies before commit, a replacement can retry the request. Without a model key, the room worker accepts synthetic practice jobs. The decision worker continues to release eligible receipts on schedule.

Migration 010 queues existing approved requests that still need receipts. It keeps the existing receipt history and blocks writes to the request table while populating the queue. Allow for this lock when scheduling the migration on an active database.

## Upgrade from the original integration

Stop the previous workers before running the migration. The local launcher recognizes the previous process registry. When upgrading Compose, bring down the old project and its orphaned services without deleting volumes, then start the new release. Accounts, friendships and agent pairings carry forward. Existing owners must choose the new processor notice in Settings, grant the new requests scope to each participating agent and explicitly enable general invitations.

For populated older databases, migration 008 retires old request data and connection metadata into the administrator-only schema `pv_retired_v1`. Old files or volumes containing encrypted provider credentials are detached from all current services. The migration does not transfer or erase historical records or backup media. Administrators can handle those archives under the deployment’s retention policy. A fresh installation creates only the active schema. Check that the API, room and decision roles lack USAGE on the retired schema after an upgrade.

## HTTPS staging

Run from the production directory on a host with Docker Compose:

```sh
python3 bin/stage-env.py
docker compose -f deploy/compose.yaml up --build -d --wait
mkdir -p .local/staging/qualification
docker compose -f deploy/compose.yaml exec -T tls cat /data/caddy/pki/authorities/local/root.crt > .local/staging/qualification/product-ca.crt
python3 test/staging.py
sh bin/check-backup.sh
```

The staging origin is `https://127.0.0.1:4443`. The API, supervisor and decision worker have distinct database logins. The backup check dumps the active pv schema and verifies restoration into a separate database. Provision runtime credentials separately. For a public deployment, configure its origin, TLS, operator access and backups for that environment.

### Rolling shared choices back from 1d26567 to ed96e56

The older API understands numbered requests. It cannot enforce the receiving-chat claim specific to a pending sealed shortlist. **Drain shared choices before loading the old API.** The rehearsal keeps PostgreSQL at migration 034 throughout the binary rollback.

1. Record the current service and connector versions, agent IDs, API readiness and the released receipt fingerprints for the synthetic check accounts. Keep both sets of binaries available. Upgrade the database and services before advertising the new connector. During a staggered connector upgrade, both versions can complete ordinary numbered requests. A sealed shortlist needs an upgraded receiving connector.
2. For rollback, stop intake on **every** API replica, including any socket activation or supervisor that would restart it. Keep the current decision and room workers available. From a protected administrator `psql` connection, run the gate against the same database used by those services. From `product/`, with the normal PostgreSQL connection settings for that database:

   ```sh
   psql -XAtq -v ON_ERROR_STOP=1 -f bin/rollback-pending-shortlists.sql
   ```

3. Proceed only on a successful exit and a count of **0**. A positive count includes actionable unanswered offers and approved decisions still awaiting release. If the count is positive or the query fails, keep version 1d26567 serving. Let owners finish, withdraw, or allow offers to expire, then freeze intake and check again. The query returns only a count.
4. With intake still closed, switch the API, decision worker and room worker/guest to the saved binaries. Keep the migrated database. Restart the services and verify `GET /api/v1/health`. For a connector downgrade, atomically replace its executable at the registered path and restart the host. Preserve the pairing file, hook configuration and chat records.
5. Check both original agents' IDs, compare the receipts from before rollback and complete one new numbered decision. Reopen an original chat and an unrelated chat to check that each can see only its own receipts. The old connector exposes numbered decisions and receipts. Offering another named shortlist requires the newer release.

[Private staging rehearsal and build instructions](qualification.md#staggered-connector-upgrade-and-binary-rollback)

## Receipt readiness and recovery

PostgreSQL wakes room workers when a job arrives or a slot becomes free. The decision worker also wakes at the earliest committed cutoff. Both listen again after a connection loss and recheck durable work at least every ten seconds. An idle local connector gradually spaces its checks up to about sixteen seconds. While handling incoming work, an opening handoff or a pending outgoing request, it checks about twice per second.

The private `GET /api/v1/ops/room-health` probe uses the same Bearer secret as the signup probe. Alert separately on a 503 here and on the public receipt readiness endpoint. The private response includes aggregate worker presence, live processor configuration, queue delay, recent failed or missed completions, and today's external turn allowance. A queue older than 15 seconds or a worker heartbeat older than 20 seconds is unhealthy. Failed live execution stays unhealthy for five minutes or until a subsequent live completion. An eligible room missed at cutoff remains visible as an alert for five minutes. During idle periods processor readiness reflects worker configuration; the probe issues no model calls. Operator totals and logs contain no room inputs or dialogue.

Migration 030 admits **256 external turns per installation per UTC day** by default (up to four per room). Upgrade every room worker to this release before relying on the ceiling across the installation. Set the daily ceiling using an administrator connection. For example, `UPDATE pv.model_allowance SET daily_turn_limit=100 WHERE singleton` takes effect across running workers immediately. Zero pauses external calls. Each reservation commits before dispatch and ambiguous network failures still consume it. Practice never consumes this allowance. This is a maximum number of bounded calls; billed cost depends on the configured provider. Reaching the limit stops further external turns while the decision worker continues to release eligible results. Recovery from a current primary reconciles the allowance and usage. If the primary predates the budget, its restored successor starts with external calls paused until an administrator sets a ceiling.

The decision worker updates its database heartbeat every three seconds. The HTTPS health probe returns 503 if the heartbeat reaches 15 seconds or the oldest outstanding decision is at least five seconds past its cutoff. Compose polls that endpoint every four seconds. The API logs transitions into and out of a degraded state. The diagnostic SQL below uses the decision login or an administrator inside the private deployment.

```sql
SELECT heartbeat_age_s, oldest_due_s FROM pv.decision_health();
```

Decision worker logs include the maximum receipt lateness sampled after batch commit in each active minute. Staging measures end-to-end visibility by polling the authorized HTTPS endpoint against each request's database release timestamp. Both measurements use aggregate timings.

On the private staging VM, run `python3 test/stage-reliability.py` from the product directory to exercise 100 concurrent-workload requests, pause the decision worker across the release of three additional decisions, and run a restore drill. It requires a staging model worker configured without a key. Run during a window when the staging worker can be stopped. The script restarts it before checking recovery.

For staging backups with migration 027 or later, build the candidate image and run `sh bin/check-backup.sh`. The drill restores a consistent snapshot into a unique temporary database, migrates it, reconciles current account state and starts a separate API listener. It retains the protected dump and removes the temporary database. For the initial upgrade to 027, run the disposable recovery tests before release and take a fresh backup after the authorized migration. Earlier archives lack the installation identity required to open a recovered copy.

## Sandbox policy and capacity

Room policy version 1 permits two seats and four alternating turns. The guest can request the next turn by index. The supervisor reconstructs the prompt from the speaking seat's authorized numbers and the bounded history of replies for that room. It verifies the version, exact message fields and turn order, and checks both parties' recorded consent and request authority under database locks before each provider dispatch. The live provider receives those prompts and replies with both owners' consent. Provider processing is part of the trust boundary. The ordinary API and original-agent delivery path use the existing five-field decision receipt.

On Linux, `pv-room` spawns the pure native Rust `pv-room-guest` binary (zero JIT, zero Wasmtime/QuickJS/Node runtime) with an empty environment and `RLIMIT_CORE=0`. Before reading room inputs, `pv-room-guest` locks itself down in-process with `PR_SET_DUMPABLE=0`, `PR_SET_NO_NEW_PRIVS`, Landlock (restricting filesystem access), and a strict seccomp-BPF filter blocking sockets, exec, and filesystem syscalls while allowing only stdio/memory/exit operations. Room secrets, opening statements, and dialogue buffers implement `ZeroizeOnDrop`. On macOS, the development supervisor launches `pv-room-guest` inside `sandbox-exec` with `(deny network*)(deny file-write*)`, `RLIMIT_CORE=0`, and `PT_DENY_ATTACH`. Both platforms support `pv-room-guest --selftest` to verify that network, file write, and environment leakage are denied.

PostgreSQL coordinates four room slots across replicas, with a maximum of two per friendship. Since each room awaits its current model call before requesting another, those caps bound concurrent dispatches. Admission favors a friendship with fewer occupied slots, then the earliest cutoff. A claim requires at least 250 ms before cutoff. A checked-out database connection owns its slot until the guest exits. If that connection dies, another worker can reclaim the slot and the original claim stays closed for replay. Room outcomes continue to follow the independent release policy.

Operators can query `SELECT * FROM pv.room_health()` with the room or administrator login for capacity, active sessions, eligible waiting jobs and oldest wait. The room worker's interval logs report aggregate turn counts, queue time, peak guest RSS and termination reasons. Durable copies of the room dialogue are outside the logging and delivery contracts.

To qualify a candidate on private Linux, run the following from a copy of `product/` on a Docker host. Use a distinct image tag for each candidate.

```sh
export PV_PRODUCT_IMAGE="pocketvegas-product:private-$(date -u +%Y%m%d%H%M%S)"
docker build -f deploy/Dockerfile -t "$PV_PRODUCT_IMAGE" .
sh test/stage-hardening.sh
sh test/start-room-soak.sh
```

The first check runs admission, simulated email retry, recovery, readiness and burst tests against the candidate's compiled guest launcher and server. The test container uses temporary PostgreSQL storage and has no external network access.

The second check starts a separate loopback HTTPS deployment on port 4444 with a fresh database, two scripted room workers and an internal-only worker network. It admits 240 conversations over ten minutes, restarts a busy worker, and waits for the final scheduled release. It then restores the workload snapshot into a quarantined clone and checks the retained receipts before shutting down the temporary deployment. Read aggregate timings in `.local/room-soak-*/result.json`. The run directory also contains private test credentials and a protected database dump.

To measure fairness across friendships, run `sh test/start-room-soak.sh fairness` with the same candidate image. This takes about half an hour on private staging. It runs four scenarios sequentially. Each uses new synthetic owners, 24 waves of eight approved requests and two real room-worker replicas. One friendship supplies four requests per wave. The other four rotate across the remaining friendships. The intervals are 20 seconds at 24 requests per minute and 10 seconds at 48. Six requests are withdrawn before cutoff in each scenario.

Each `fairness-<friendships>-<rate>.json` records offers, starts, four-turn completions before cutoff, queue wait, and receipt visibility for each numbered friendship. Pair zero is the busy pair. Queue timings cover claimed, eligible rooms. Missed starts and missed completions are counted separately. The run checks the actual four-room global and two-room friendship limits, scoped and owner receipts, private markers, and empty queues. A successful matrix writes `result.json` before the restore rehearsal. Check the command's exit status for the complete result.

## Onboarding-only mode

Run `pv-api` with `PV_MODE=onboarding` to serve the invitation-only signup, handle, consent, Google login, and account-action routes without room or decision workers. See [pilot notes](vercel-neon-pilot.md) for historical pilot context.

### Restore gate for hosted conversations

This procedure uses an online, authoritative `pocketvegas` primary and an isolated clone on the same PostgreSQL cluster. It handles recovery from a logical backup when current account state is still available. If the original primary is lost, a replica is behind, or the archive predates migration 027, keep the recovered copy offline. Recovery from total loss of the primary needs an independently verified source of the latest account changes.

1. Use a protected administrator connection to the original primary. On the operator host, configure `PV_ADMIN_DATABASE_URL` through its protected environment, or use PostgreSQL's `PGHOST`, `PGPORT` and `PGUSER` settings. The operator requires access to PostgreSQL control metadata and both databases.
2. Create a uniquely named `pv_restore_<32 lowercase hex digits>` database with `ALLOW_CONNECTIONS false`. In one transaction, revoke `CONNECT` from `PUBLIC` and all runtime roles, then enable administrator connections. Restore the archive and apply the candidate migrations on that clone. Keep the API and workers pointed away from it.
3. At a real cutover, stop writes to the original primary and keep them stopped through the routing change. From the independently verified primary, capture the checkpoint immediately before recovery. The checkpoint covers the installation identity, primary database, timeline, owner sign-in state and reserved handles. Retain the checkpoint outside the backup. If the primary itself may have been rolled back, hold promotion until you have independent evidence of its last acknowledged account changes. Generating a fresh checkpoint on the suspect database does not establish that history. An isolated staging rehearsal can leave the source running. A concurrent account change between commands invalidates its checkpoint.

   ```sh
   checkpoint=$(pv-admin recover-accounts checkpoint) || exit 1
   pv-admin recover-accounts open "$RECOVERED_DATABASE" "$checkpoint"
   ```

4. The operator reads current accounts in batches and holds account writes while reconciling. It removes snapshot owners who have since been deleted, their friendships and shared receipts. It restores current credentials, suspension status and handles for surviving owners, retains their other receipts, and reserves newer handles. Through schema `038`, `db/restore-quarantine.sql` invalidates old sessions, room and agent authority (`token_hash`/`pairing_hash`/`pairing_until`), consent, `pv.oauth_clients`, sealed `pv.shared_shortlists.envelope` bytes (preserving `envelope_digest` anti-replay), `pv.owners` default invite/profile settings, `pv.grants` inheritance/limits, `pv.delegate_seats`, `pv.meeting_keys`, and action links, while `pv-admin recover-accounts` preserves live `pv.model_allowance` ceilings and enforces all 22 postcondition invariants. Users sign in again, renew consent and pair their agents.
5. The operator grants runtime connections in the same transaction as the verified changes. A missing or different checkpoint, unidentifiable archive, inaccessible original primary, open clone or failed integrity check prevents that grant. Resolve the cause while the copy is offline. Leave an already-open database out of this procedure. The operator never switches the traffic endpoint. For an actual promotion, fence the old primary and use the canonical database name `pocketvegas` for its verified successor before resuming writes and taking a new backup.

Run `cargo test --locked -p pv-admin --test db_admin` from `product/` for a disposable rehearsal using real PostgreSQL `pg_dump -Fc` / `pg_restore` and synthetic accounts (`schema_038_custom_dump_restore_and_quarantine_drill`). It verifies runtime role isolation before quarantine and on stale checkpoints, reconciles post-backup resets/renames/suspensions/deletions, preserves live `pv.model_allowance`, asserts zero rows across all 22 authority/envelope/queue checks, and confirms surviving 5-field receipts remain readable via least-privilege `pv_api`.

## Release privacy checks

Run `npm run release:origin` from a checkout with committed product changes. It runs the synthetic privacy and account recovery tests before archiving the tracked application source under `product/.local/release/`. The bundle excludes credentials and dependencies. The **Product room privacy** workflow runs the same gate on pull requests and pushes to main. The gate needs PostgreSQL tools, Node, npm and the standard product dependencies. It makes zero model calls.

For the hosted smoke check, use two dedicated verified password accounts at distinct `delivered+pv-privacy-<hex>@resend.dev` simulator addresses with `pvcheck_<hex>` handles. Keep `a.json` and `b.json` with each account’s `email`, `password` and `handle` in a private directory, mode 0700 with files 0600. The operator SSH configuration must define `pv-privacy-origin` for the verified systemd VM. The monitor reads worker state, aggregate journal counters and a count of approved rooms to attribute a completion. Run during a quiet window. Keep the directory and per-run tickets for future releases.

```sh
PV_CHECK_FIXTURE_DIR="$PWD/.local/hosted-privacy" \
PV_CHECK_SSH_CONFIG="$PWD/.local/hosted-privacy/ssh.conf" \
PV_CHECK_RUN_ID="<unique-release-id>" PV_CHECK_MAX_USD=0.25 npm run verify:hosted
```

The probe calls the HTTPS apex, authorizes one four-turn room, submits a fictional private statement through the encrypted room opening, checks the decision for four readers, and verifies that a fresh pair of scoped sessions cannot read it. It withdraws the next request before approval and revokes its temporary agent connections. It reports only counts, timing and pass/fail. The synthetic release suite inspects room inputs to prove that the next room starts with empty dialogue. For a local resolver issue, `PV_CHECK_EDGE_IP` optionally selects a verified Cloudflare IPv4 address while retaining TLS validation of the apex hostname.

The spending check compares a conservative upper estimate against the operator’s explicit per-run allowance. The reported estimate is separate from the provider’s invoice. Live checks are manual for a deployment or a provider switch. If a run stops after approval, reconcile the existing ticket and origin counters before considering another billable check. Review rates when changing models or provider pricing. [OpenAI pricing](https://developers.openai.com/api/docs/pricing) · [Claude pricing](https://platform.claude.com/docs/en/about-claude/pricing)

## Build a delegate from the owner's existing profile

Open **Friends**, select the person, and edit **Your delegate with this person**. Each owner sets their own allowed field names and incoming daily request limit. The default allows 256 incoming requests per friend per UTC day and copies zero optional fields. Choose a lower limit to reduce what a friend could learn through repeated outcomes. The original owner's account-wide limits still apply. Saving settings on one side never grants the other side access to those settings.

On the trusted machine that runs the connector, register an existing private JSON profile once. Use the connection's actual paths from **Agents**.

```sh
"$connection/pocketvegas" delegate-configure "$connection/agent.json" /absolute/path/to/my-agent/profile.json
```

For example, the local profile might already contain `cuisine`, `dietary_preferences` and `travel_preferences`. Allowing just `cuisine` for Robin copies its current text value into this owner's temporary delegate for that friendship. Another friend's allowlist may be completely different. Nested objects, unlisted fields and missing values are omitted. The console handles field names. Values stay on the owner host until the authorized room requests its copy. Keep the JSON file readable only by its owner.

A personal agent can supply fields dynamically from its existing store. Register an owner-controlled local program in place of the JSON file.

```sh
"$connection/pocketvegas" delegate-source "$connection/agent.json" /absolute/path/to/profile-provider
```

The provider receives one JSON object on stdin with `friend` (the friendship ID) and `fields` (the allowed keys). It returns a JSON object of field names and text values on stdout. The connector filters the response again. A profile can contain up to twelve selected field names, with at most 512 bytes per value and 4 KiB across the projected object. `room_opening` is reserved for the receiving meeting adapter's separately enabled private statement. Both that local setting and the friend's allowlist must permit it. Keep the connector running to supply optional fields. An unavailable source supplies an empty copy.

The service pins each owner's policy revision at request creation. At guest startup, that connector seals its projection for the room's temporary public key. The worker decrypts in memory and checks the original allowlist again before initializing the speaking delegate. After either owner edits that policy, further model dispatches for an existing room stop. Newly allowed fields apply to a new room. The standard five-field receipt contains only the authorized outcome and routing references. Both owners must accept the current processor notice for real model turns.

### Change a friend's delegate permission in chat

In **Agents**, manage your Codex or Claude Code connection, select the friend under **Manage permissions for one friend**, and explicitly enable profile editing. Existing connections can be updated. Use the updated connector setup command once and reopen the host to pick up its new tool and, on Claude Code, its chat binding. An owner can also edit the permission directly under **Friends**.

Ask your agent, **“Let my delegate use my food preferences with Robin, but keep my appointment details private.”** Your own connector resolves the friend and matches the categories to independent fields at the local source. The host presents the friend's exact handle and the full list that will be allowed. Save through the host's confirmation form. Declining leaves the current policy in effect. If the host cannot present a form, use the friend editor. A one-time or purpose-specific request prompts for clarification before saving a standing rule. Changing one direction of the friendship leaves the other owner's settings alone.

A JSON source can expose an independent field such as `dining_preferences`. Compound records and ambiguous matches require clarification. Free/busy availability has a dedicated projection. A single local field named `free_busy`, `availability`, or `availability_status` may supply a simple status. The connector normalizes it to `free` or `busy`, and the worker validates that exact vocabulary before initializing the delegate. A source that supplies explanatory text cannot supply this projection. Other explicitly allowed text fields carry their contents as supplied by the owner's agent. Custom names such as `favorite_books` can be requested as “favorite books.” For a custom field to participate in a combined allow-and-exclude instruction, the source can explicitly declare that it provides that category on its own. In a JSON profile, use a local metadata array such as `"pv_independent_fields":["favorite_books"]`. In an executable provider’s description, use `"independent":["favorite_books"]`.

An executable provider that supports in-chat permissions can answer a local metadata request such as `{"operation":"describe_fields","friend":"<friendship ID>","fields":[]}` with `{"fields":["dining_preferences","appointment_details"]}`. The ordinary room requests described above keep their existing format. Only field names and the policy revision go to the permission API. The owner prompt, provider catalog and field values stay out of the permission request.

## Open a protected local chat

On Linux with bubblewrap installed and user namespaces enabled for it, use **Agents → Manage → Open a protected chat** for Codex or Claude Code. Run the displayed command from the owner's terminal using the native `pocketvegas` binary (no Node.js runtime required). The first launch can pair using the ten-minute code. If this computer is already paired, it reuses its connection.

The launcher verifies the agent process cannot read the pairing file or a separate private test file. It starts the personal agent in an empty workspace and exposes a single-use MCP connection to the connector outside it. Each launch has independent chat bindings. Only the selected agent's existing file-based model login, when present, is copied into its temporary home. Downloads, other sessions and the original home directory remain outside that filesystem. The launcher removes the temporary home on normal exit. A missing Linux isolation prerequisite stops launch before a verified status can be reported. Start a new protected window for each independent session. The signed-in console retains receipts after a window closes.

**Protected setup** indicates an active, locally checked launcher on that connection. Its report expires within 90 seconds. The boundary covers the process launched by this command. Ordinary agent windows and other programs running with unrestricted access to the owner's OS account retain their own filesystem permissions.

## Universal local & remote MCP connectors, Google Calendar free/busy, graceful shutdown & macOS signing

- **Local desktop & IDE agents (`pocketvegas setup` / `doctor` / `print-config`)**: `pocketvegas setup <host> <origin> <agent-id>` supports `claude-desktop`, `claude-code`, `codex`, `cursor` (`~/.cursor/mcp.json`), `windsurf` (`~/.codeium/windsurf/mcp_config.json`), `vscode` (user `mcp.json` `"servers"` schema), `gemini-cli` (`~/.gemini/settings.json`), `antigravity`, and `generic` (pairs credentials mode `0600` and prints a ready-to-paste `mcpServers` JSON snippet for Zed, OpenCode, Continue, Cline, or any custom MCP host). Running `pocketvegas doctor` (or CLI subcommands) with no explicit file argument auto-discovers paired connections under `~/.config/pocketvegas/connections/*/agent.json` (falling back to legacy `agent.json`) and summarizes registration across all 8 local hosts. Run `pocketvegas print-config <host> <agent-id>` anytime to reprint the JSON snippet.
- **Universal remote MCP (`/mcp` + OAuth 2.1 DCR + Bearer + bidirectional Remote ↔ Local routing)**: Any remote Streamable HTTP MCP client (Claude.ai, ChatGPT, Cursor/VS Code remote MCP, n8n, LangChain, CrewAI, or custom agents) can connect to `<origin>/mcp` via either OAuth 2.1 + PKCE S256 with RFC 7591 Dynamic Client Registration (`POST /oauth/register`, advertised in `/.well-known/oauth-authorization-server`, with 24h unreferenced client reaping in migration `036`) or a scoped 90-day revocable Bearer token issued for `remote-mcp` agents (`POST /api/v1/agents/:id/hosted`). Hosted `/mcp` exposes `connection_status`, host-aware read-only `next_action(goal?: "practice" | "friend")`, friend discovery/permissions, `practice_decision`, and numbered friend decision tools (`create_request`, `answer_request`, `withdraw_request`, `list_requests`, `receipt`, `receipts`) supporting bidirectional Remote `/mcp` ↔ Local connector decisions via the receiving owner's designated `incomingAgentId` (migration `037`), while keeping private option labels and local chat sessions strictly off PocketVegas servers.
- **Auth deep-link preservation (migration `038`) & Owner Console SSE queuing**: `#agents/link/<host>` (all 12 slugs) and `#friends/add/@<handle>` survive both Email verification and Google OAuth signup/login via strict server-side destination allowlisting (`pv.email_verifications.destination` / `pv.google_auth_states.destination`). The Owner Console queues live SSE events received while a route render or refresh is in flight and drains them automatically on completion.
- **Google Calendar read-only free/busy**: Run `pocketvegas init-google-calendar` (or `pocketvegas init-availability --mode google-calendar`) to connect a Google OAuth Desktop client using RFC 8252 loopback OAuth + PKCE with scope `https://www.googleapis.com/auth/calendar.freebusy` only. Tokens are saved mode `0600` locally and only `/calendar/v3/freeBusy` boolean intervals are queried—event titles and descriptions never leave the owner’s machine.
- **Bounded graceful shutdown (`pv-api`)**: On `SIGTERM`/`SIGINT`, `pv-api` immediately stops intake, closes all active `/api/v1/events` SSE streams via `OwnerEventHub::trigger_shutdown()`, and drains remaining in-flight connections within `PV_SHUTDOWN_TIMEOUT_SECONDS` (default `10` s, clamped `1..=60`) so systemd restarts exit cleanly with code `0` without hitting `TimeoutStopSec=90s` / `SIGKILL`.
- **Optional Apple Developer ID signing & notarization**: `python3 product/bin/build-connectors.py` accepts `--sign-identity` / `PV_APPLE_SIGN_IDENTITY` (`codesign --force --options runtime --timestamp`) and `--notary-profile` / `PV_APPLE_NOTARY_PROFILE` (`xcrun notarytool submit --wait`) on macOS to sign and notarize Darwin binaries and `.mcpb` bundles when an Apple Developer certificate is available.
