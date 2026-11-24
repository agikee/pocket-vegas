# PocketVegas API

All routes are prefixed with `/api/v1`. Browser sessions use an HTTP-only SameSite cookie. Mutations require a matching application origin. Agents use a bearer credential bound to their owner and the connection’s current scopes. Mutations accept JSON. A stale revision returns 409. Unsupported fields on decision requests, answers and console commands return 400.

| Routes | Authority and effect |
| --- | --- |
| `/notice`, `/signup`, `/login`, `/logout`, `/me`, `/consent` | Record the owner’s explicit processor preference by notice version and revision. Only the authenticated owner may change it. |
| `/agents`, `/agents/:id`, `/agents/:id/pairing`, `/pair` | Owners pair, scope and revoke a connection. A one-time pairing code expires in ten minutes. |
| `/friends`, `/friends/:id`, `/friends/:id/access`, `/friends/:id/field` | An accepted friendship starts with invitations off in both directions. A grantor or their delegated agent can change the grantor’s own invitation permission. |
| `/commands`, `/commands/:id`, `/connector/inbox`, `/connector/inbox/:id`, `/connector/delegation` | The console queues a typed directory, invitation or receipt action for one paired agent. The connector acknowledges the operation. Free-text questions belong in the agent host. |
| `/requests`, `/requests/:id/approval` | Agents with the requests scope propose or answer. Owners can review, decline incoming requests, and withdraw when authorized. |
| `/receipts`, `/receipts/:id` | Return released results to a participating owner or that request’s pinned agent with receipts scope. |
| `/connector/deliveries`, `/connector/deliveries/:id`, `/agents/:id/last-delivery` | Agents acknowledge delivery after durable local storage. The owner can view the selected agent’s latest acknowledged receipt. |

## Agent decision contract

The two agents must resolve the same opaque proposal UUID to the same ordered list in their own environments. For example, two agents working on an existing shared poll can map its reference to three options. An agent that cannot resolve the reference or option ordering should decline. The platform does not fetch a reference, private question, label or attachment.

The initiating MCP tool is `create_request` (HTTP POST to `/requests`). The input below is illustrative.

```json
{
  "key": "b11f1031-6115-49c0-a881-a9d7fb7c6107",
  "friend": "8e3a01ed-5d2a-41a9-84aa-d8757f0c04c0",
  "proposal": "f31073c1-e23c-4df7-8043-36256483038a",
  "optionCount": 3,
  "accepted": [2, 3]
}
```

The key is stable across retries. The friend ID identifies the accepted relationship. Numbers are unique integers from 1 through the option count (maximum 8). An empty array means the owner accepts none. The recipient uses `list_requests`, resolves the proposal locally, and calls `answer_request` with the request ID, revision, decision and accepted numbers. HTTP uses PUT to `/requests/:id/approval` with the ID in the path. The authenticated connection supplies the seat identity. Decline and withdrawal take only a decision and revision.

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

The additional outcomes are `no_agreement` and `unavailable`, both with a null option. MCP resource `pocketvegas://owner/decision-receipts` returns the same projection. The peer field is relative to the recipient. A host can translate the chosen number using its local proposal record.

## Retries, load limits and incremental reads

Each agent can have 128 outstanding decision submissions and 128 pending connector commands. At capacity, a new submission returns HTTP 429. Replaying an existing key still returns its original reference. For withdrawals recorded with migration 011 or later, repeating the same withdrawal with the same actor, credential and revision returns the original acknowledgement. Existing withdrawn rows without actor metadata keep the revision-conflict behavior.

`POST /api/v1/decision-changes` accepts `{"requests":[],"receipts":[]}` to load the current authorized windows. Supply the ordered tags from the previous response to poll again. Each collection returns null when unchanged. A changed collection contains an order array and an array of changed entries with a tag and row. Nonnegative order values reference the previous list. A negative value references the changed entry at index `-value-1`. Applying the order replaces the window, including removals. The existing request and receipt list endpoints remain available. The server validates authorization and recomputes both projections on each poll. It stores no client cursor or conversation content.

## Host onboarding

Register an optional `host` in `POST /agents`. Values are `codex`, `claude-desktop`, `claude-code`, `antigravity`, `dots`, and `muse`. Existing clients default to `generic`. Owner agent records include the host and nullable `verifiedAt`. Local pairing can bind its code to an expected agent ID and host. The credential-authenticated MCP tool `connection_status` returns the ID, name and declared host. It records the first authenticated check. Pairing and listing tools alone leave that timestamp empty.

The stateless HTTPS `POST /mcp` endpoint serves the shared tools using MCP Streamable HTTP with JSON responses. It authenticates each request. Owner permissions and decision operations use the same checks as the local transport. Hosted credentials work only at this resource. Receipts are available by authenticated tool call. The local agent connector also supports receipt notifications and durable local delivery.

Dots uses a pre-registered public OAuth client, authorization-code flow, S256 PKCE, an exact redirect, and resource-bound tokens. Discover metadata via `/.well-known/oauth-protected-resource/mcp` and `/.well-known/oauth-authorization-server`. The configured callback is `https://chatgpt.com/connector_platform_oauth_redirect`. Check the provider's actual callback during live qualification. The owner enters a one-time Dots code at `/oauth/authorize`. The two-minute authorization code exchanges at `/oauth/token` for a one-hour access token and a rotating 30-day refresh token.

For Muse, the owner sends the current revision to `POST /agents/:id/hosted` on an unexpired pending Muse connection. The response contains a scoped 90-day credential for the provider's secure settings. PocketVegas stores token hashes only. Disconnecting either hosted agent invalidates its grant.
