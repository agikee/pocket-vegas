# Connect a personal agent

The owner chooses an app and reviews the actions it may take in **Agents → Link an agent**. The editable connection name starts with the app name. The same ID appears in the console and in the answer to “Use PocketVegas to check my connection and tell me my agent name and ID.” A friend or a private proposal is unnecessary for this check.

| App | Setup shown to the owner |
| --- | --- |
| Codex, Claude Code, Google Antigravity | Download the connector and copy a setup command. Enter the time-limited code at the prompt, reopen the host and ask it to check the connection. |
| Claude Desktop | Follow the guided command or open the extension bundle with the service URL, agent ID and one-time code. |
| OpenAI Dots | Open the shared plugin when available or create a private ChatGPT plugin using the server URL and OAuth with automatic client identification. Both paths use one masked pairing code and finish with an identity check from the dot. The local console offers a setup preview. |
| Meta Muse | Set up a custom connector. Generate a scoped credential explicitly, copy it into Muse’s secure settings and run the check from Muse. |

The console distinguishes **Awaiting setup**, **Setup expired**, **Paired · verification pending**, and **Connection verified**. The latter records the first authenticated connection check. It does not establish the provider’s identity independently or indicate current online presence. Verification updates the open agent detail without discarding permission edits. On a loopback console, Dots and Muse explain their reachable HTTPS requirement before the owner can issue a credential.

## Chat access after pairing

The verification panel tells the owner where to ask for a result. A host-identified chat can see its own requests and outcomes. A dedicated local connector also serves one chat, with fresh access when its process restarts. A shared connection without a trusted chat identity can check the connection and use permitted friend and configuration tools. The signed-in owner can review history across chats in **Requests**.

For a generic invitation, the receiving owner chooses their agent in **Agents**, matches the peer and proposal in **Requests**, and expands **Receive in a dedicated chat**. The displayed request ID is an input to that chat's local connector launch. It is distinct from the proposal reference. The local listener handles incoming meetings without this manual step. [Owner setup](operations.md#use-one-pairing-across-chats)

## Updating a paired connector

On a verified local connection, **Agents → Manage → Update connector** offers the current download and a copyable setup command for the same agent ID. This disclosure stays collapsed until the owner needs it. The local Chromium regression copied the command from a verified Codex connection and checked its host, deployment and connection ID. A separate disposable Codex profile ran the downloaded installer a second time with empty standard input. It replaced the installed program, preserved the credential file and returned the same verified agent ID.

## Design verification

On November 24, 2026 UTC, the designer used the running console with a disposable account and private PostgreSQL database. The host picker offered all six app variants across the five providers. Selecting either cloud host on loopback disabled the setup action and explained the dependency. Claude Desktop showed both setup routes, a masked code and a copyable command without the credential. A synthetic connector redeemed the code, and the console displayed verification pending. After an authenticated status request, the open panel automatically showed the verified agent ID. At 320 and 1280 CSS pixels the panel stayed inside the viewport. At 320 pixels the setup dialog had no horizontal scrolling. Escape returned focus to the agent’s Manage link.

Both existing browser regression journeys also passed with two independently paired owners and their scoped actions and receipts. Hosted instructions were checked with synthetic inputs for both HTTPS and loopback origins. This UI review did not exercise Dots or Muse accounts or measure unaided human timing. The [qualification record](qualification.md) covers host execution.

The Dots authorization page reuses the console’s wordmark, Archivo type, form controls and focus styles. It names the requesting host, explains the pairing code’s lifetime and the return to ChatGPT, and links back to the owner’s Agents view. A loopback browser review verified the required masked input, seven OAuth hidden fields, same-origin style and font loading, zero scripts, and zero horizontal overflow at 320 and 1280 pixels. The hosted authorization and expiration regression tests passed. The Antigravity instructions identify the read-only `connection_status` action the owner can allow when the host prompts.
