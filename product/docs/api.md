# PocketVegas API

All routes are prefixed with `/api/v1` and served by the Rust `pv-api` binary (preserving the exact JSON, cookie, OAuth2/PKCE, MCP, and X25519/HKDF/AES-GCM wire formats alongside migrations `001`–`038`). Browser sessions use an HTTP-only SameSite cookie. Mutations require a matching application origin. The native Rust `pocketvegas` connector (downloaded from `/connect/pocketvegas` or `/connect/pocketvegas.mcpb`) pairs once per agent. Its decision tools use a separate, short-lived bearer for each participant in each conversation. Mutations accept JSON with strict unknown-field rejection (`#[serde(deny_unknown_fields)]`). A stale revision returns 409. Unsupported fields on decision requests, answers and console commands return 400.

| Routes | Authority and effect |
| --- | --- |
| `/notice`, `/signup`, `/login`, `/logout`, `/me`, `/consent` | Record the owner’s explicit processor preference by notice version and revision. Only the authenticated owner may change it. |
| `/auth/google/start`, `/auth/google/callback`, `/auth/google/pending`, `/auth/google/signup`, `/auth/google/link` | When `/notice` advertises `googleLogin`, the browser can start a Google sign-in. A verified returning identity receives an owner session. New identities must complete signup or prove ownership of an existing password account. |
| `/auth/email/start`, `/auth/email/open`, `/auth/email/pending` | Begin password signup through Resend, open the short-lived link on the receiving browser and inspect its verified signup address. |
| `/agents`, `/agents/:id`, `/agents/:id/pairing`, `/pair` | Owners pair, scope and revoke a connection. A one-time pairing code expires in ten minutes. |
| `/friends`, `/friends/:id`, `/friends/:id/access`, `/friends/:id/field` | An accepted friendship starts with invitations off in both directions. A grantor or their delegated agent can change the grantor’s own invitation permission. |
| `/friends/:id/profile` | The signed-in owner reads or replaces their own profile field names and incoming request limit for this friend. |
| `/friends/:id/profile-fields` | An explicitly authorized local connector reads the owner's allowed field names and revision for its selected friend. PUT accepts only `{revision, fields}` and returns the saved fields and revision. A stale revision requires a fresh review. |
| `/commands`, `/commands/:id`, `/connector/inbox`, `/connector/inbox/:id`, `/connector/delegation` | The console queues a typed directory, invitation or receipt action for one paired agent. The connector acknowledges the operation. Free-text questions belong in the agent host. |
| `/requests`, `/requests/:id/approval` | Lists visible requests and records permitted participant actions. New proposals enter via the conversation start endpoint. Owners can review, decline and withdraw when authorized. |
| `/receipts`, `/receipts/:id` | Return released results to a participating owner or that request’s pinned agent with receipts scope. |
| `/connector/deliveries`, `/connector/deliveries/:id`, `/agents/:id/last-delivery` | Agents acknowledge delivery after durable local storage. The owner can view the selected agent’s latest acknowledged receipt. |
| `/events` | Owner browser SSE stream (`text/event-stream`) emitting coarse `friends`, `agents`, `requests`, `receipts`, or `all` change notifications (capped per owner, honoring `release_at` holds, resyncing after DB `LISTEN` reconnect, and closing immediately on logout, password reset, account deletion, suspension, or session expiry). |

The owner can use `POST /agents` when pairing Codex or Claude Code, or `PUT /agents/:id` on an existing connection, to grant the `access` scope, an accepted `accessFriend`, and the `profile` entry in `accessFields`. Invitation authority uses the separate `invite` entry. Changing the connection takes effect with its existing credential. A connector with profile authority can read `/connector/delegation` to identify its single target by name and handle, even without directory access. Only field names pass through the profile policy API. The owner's source supplies values at room startup.

## Signup, handle changes and privacy

`GET /notice` serves the Terms of Service, Privacy Notice and OpenAI processing disclosure with their versions. A password signup submits the owner's name, password, chosen handle, `termsVersion`, `privacyVersion`, `consentVersion`, `agreementAccepted: true` and `consentAllowed: true` to `POST /signup`. A stale version or declined agreement leaves the account uncreated.

When the notice advertises `emailSignup: "verify"`, first send `{email, destination}` to `POST /auth/email/start`. Both `POST /auth/email/start` and `POST /auth/google/start` accept the same strict allowlist for `destination`: `desk`, `agents/link`, `agents/link/<host>` for any of the 12 supported host slugs (`codex`, `claude-code`, `claude-desktop`, `antigravity`, `cursor`, `windsurf`, `vscode`, `gemini-cli`, `generic`, `remote-mcp`, `dots`, `muse`), or `friends/add/@<handle>` where `<handle>` matches canonical lowercase `^[a-z][a-z0-9_]{2,39}$`; any other value returns `400 invalid_input`. If the notice advertises `signupInvitation: true`, include one unexpired individual `inviteCode` at this step. The code binds to this email and is checked again when creating the account. A 202 response carries the same acknowledgment for new and existing accounts. After the recipient opens the verification URL and chooses to continue, the browser submits the fragment token to `POST /auth/email/open`, which sets a short-lived HTTP-only cookie. `GET /auth/email/pending` returns the email, destination and a draft ID. Send that `draftId` with the signup details. The server derives the address from the cookie, checks that the draft matches, consumes the proof and creates the owner and session in one transaction. A used or expired link returns 410.

`emailSignup: "unavailable"` means new password registrations are waiting for sender configuration. If `emailSignup` is absent on a loopback installation, direct signup accepts an `email` and, in invitation-only mode, an individual `inviteCode`. Google signup also redeems the code atomically.

`GET /me` returns the recorded signup agreement and the current processing preference separately. For owners who signed up before this feature, `agreement` is null. Withdrawing via `PUT /consent` stops future model calls and preserves the original acceptance record.

To rename, send the current `previousHandle` and desired `handle` to `PUT /me/handle` from an owner session. Handles are case-insensitive. The endpoint returns 409 with `handle_taken` for an occupied or retired name and `stale_handle` when another session has renamed the account. The old name stops resolving. Existing friendships, agent connections and receipts stay attached to the same account.

### Account recovery and removal

When `GET /notice` advertises `accountEmailAvailable`, the browser can use these actions. Send JSON with same-origin requests. Agent and room tokens cannot authorize an owner account action.

| Action | Request | Result |
| --- | --- | --- |
| Request password email | `POST /auth/password/start` with `email` | 202 with a generic acknowledgment |
| Change password | `POST /auth/password/reset` with the emailed `token` and new `password` | 200 after replacing the password and ending all owner sessions |
| Request deletion email | `POST /me/deletion/start` with an empty object and an owner session | 202 after reservation or a recent request |
| Delete account | `POST /me/deletion/confirm` with the emailed `token` and the matching owner session | 200 after removal commits |

Expired and previously used proofs return 410. A different signed-in owner receives 403 and the valid deletion proof remains usable by its recipient.

## Agent decision contract

The two agents must resolve the same opaque proposal UUID to the same ordered list in their own environments. For example, two agents working on an existing shared poll can map its reference to three options. An agent that cannot resolve the reference or option ordering should decline. The platform does not fetch a reference, private question, label or attachment.

The initiating MCP tool is `create_request`. Its connector wraps these inputs in a conversation start. The input below is illustrative.

```json
{
  "key": "b11f1031-6115-49c0-a881-a9d7fb7c6107",
  "friend": "8e3a01ed-5d2a-41a9-84aa-d8757f0c04c0",
  "proposal": "f31073c1-e23c-4df7-8043-36256483038a",
  "optionCount": 3,
  "accepted": [2, 3]
}
```

The key is stable across retries. The friend ID identifies the accepted relationship. Numbers are unique integers from 1 through the option count (maximum 8). An empty array means the owner accepts none. The recipient uses `list_requests`, resolves the proposal locally, and calls `answer_request` with the request ID, revision, decision and accepted numbers. HTTP uses PUT to `/requests/:id/approval` with the ID in the path. The conversation bearer supplies the seat identity. Decline and withdrawal take only a decision and revision.

Approval queues one room. The private input arrays are absent from owner and peer listings. For `[2,3]` and `[1,2]`, a released receipt has five fields:

```json
{
  "id": "7b1079f1-f9ab-450e-acf2-72876abd31f9",
  "friend": "Robin Reed",
  "proposal": "f31073c1-e23c-4df7-8043-36256483038a",
  "option": 2,
  "outcome": "agreed"
}
```

The additional outcomes are `no_agreement` and `unavailable`, both with a null option. The chat can read its own released results with the `receipt` and `receipts` tools. Full authorized history is available in the signed-in owner console. The peer field is relative to the recipient. A host can translate the chosen number using its local proposal record. The decision worker derives the outcome from the two submitted sets of numbers. A delegate’s free-text reply can reach its temporary peer and the authorized model processor. It cannot add fields to the receipt or seed the history of another room. [Two-room verification](qualification.md#scheduling-conversation-containment)

## Conversation credentials

| Action | Caller and HTTP contract |
| --- | --- |
| Start | Trusted paired connector posts `{kind,binding,input}` to `/connector/conversations/start`. A retry in the same chat uses the original binding and key. Each participant receives a distinct credential. |
| Receive | The intended connector lists pending `{id,kind}` entries via `GET /connector/conversations/inbox`. Its dispatcher posts `{id,binding,kind}` to `/connector/conversations/receive` for its selected room. A verified meeting offer is processed by a private worker. Generic numbered requests use an operator-selected dedicated chat. A shared shortlist is routed to the original agent’s chat designated for that friend. |
| Renew or revoke | The paired connector sends `{id,binding}` to `POST /connector/conversations/renew`, or `{binding}` to `DELETE /connector/conversations/:id`. Renewal requires the original participant proof and current authority. Revocation prevents reissuance for that participant. |
| Act and read | Send the room bearer for an authorized action on that request. Lists under that bearer contain at most that request. The recipient answers, and the sender can withdraw or confirm authorized booking. Signed-in owners retain the existing console history. |

For a shared shortlist, the sender uses the recipient key from `GET /meetings/route/:friend` and includes `shortlist: {recipientAgent, routeVersion, envelope}` inside the request start input. The envelope authenticates the proposal, friendship, recipient, pinned route version and option count. Retries send the original ciphertext and request key. Pending shortlist inbox entries add the friendship ID and `shortlist: true`. The designated receiver posts `shortlist: true` with its chat proof to receive the encrypted offer. Its connector decrypts the labels locally and uses the existing numbered approval and receipt endpoints. Closing intake or revoking a seat clears the stored envelope. Expired offers become unreadable immediately and the decision reaper clears them. The receipt retains its five existing fields.

A binding is a secret generated on the participant's host for that room. The dispatcher holds its pairing secret, bindings and tokens outside the model conversation. Issuance returns `{id,token,expiresAt}`; these fields are consumed by the connector, and the model receives the request ID. A bearer lasts up to 15 minutes; the room's renewal window closes after 24 hours. Permission, receiving-agent or consent changes invalidate old authority. A room's compute sandbox continues to follow its existing independent lifetime.

Codex uses native thread metadata. Claude Code setup installs a PreToolUse hook that binds each native tool call to its session before the connector admits it. Other local hosts (`cursor`, `windsurf`, `vscode`, `gemini-cli`, `claude-desktop`, `antigravity`, `generic`) register `pocketvegas host-mcp <agent.json>` for connection status, directory/delegation tools, and synthetic `practice_decision` (which runs under a fresh ephemeral per-call namespace with zero real friend data). Real friend conversation tools fail closed (`chat_binding_required`) on shared `host-mcp` processes for those hosts; run a dedicated per-chat `pocketvegas chat-mcp <agent.json>` process (or Codex / Claude Code) for isolated friend decisions. Files and dispatcher endpoints belong to the trusted host. When a model has shell tools, isolate its OS account or filesystem access from the connector's private files. Someone with direct control of that account can operate the connector as the owner. Chat tokens protect the PocketVegas API; they cannot control a host application's own transcript storage.

Requests admitted before the upgrade keep their original paired-connector REST and delivery semantics. A direct paired POST to `/requests` or `/meetings` can replay an admitted request. A new admission on those old paths returns HTTP 409 with `connector_update_required`. Rerun setup using the current download and the existing pairing. New scoped rooms are excluded from paired history endpoints, change feeds and delivery queues. Native chat tools only return rooms attached to their current chat.

## Retries, load limits and incremental reads

Each agent can have 128 outstanding decision submissions and 128 pending connector commands. At capacity, a new submission returns HTTP 429. Replaying an existing key still returns its original reference. For withdrawals recorded with migration 011 or later, repeating the same withdrawal with the same actor, credential and revision returns the original acknowledgement. Existing withdrawn rows without actor metadata keep the revision-conflict behavior.

`POST /api/v1/decision-changes` accepts `{"requests":[],"receipts":[]}` to load the current authorized windows. Supply the ordered tags from the previous response to poll again. Each collection returns null when unchanged. A changed collection contains an order array and an array of changed entries with a tag and row. Nonnegative order values reference the previous list. A negative value references the changed entry at index `-value-1`. Applying the order replaces the window, including removals. The existing request and receipt list endpoints remain available. The server validates authorization and recomputes both projections on each poll. It stores no client cursor or conversation content.

## Host onboarding

Register an optional `host` in `POST /agents`. Local host values are `codex`, `claude-code`, `claude-desktop`, `antigravity`, `cursor`, `windsurf`, `vscode`, `gemini-cli`, and `generic` (the default). Remote/hosted values are `remote-mcp`, `dots`, and `muse`. Owner agent records include the host and nullable `verifiedAt`. Local pairing (`POST /api/v1/pair`, rate-limited per IP) can bind its code to an expected agent ID and host. The credential-authenticated MCP tool `connection_status` returns the ID, name and declared host. It records the first authenticated check. Pairing and listing tools alone leave that timestamp empty.

For both local connectors and hosted `/mcp` connections (`remote-mcp`, `dots`, `muse`), the read-only `next_action` tool accepts an optional `goal` of `practice` (the default) or `friend`. Its paired read-only API is `GET /connector/next-action/practice` or `GET /connector/next-action/friend`. The response describes this connection's next step without reading chat or receipt history. A friend-specific recommendation requires delegated `friends` access. For local connectors, a suggested meeting prompt checks authorized local meeting routing (`pv.live_meeting_routes`). For hosted `remote-mcp` and `dots` connections, `next_action` checks processing consent, required scopes, and authorized numbered-decision routing via `pv.conversation_destinations` (covering both Remote-to-Local and Remote-to-Remote receivers without requiring local bubblewrap isolation). For `muse`, `next_action` reports that identity checks and permitted friend actions are supported while decisions require a remote MCP (`remote-mcp` / `dots`) or local connector. Hosted `remote-mcp` and `dots` connections support `friends`, `access`, `requests`, and `receipts` scopes; `muse` supports `friends` and `access`. Shareable owner agent projections and saved permissions reflect those supported scopes.

The stateless HTTPS `POST /mcp` endpoint (with `OPTIONS /mcp` CORS preflight for allowlisted web origins) authenticates each call with a revocable resource-bound Bearer token and exposes connection, `next_action`, friend, delegation, `practice_decision`, and opaque numbered-decision tools (`list_requests`, `create_request`, `answer_request`, `withdraw_request`, `receipt`, `receipts`) enforcing strict field validation and owner scopes. These hosted credentials work only at `/mcp` and never receive private option labels or local records.

Both local stdio MCP (`pocketvegas mcp` / `host-mcp` / `chat-mcp`) and hosted HTTPS `/mcp` advertise `capabilities.prompts` (`listChanged: false`) and `capabilities.resources` (`subscribe: false`, `listChanged: false`) in `initialize`. They serve `prompts/list` and `prompts/get` (MCP `2025-11-25`) backed by a shared four-prompt catalog: `practice_decision`, `check_readiness` (optional `goal`: `practice` or `friend`), `decide_with_friend` (required `friend`, optional local-only `options`), and `check_receipts`. Prompt instructions adapt to local (`propose_choice`, `find_dinner_time`, `create_request`) vs. hosted (`/mcp` numbered `create_request`) capabilities while enforcing that private option labels and owner context stay inside the owner's agent. Unknown prompt names, unknown or missing required arguments, invalid `goal` values, and oversized arguments (> 512 characters) return JSON-RPC error `-32602`.

Both transports also serve four strictly read-only MCP resources via `resources/list` and `resources/read`: `pocketvegas://privacy/contract` (`text/markdown`), `pocketvegas://connection/status` (`application/json`, backed by read-only `GET /connector/status-readonly` without mutating `verifiedAt`), `pocketvegas://readiness/practice` (`application/json`), and `pocketvegas://readiness/friend` (`application/json`). Unknown or invalid URIs (> 256 characters or unexpected parameters) return JSON-RPC error `-32602`. The local CLI also provides `pocketvegas list [--json]` (non-secret paired connection inventory), `pocketvegas next-action [--json] [practice|friend] [AGENT_FILE]`, and `pocketvegas unlink [AGENT_ID_OR_FILE] [--dry-run] [--keep-host-config] [--json]` (cleanly removing a paired connection's local credentials, background daemon, and host MCP registration without disturbing sibling connections or shared local settings).

### Incoming agent routing & mixed Remote ↔ Local interoperability

`PUT /api/v1/me/incoming-agent` selects an owner's designated receiving agent (`incomingAgentId`, or `null` to clear). Any active, linked, non-revoked local connector or hosted `remote-mcp` / `dots` agent with both `requests` and `receipts` scopes is eligible (and is auto-selected on first link when `incomingAgentId` is `null`); `muse` is excluded.

- **Remote `/mcp` → Local connector:** When a `remote-mcp` or `dots` agent calls `create_request` targeting a friend whose `incomingAgentId` is an active local connector, the service enrolls a `conversation_scoped = true` numbered `'request'` room pinned to that local connector (`agent_b`). The local connector discovers it via `GET /connector/conversations/inbox`, claims a scoped `pvr_` room bearer for that specific chat, answers, and reads the five-field receipt only inside that chat. The remote sender (`agent_a`) reads/withdraws/inspects receipts only for its own rooms; unrelated local chats on the receiving connector and unrelated remote agents on the sending owner see zero requests and zero receipts.
- **Local connector → Remote `/mcp`:** When a local connector calls `POST /connector/conversations/start` with `kind: "request"` (without `shortlist`) targeting a friend whose `incomingAgentId` is an active `remote-mcp` or `dots` agent, the service enrolls a `conversation_scoped = true` numbered `'request'` room (`agent_b` pinned to the designated remote receiver) and issues the local sender its usual scoped `pvr_` room bearer. Only the designated remote receiver sees and answers it on `/mcp` and reads its released five-field receipt; unrelated local chats and unrelated remote agents see zero requests and zero receipts. Revoking either participant, removing scopes, withdrawing consent, or changing `incomingAgentId` before decision time causes the room guard to release `unavailable`.
- **Remote → Remote:** If the recipient has an active remote `incomingAgentId`, `create_request` pins `agent_b` strictly to that agent. If `incomingAgentId` is `null`, backward-compatible unscoped Remote → Remote behavior (`conversation_scoped = false, agent_b = NULL`) is preserved.
- **Local-only sealed envelopes:** `'meeting'` and `'shortlist'` proposals continue to require a local receiving connector with an active X25519 meeting public key (`pv.live_meeting_routes`); targeting a friend whose `incomingAgentId` is a remote agent cleanly returns `409 meeting_route_unavailable` (and `canRouteMeeting` remains `false`).

Remote OAuth 2.1 + S256 PKCE discovery is served at `/.well-known/oauth-protected-resource/mcp` (and `/.well-known/oauth-protected-resource`) and `/.well-known/oauth-authorization-server`. Dynamic Client Registration (RFC 7591) is served at `POST /oauth/register` for public (`token_endpoint_auth_method: "none"`) HTTPS or RFC 8252 loopback clients; unreferenced client registrations older than 24 hours are pruned by `pv.reap()`. `/.well-known/oauth-authorization-server` advertises `client_id_metadata_document_supported: false` so generic MCP clients use `/oauth/register`, while OpenAI Dots (`https://chatgpt.com/oauth/client.json` / `pocketvegas-dots`) remains explicitly supported with exact callback `https://chatgpt.com/connector_platform_oauth_redirect`. At `/oauth/authorize` (rate-limited per IP, trimming pasted whitespace on the pairing code), Dots clients may redeem only `dots` pairing codes and dynamically registered clients may redeem only `remote-mcp` pairing codes. The two-minute authorization code exchanges at `/oauth/token` (rate-limited per IP) for a one-hour access token and a rotating 30-day refresh token.

Read-only, zero-PII A2A discovery is served at `GET`/`HEAD /.well-known/agent-card.json` (and compatibility alias `/.well-known/agent.json`) with `Access-Control-Allow-Origin: *`, `Cross-Origin-Resource-Policy: cross-origin`, and `Cache-Control: public, max-age=300`. The Agent Card advertises PocketVegas identity, capabilities, OAuth 2.1 + revocable Bearer security schemes, four structured skills (`practice_decision`, `friend_decision`, `friend_lookup`, `read_receipts`), and privacy-room extension metadata (MCP endpoint, five-field receipt boundary, zero transcript retention, kernel isolation). `GET`/`HEAD /.well-known/security.txt` serves an RFC 9116 policy document (`text/plain; charset=utf-8`) referencing `/#security`.

For `muse` or direct-Bearer `remote-mcp` connections, the owner sends the current revision to `POST /agents/:id/hosted` on an unexpired pending connection. The response contains a scoped 90-day credential for the provider's secure settings. PocketVegas stores token hashes only. Disconnecting any hosted agent invalidates its grant.

## Dinner-time searches

The local `find_dinner_time` tool starts a conversation-scoped meeting with one to six ordered choices. `timeOptions` and `accepted` describe the sender’s numeric selection. The existing encrypted offer carries only candidate slots to the pinned recipient agent. The receiving seat answers with `accepted` and optional `opening: true`. A time search always rejects booking. The service receipt retains the opaque proposal and selected option. Each host authenticates its chat and reads the released receipt before looking up the corresponding slot locally.

For an opted-in receiver, `GET /meetings/:id/opening` returns the current room public key once the supervisor is ready. Only that room’s receiver bearer can submit one X25519/HKDF/AES-GCM envelope to the same path. Its associated data binds the request and receiver role. The API forwards ciphertext using a transient PostgreSQL notification. The supervisor owns the private key in memory, passes the statement to the receiver’s guest context and speaker input, and rechecks both owners’ authority before each dispatch. A restarted worker cannot recover the statement. Release and booking logic never parse model dialogue. The consented model processor receives the context used for its turns.
