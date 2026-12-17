# PocketVegas CLI Reference

The `pocketvegas` connector binary pairs your local MCP host with PocketVegas, manages background delivery, and inspects connection readiness without exposing secret tokens.

## Setup & Connection Management

### `pocketvegas setup [OPTIONS] HOST ORIGIN AGENT_ID`
Pairs a local agent using a one-time pairing code from the PocketVegas console and registers the MCP server with the selected host (`codex`, `claude-code`, `claude-desktop`, `cursor`, `windsurf`, `vscode`, `gemini-cli`, `antigravity`, or `generic`).

Options:
- `--defaults` (`-y`, `--yes`): accept default local setup options non-interactively
- `--calendar MODE`: `agent`, `macos-calendar`, `google-calendar`, or `caldav`
- `--tz IANA_TZ`: set the local time zone
- `--daemon` / `--no-daemon`: install or skip the background service

### `pocketvegas list [--json]`
Lists all paired local agent connections using non-secret metadata only (`agentId`, `host`, `origin`, `path`, `isDefault`).

### `pocketvegas status [--json] [AGENT_ID_OR_FILE]`
Read-only status summary for all paired local connections, or a single connection when an agent UUID or credential file path is supplied.

- Calls `GET /api/v1/connector/status-readonly`, `GET /api/v1/connector/next-action/practice`, and `GET /api/v1/connector/next-action/friend` with **zero database writes**.
- Reports paired agent identity (`agentId`, `name`, `handle`, `host`, `origin`), server connection and verification state (`verified`, `verifiedAt`), local receiving chat configuration (`receiving.configured`, `meetingsChat`, `friendChats`), local background daemon state (`daemon.installed`, `daemon.running`), and practice/friend readiness (`nextAction.practice`, `nextAction.friend`).
- Never prints or leaks secret bearer tokens.

### `pocketvegas receipts [--friend HANDLE_OR_NAME] [--limit N] [--json] [AGENT_ID_OR_FILE]`
Read-only listing of released 5-field decision receipts (`id`, `friend`, `proposal`, `option`, `outcome`) across all paired local connections, or a single connection when an agent UUID or credential file path is supplied (or `PV_AGENT_FILE` is set).

- Calls `GET /api/v1/receipts` (and `GET /api/v1/friends` to resolve `@handle` metadata, failing open if `friends` scope is absent) with **zero database writes**.
- Options:
  - `--friend HANDLE_OR_NAME`: filter receipts by friend `@handle` or display name (case-insensitive)
  - `--limit N`: return at most `N` receipts (positive integer)
  - `--json`: emit structured JSON (`count`, `totalMatched`, `limit`, `friendFilter`, `connections`, `receipts`)
- Never prints or leaks secret bearer tokens.

### `pocketvegas next-action [--json] [practice|friend] [AGENT_FILE]`
Shows the single next readiness step for `practice` (default) or `friend` coordination.

### `pocketvegas doctor [--json] [AGENT_FILE]`
Runs read-only local and server diagnostics:
- `credentials`: verifies file existence and strict `0600` owner-only permissions
- `server_health`: checks `/api/v1/health`
- `connector_version` (`updateCheck`): checks `/connect/manifest.json` with a short timeout (default 2.5s), reports `up_to_date` vs. `update_available`, and **fails open** (`warn` / `unavailable`) when offline or unreachable
- `a2a_discovery` (`a2aDiscovery`): fetches `GET /.well-known/agent-card.json` with zero credentials or PII (bounded timeout matching `PV_MANIFEST_TIMEOUT_MS`), verifies `name == "PocketVegas"`, origin `url` match, `transcriptRetention == "none"`, and the 5-field receipt boundary (`id`, `friend`, `proposal`, `option`, `outcome`), and **fails open** (`warn`) on `404`, timeout, or mismatch
- `authentication`: verifies credentials via `/api/v1/connector/status-readonly` without mutating `verifiedAt`
- `readiness`: inspects live friend/practice readiness
- `mcp_hosts`, `delegate_profile`, `calendar`, `background_daemon`, `protected_chat`

### `pocketvegas unlink [AGENT_ID_OR_FILE] [--dry-run] [--keep-host-config] [--json]`
Removes a paired local connection, its background daemon unit, and its host MCP registration.

### `pocketvegas daemon install|status|stop|uninstall [AGENT_FILE]`
Manages the background `pocketvegas serve` service via `launchd` (macOS) or `systemd --user` (Linux).

### `pocketvegas update [--origin URL] [--check] [--target-bin PATH] [AGENT_FILE]`
Verifies the connector binary SHA-256 against `/connect/manifest.json` and updates the binary atomically.

## Runtime & Configuration Wizards

- `pocketvegas print-config HOST AGENT_ID`: prints the standard MCP JSON config snippet
- `pocketvegas init-profile [AGENT_FILE]`: interactive owner-only delegate profile wizard (`0600`)
- `pocketvegas init-calendar [AGENT_FILE]`: interactive CalDAV availability wizard (`0600`)
- `pocketvegas init-google-calendar [AGENT_FILE]`: Google Calendar read-only free/busy OAuth 2.0 + PKCE wizard
- `pocketvegas init-availability --mode MODE [--tz TZ] [AGENT_FILE]`: configures availability mode
- `pocketvegas serve`: runs the background delivery and meeting loop
- `pocketvegas host-mcp FILE` / `chat-mcp FILE`: runs the MCP stdio server
- `pocketvegas protected-chat HOST ORIGIN AGENT_ID`: launches a credential-isolated chat session (Linux bubblewrap)
