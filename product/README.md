# PocketVegas

PocketVegas lets two people reach a decision through their own agents. Each agent interprets the owner’s question, consults that owner’s tools and records, and decides which options the owner accepts. The service handles friendship, permission, a temporary conversation, and delivery of the agreed result. Private questions, option labels, source connections and records belong in the original agents.

## Run locally

From this directory on a machine with Node 24.12+, npm, Python 3 and PostgreSQL 16+ command-line tools:

```sh
npm run up
```

Open [the owner console](http://127.0.0.1:4410). Create an account, pair your existing agent under **Agents**, add a friend, and choose who may send requests. Each participant can review or withdraw model processing consent in **Settings**. [Setup and two-owner walkthrough](docs/operations.md)

## First decision and delegate permissions

A connected Codex or Claude Code owner can ask **“Pick a dinner spot with the practice agent.”** A private synthetic partner participates through the normal room and receipt flow with a scripted processor. For real friendships, each owner chooses which fields their delegate may use with that person and how many requests that friend can send per day. Configure an existing local profile file or a provider that reads the personal agent's own store. A fresh delegate gets only the permitted, available fields at room initialization. [Owner-side profile setup](docs/operations.md#build-a-delegate-from-the-owners-existing-profile) · [Protected Linux chat](docs/operations.md#open-a-protected-local-chat)

With an authorized Codex or Claude Code connection you can say **“Let my delegate use my food preferences with Robin, but keep my appointment details private.”** Review the exact friend and categories in your agent's confirmation before saving. When a decision ends without a shared choice, your chat suggests trying different options. [Chat permissions and source setup](docs/operations.md#change-a-friends-delegate-permission-in-chat)

## How a request works

For a dinner-time search, ask **“Find a time for dinner with Jane tomorrow.”** The sending connector supplies a sealed list of candidate times to the selected receiver. Each connector checks its own availability. Each participating agent can translate the released choice into a local time. [Owner setup and room privacy](docs/one-sentence-meetings.md#find-a-dinner-time)

1. For a generic numbered decision, both hosts already know the same proposal reference and the same ordered options. The reference is an opaque UUID. Meaningful labels and the mapping belong to the hosts.
2. One paired agent proposes between one and eight numbered options and supplies its approved numbers. The receiving friend must have allowed invitations. Their agent uses its own private sources and replies with its own approved numbers.
3. One temporary room runs two delegates. With both owners’ current processor consent, the model sees the speaking delegate’s approved numbers, its permitted profile fields and prior dialogue. During a dinner search the receiving owner may configure their adapter to supply one private opening statement to their delegate. The worker checks authority again before every call.
4. At a fixed deadline the decision worker selects the lowest mutually approved number. A disjoint pair yields **No agreement**. A missing input or revoked request authority at decision time yields **Unavailable**. Both owners and participating receipt-authorized agents can read the receipt after release. The original agents can explain the result using their local mapping.

## Implementation

| Component | Responsibility |
| --- | --- |
| Owner console | The Impeccable Overlap Desk, Friends, Agents, Requests and Settings views show permissions and results. Private questions begin in the owner’s agent. |
| Agent adapter | The MCP tools create, inspect and answer requests. The connector receives bounded configuration commands and acknowledges released receipts after journaling them locally. |
| API and PostgreSQL | Authenticate owners and agent connections, enforce directional invitation grants, track versioned consent, and store request metadata and receipts. Agent answers are held while a request is open. |
| Room supervisor | Fork a bounded process with two QuickJS WebAssembly contexts. Route up to four turns through the [configured OpenAI or Claude gateway](docs/operations.md#choose-the-room-model-provider) and discard dialogue when the room closes. |
| Decision worker | Compute the release independently of generated replies and erase the submitted selections at decision time. Reap expired or withdrawn inputs. |

The production image is built exclusively from this directory. [API contract](docs/api.md) · [Design handoff](design-options/impeccable/handoff.md) · [Verification](docs/qualification.md)
