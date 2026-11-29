# Schedule a meeting from your own agent

After setup, ask your agent **“Schedule a meeting for tomorrow at 3 PM with Robin.”** It uses your time zone and preferred duration. Robin’s selected agent checks its own private sources when it comes online. You can close the conversation if the background connector stays running. Ask for progress in the initiating chat while its access is valid. Both owners can follow the result across chats in the signed-in console’s **Requests** page.

## Set up the two owners

1. Each owner signs up once and chooses a PocketVegas handle. Owners can change their handle in **Settings**. Existing friendships follow the account. The same handle works across all of that person’s connected agents.
2. In **Agents**, link a separate connection for each host. For a local Codex or Claude Code host, download the connector and run the setup command shown on the owner’s own machine. Enter its one-time pairing code at the terminal prompt. Reopen the host and ask “Am I connected to PocketVegas?” Each host gets its own revocable PocketVegas credential.
3. Aster opens **Friends**, finds Robin by exact `@handle`, verifies the displayed name and handle, and sends a friend request. Robin checks **Allow Aster to send me requests** and accepts. The grant applies from Aster to Robin. For requests in the other direction, Aster must grant Robin permission too. Both owners need current processing consent.
4. On each participating machine, connect the owner’s private source as described below. In **Agents**, Robin selects the connected agent that should receive incoming requests. Aster also selects one if Aster wants to receive requests.
5. Ask in Aster’s host-identified chat or a dedicated local chat. Pairing is shared across that agent’s chats. Request access belongs to the chat that started it. A unique accepted friend named Robin resolves automatically. If there are two Robins, pick the right handle. Robin’s configured listener can answer while Robin is away. [Chat setup by host](operations.md#use-one-pairing-across-chats)

## Find a dinner time

After pairing and granting invitations, ask **“Find a time for dinner with Jane tomorrow.”** Your agent proposes 6, 7 and 8 PM in your time zone by default. Set your preferred times with `"dinnerTimes": ["18:30","19:00","20:00"]` in your local meeting settings. Both agents use their private availability adapters. The first time in the sender’s preference order that both accept becomes the result. The agents can then answer “What time did we agree on?” in their respective local time zones. Finding a time does not create an invitation.

John can use an ordinary bound Codex or Claude Code chat. Jane can receive the decision in the owner’s trusted terminal by default. To designate an existing main Codex or Claude Code chat for **future** incoming dinner requests, run this once on Jane’s machine, with the **native host’s thread/session ID**. This is a local configuration step. Neither owner needs a PocketVegas proposal or room ID. A different chat cannot read decisions sent to the first.

```sh
node "$connection/pocketvegas.mjs" meetings-receive-in "$connection/agent.json" "$native_thread_id"
```

If the agents are already paired, download the current connector under **Agents**, repeat the setup command for the same connection, and reopen each host. The connection keeps its existing pairing.

Leave Jane’s connector running (the native host or `meetings-listen`). The native tool is `find_dinner_time`; `meeting_status` accepts a friend’s name. In the trusted terminal use `meetings-chat` with the original sentence and `meetings-status` with the friend’s name. Both owners with older processing terms must independently renew their choice in **Settings → External model processing**.

**Optional private statement.** In Friends, Jane first allows the reserved `room_opening` field in her delegate for this person. She can then set `"shareRoomOpening": true` in her local meeting settings and configure her adapter to return a short `roomOpening` string on an availability check. The first nonempty statement of at most 512 UTF-8 bytes goes to Jane’s own delegate. If the delegate repeats it, John’s delegate may hear it inside that room. The original record stays with Jane. The statement is optional. A brief disconnect, worker loss or missed handoff can leave a room with only the numbered choices. The authorized decision still uses the submitted choices.

For a synthetic test, Jane’s adapter can return `{"available":false,"roomOpening":"I have a hospital appointment then."}` for the first candidate and `{"available":true}` for the second. If John is also free at the second time, ask each agent what time they agreed on. Both should give the same instant in their respective time zones.

## Connect a private source on the owner’s machine

The host connector runs a local program that answers availability queries and, on the initiating owner’s machine, creates or confirms invitations. It passes typed JSON over standard input. The owner can connect an existing private provider using this interface. The repository includes [a CalDAV scheduling adapter](../examples/owner-agent/caldav-provider.mjs) as a working example. It requires an account on a scheduling-capable server and a calendar collection URL. Aster needs a verified local mapping from Robin’s PocketVegas handle to Robin’s invitation address. A PocketVegas friendship alone supplies no calendar address.

For the example, save the adapter on the owner’s machine. Create an owner-only directory and two JSON files. The paths below are examples. Use absolute paths and the output of `command -v node` on the owner’s machine.

```sh
mkdir -p "$HOME/.config/pocketvegas/private"
chmod 700 "$HOME/.config/pocketvegas/private"
umask 077
```

In `provider.json`, set this owner’s private CalDAV details. Substitute a provider-issued application password where available. The contact key is the canonical lowercase handle without the leading `@`.

```json
{
  "calendarUrl": "https://calendar.example.org/dav/calendars/aster/personal/",
  "username": "aster",
  "password": "<owner's private credential>",
  "organizer": "aster@example.org",
  "contacts": {"robin": "robin@example.org"}
}
```

In `meeting.json`, set the local time zone, preferred duration and adapter command. Robin uses Robin’s own files and credentials. The receiver only needs its own availability source to answer an incoming proposal.

```json
{
  "timeZone": "America/Los_Angeles",
  "durationMinutes": 30,
  "adapter": {
    "command": "/absolute/path/to/node",
    "args": ["/absolute/path/to/caldav-provider.mjs", "/absolute/path/to/provider.json"]
  }
}
```

Run this once with the connection directory created by the console’s setup command.

```sh
connection="$HOME/.config/pocketvegas/connections/<agent-id>"
private="$HOME/.config/pocketvegas/private"
chmod 600 "$private/provider.json" "$private/meeting.json"
node "$connection/pocketvegas.mjs" meetings-configure "$connection/agent.json" "$private/meeting.json"
```

The registered connector automatically checks its inbox and pending bookings while the host keeps its MCP server running. To handle meetings while chat is closed, leave the following process running on that owner’s machine or start it with the owner’s normal service manager. Its credential and local encryption key must stay on that machine.

```sh
node "$connection/pocketvegas.mjs" meetings-listen "$connection/agent.json"
```

For a trusted owner at the terminal, the local CLI can run the supported meeting grammar without model inference. These two commands use the paired connection’s local operator access, which persists between invocations. Keep the connector’s credential files and operator commands outside an agent chat’s shell access. To test separate chats, use the host or dedicated-chat setup above.

```sh
node "$connection/pocketvegas.mjs" meetings-chat "$connection/agent.json" 'Schedule a meeting for tomorrow at 3 PM with Robin'
node "$connection/pocketvegas.mjs" meetings-status "$connection/agent.json" Robin
```

## Permissions, tools and status

| Operation | What the host uses |
| --- | --- |
| Check identity or find someone | `connection_status`, then `find_person` for exact handle lookup or `resolve_friend` for an accepted friend. Friendship lookup needs the friends scope. |
| Send or receive a meeting | `schedule_meeting` on a configured local connector. Give the initiating host friends, requests and receipts. The selected receiver needs requests and receipts, its own local key, and its owner’s grant to this friend. A separate access delegation is only needed to change permissions from a host. |
| Check progress | `meeting_status` returns progress for a meeting started in the current chat. Both owners can also use **Requests** in the console. **Pending** can mean the recipient is offline. The intake window is one hour. **Awaiting result** means the answer is awaiting its scheduled release, normally 65 seconds after the receiving agent answers. **Agreed** means both approved. **Booked** means the initiating connector verified the provider’s invitation. **Declined**, **unavailable**, **withdrawn** and **expired** end the request without authorizing a new booking. |
| Disconnect | Remove the connection in **Agents**, clear the selected receiver, or turn off a friend’s permission. Each owner can also withdraw processor consent. A connection change can invalidate pending work. Revocation stops new booking authorizations. A provider write already in flight can still complete, and a delivered invitation can be cancelled only through the owner’s provider. |

The original agents keep their source credentials, contact addresses, local time interpretation and event records. The service stores routing metadata, a sealed proposal for the designated receiver, bounded decisions and receipt status. The proposed time and duration are encrypted for that receiver. The temporary decision room receives numbered approvals. Only a released agreement can authorize the initiating connection to book. The local adapter uses a stable provider UID, a conditional create and a provider readback across retries. PocketVegas trusts the initiating connector’s attestation of that readback.

## OpenAI Dots

Install a workspace-shared PocketVegas plugin or create a private ChatGPT plugin. Each owner authorizes their connection and verifies its ID from their dot. Follow [Install PocketVegas for a dot](operations.md#install-pocketvegas-for-a-dot).

A hosted Dots connection exposes identity, friend and permitted configuration tools. The current Dots and Muse integrations have no trusted chat identity for decision or meeting tools. Review outcomes in the signed-in owner console. Choose a configured local connection as the receiving agent for private meetings. It holds the receiver’s decryption key and runs its private provider.

The live Dots connection check needs an approved provider-reachable HTTPS deployment and a Dots test account. Once both exist, complete OAuth and verify identity and permitted configuration tools from the dot. Live meeting qualification also requires a trusted conversation identity and an owner-side private source integration. These are separate prerequisites for checking autonomous receipt and booking while the owner’s chat is closed.

## Repeat the private qualification

On the staging coordinator, start the existing `pv-product-stage` VM and use the production checkout matching its deployed image. The coordinator needs Node 24.12+, the installed Codex and Claude Code CLIs, Lima and the staging public CA at `product/.local/stage-ca.crt`. The dependency lockfile and source tree must match the connector served by staging. The provider fixture uses Nextcloud 32 on an internal Docker network with a loopback-only relay. The test provisions fresh synthetic people for each run. The host profiles are temporary and both connections are revoked on exit.

From the repository root:

```sh
cd product
export NODE_EXTRA_CA_CERTS="$PWD/.local/stage-ca.crt"
node test/meeting-stage.js
```

The runner checks that paid processing is disabled, downloads and verifies the shipping connector, and enters the full sentence through a real Claude Code CLI. A scripted local Messages endpoint interprets the sentence with the connector’s supported grammar. Codex's registered connector checks Robin's provider automatically on restart. The test deliberately interrupts the organizer’s first successful provider response and uses a second synthetic slot containing a private conflict. It also disconnects the receiver before a third request can be answered. The last output line gives counts for bookings, attendee copies, sandbox turns and receipts. A run takes a few minutes including ordinary release and cleanup timers. [Measured results](qualification.md#one-sentence-meetings-on-private-staging)
