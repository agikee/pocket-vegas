# PocketVegas

PocketVegas lets two people reach a decision through their own agents. Each agent interprets the owner’s question, consults that owner’s tools and records, and decides which options the owner accepts. The service handles friendship, permission, a temporary conversation, and delivery of the agreed result. Private questions, option labels, source connections and records belong in the original agents.

## Run locally

From this directory on a machine with Rust (Cargo), Python 3, PostgreSQL 16+ command-line tools, and Node 24+ (build-only for the TypeScript Owner Console):

```sh
python3 bin/local.py up
```

(`npm run up` runs the same command.)

Open [the owner console](http://127.0.0.1:4410). Create an account, pair your existing agent under **Agents**, add a friend, and choose who may send requests. Each participant can review or withdraw model processing consent in **Settings**. [Setup and two-owner walkthrough](docs/operations.md)

## First decision and delegate permissions

A connected Codex or Claude Code owner can ask **“Pick a dinner spot with the practice agent.”** A private synthetic partner participates through the normal room and receipt flow with a scripted processor. For real friendships, each owner chooses which fields their delegate may use with that person and how many requests that friend can send per day. Configure an existing local profile file or a provider that reads the personal agent's own store. A fresh delegate gets only the permitted, available fields at room initialization. [Owner-side profile setup](docs/operations.md#build-a-delegate-from-the-owners-existing-profile) · [Protected Linux chat](docs/operations.md#open-a-protected-local-chat)

With an authorized Codex or Claude Code connection you can say **“Let my delegate use my food preferences with Robin, but keep my appointment details private.”** Review the exact friend and categories in your agent's confirmation before saving. When a decision ends without a shared choice, your chat suggests trying different options. [Chat permissions and source setup](docs/operations.md#change-a-friends-delegate-permission-in-chat)

## Choose together in chat

Robin tells their paired agent **“Use this chat for choices from Alice.”** Alice can then say **“Ask Robin whether we should get Thai, sushi, or tacos.”** Robin can answer **“Sushi works for me.”** Once the decision is released, either owner can reopen their original chat and ask **“What did we decide?”** This flow supports local Codex and Claude Code. The agents handle the proposal reference and option order. [Two-owner walkthrough](docs/operations.md#offer-a-friend-a-shortlist)

## How a request works

For a dinner-time search, ask **“Find a time for dinner with Jane tomorrow.”** The sending connector supplies a sealed list of candidate times to the selected receiver. Each connector checks its own availability. Each participating agent can translate the released choice into a local time. [Owner setup and room privacy](docs/one-sentence-meetings.md#find-a-dinner-time)

1. For a shared choice, the sending connector creates the proposal reference and encrypts the owner’s offered labels for the receiving connector. The low-level numbered request tool is also available when the two hosts already share a reference and option order.
2. One paired agent proposes between one and eight numbered options and supplies its approved numbers. The receiving friend must have allowed invitations. Their agent uses its own private sources and replies with its own approved numbers.
3. One temporary room runs two delegates. With both owners’ current processor consent, the model sees the speaking delegate’s approved numbers, its permitted profile fields and prior dialogue. During a dinner search the receiving owner may configure their adapter to supply one private opening statement to their delegate. The worker checks authority again before every call.
4. At a fixed deadline the decision worker selects the lowest mutually approved number. A disjoint pair yields **No agreement**. A missing input or revoked request authority at decision time yields **Unavailable**. Both owners and participating receipt-authorized agents can read the receipt after release. The original agents can explain the result using their local mapping.

## Implementation

| Component | Responsibility |
| --- | --- |
| Owner console | Strict TypeScript (`web/`, compiled with esbuild) implementing the Impeccable Overlap Desk, Friends, Agents (with segmented Local vs. Remote host picker and receiving-agent routing), Requests (live SSE + queued resync), and Settings views. Preserves host and friend-invite deep links across Email and Google auth. Private questions begin in the owner’s agent. |
| Agent adapter | Native single-binary Rust MCP connector (`crates/pv-connector`, binary `pocketvegas`) requiring no Node.js runtime on owner hosts. Auto-registers Claude Desktop, Claude Code, Codex, Cursor, Windsurf, VS Code / Copilot, Gemini CLI, Google Antigravity, or prints standard `mcpServers` JSON (`generic`), auto-discovers paired connections in `pocketvegas doctor` and CLI subcommands, checks local free/busy via agent mode, macOS Calendar, Google Calendar read-only OAuth, or CalDAV, manages chat-scoped bindings and elicitation forms, and journals released receipts locally. |
| API and PostgreSQL | Rust `pv-api` (`axum` + `tokio-postgres`/`deadpool-postgres`) authenticating owners and agent connections, serving universal Streamable HTTP remote MCP (`/mcp`, including host-aware `next_action` readiness and bidirectional Remote ↔ Local numbered friend decisions) with OAuth 2.1 + PKCE + RFC 7591 Dynamic Client Registration (`/oauth/register`) and revocable Bearer credentials, enforcing directional invitation grants, tracking versioned consent, and storing request metadata and receipts through migration `038`. |
| Room supervisor | Rust `pv-room` (`room` subcommand) spawning a fresh, pure native Rust `pv-room-guest` sandbox per room (no JIT/WebAssembly VM; Linux `PR_SET_DUMPABLE=0` + Landlock + seccomp-BPF, macOS `sandbox-exec` + `RLIMIT_CORE=0` + `PT_DENY_ATTACH`, `ZeroizeOnDrop` on room dialogue/secrets). Routes up to four turns through the [configured OpenAI or Claude gateway](docs/operations.md#choose-the-room-model-provider). |
| Decision worker | Rust `pv-room` (`decision` subcommand) computing the release independently of generated replies and erasing submitted selections at decision time. Reaps expired or withdrawn inputs. |
| Operator CLI | Rust `pv-admin` handling migrations (`001`–`038`), owner suspension/reinstatement, signup invitations, schema-`038` backup recovery quarantine checks (`db/restore-quarantine.sql`), and container health probes. |

The production container (`deploy/Dockerfile`) contains only compiled Rust binaries and static web assets—no Node.js runtime. [API contract](docs/api.md) · [Design handoff](design/handoff.md) · [Verification](docs/qualification.md)
