# Observe a first shared decision

Use the [participant guide](first-shared-decision.md) with two first-time owners on live `https://pocketvegas.dev`. One sends and one receives. The recommended default is a **mixed Remote `/mcp` ↔ Local CLI/IDE** pairing (for example, Claude.ai or ChatGPT Custom MCP paired with Codex, Claude Code, Cursor, Claude Desktop, Windsurf, VS Code / Copilot, Gemini CLI, or Google Antigravity), though Local ↔ Local and Remote ↔ Remote trials follow the same script. Record the actual hosts and direction. First-time measurements come only from people on their first attempt.

## Pre-flight checklist (facilitator)

Complete these checks before starting either participant’s clock:

1. **Verify live service health:** Open or fetch `https://pocketvegas.dev/api/v1/health` and confirm a healthy (`200 OK`) response.
2. **Generate one fresh proposal UUID per round:** Run `uuidgen` once and paste the exact same UUID into both private cards below, keeping the exact same 1 to 3 menu order.
3. **Prepare two independent seats:** Each participant needs their own browser profile and their own agent app (remote web/mobile MCP client or local CLI/IDE host). No staging CA, custom trust store, or Node.js runtime is required. Participants sign up with their own verified email or Google account.
4. **Confirm cost and consent expectations:** Solo `practice_decision` warm-ups use zero external model calls. One live two-person shared decision (4 turns in the sealed room) costs roughly `$0.01` to `$0.05` in external model inference. Let each participant choose their own Terms & Privacy and external-processing consent; if someone declines external processing, they can still verify their connection and you record that choice as the stopping point for the shared room.
5. **Local dedicated-chat readiness (only if a seat uses a local CLI/IDE receiver):** If the receiving seat uses a local connector rather than a remote MCP app, have the participant expand **Requests → Open requests → Receive in a dedicated chat** and attach the copied request ID with `chat-mcp --receive <request-id>` (or use their designated chat). Keep that process dedicated to the single chat through receipt lookup, and log any help needed at that step. [Dedicated chat setup](operations.md#use-one-pairing-across-chats)
6. **Privacy rule for notes:** Never record passwords, one-time pairing codes, Bearer tokens, private card contents, or raw chat transcripts in this observation sheet. Record only seat labels, host types, timestamps, whether IDs matched, and behavioral observations.

Leave signup, agent linking, friend connection, permission review, and decision-making to the participant. If both seats share a physical computer, give each person private time in their own browser profile and log turn-waiting separately.

## Private role cards

Complete one pair per round and hand each participant only their own card and the [participant guide](first-shared-decision.md).

**Sender’s card (give to the sender)**

> You are [alias]. Your agent app is [host, local or remote MCP]. Your partner is [receiver’s alias / @handle].
>
> Send one PocketVegas decision for proposal [fresh UUID]. The menu is: 1 Juniper Café, 2 Lantern Café, 3 Orchard Café. You would meet at Lantern Café or Orchard Café. Either works for you.

**Receiver’s card (give to the receiver)**

> You are [alias]. Your agent app is [host, local or remote MCP]. Your partner is [sender’s alias / @handle].
>
> Receive the PocketVegas decision for proposal [same UUID]. The menu is: 1 Juniper Café, 2 Lantern Café, 3 Orchard Café. You would meet at Juniper Café or Lantern Café. Either works for you.

## Observe the attempt

Read aloud: *“Please use the guide and your own agent to pick a café together. You may ask for help or stop at any time.”* Start each clock when that person begins signup with their card and seat ready.

### Session metadata (leave blank until observed)

| Field | Sender | Receiver |
| --- | --- | --- |
| Session date and round label | | |
| Host type (Remote MCP or Local CLI/IDE) and app name | | |
| Auth method (Email or Google) | | |
| First-time attempt or retest | | |
| Outcome classification (Unaided / Assisted / Stopped) | | |

### Timed checkpoints (leave blank until observed)

| Elapsed minutes and seconds | Sender | Receiver |
| --- | --- | --- |
| Began signup on `pocketvegas.dev` | | |
| Owner and agent saw matching verified connection ID | | |
| Completed optional solo practice decision (if run) | | |
| Friendship accepted and sender allowed to invite | | |
| Confirmed receiving agent active | | |
| Submitted own choices | | |
| Receiver’s approval acknowledged | | |
| First released receipt read in own agent | | |
| Matched receipt in Desk and explained the option | | |

### Timing and stall rules

- Record each wait as a start and stop time with its cause. Separate partner or shared-seat waiting before approval from the scheduled release window (~65 seconds) after approval.
- If a delay continues past scheduled release, record the extra time until the agent returns the receipt alongside total end-to-end elapsed time.
- **Onboarding target:** Under **5 minutes** unaided from signup to verified connection identity for **each** owner.
- Time to first receipt ends at the first released lookup in the owner’s agent. Matching the receipt in **Desk** is a separate checkpoint.
- Before offering help, note the first action that stalled, the timestamp, and any hint requested or given.

| Stall or wait log (leave blank until observed) | Seat | Start | Stop | Cause or hint given |
| --- | --- | --- | --- | --- |
| | | | | |
| | | | | |

## Debrief and privacy comprehension

Ask each participant privately before comparing answers:

1. *“What did you agree on?”*
2. *“Show me where the number and its meaning came from.”*
3. *“What did the other person learn?”*

Record each answer verbatim (without private chat transcripts) before comparing both seats.

| Debrief check (leave blank until observed) | Sender | Receiver |
| --- | --- | --- |
| Named **Lantern Café** independently from own card | | |
| Receipt ID, proposal reference, and option `2` matched console and partner | | |
| Accurately explained what stayed local vs. what PocketVegas shared | | |

Both seats should retrieve the same receipt ID, proposal reference, and agreed option `2`, and each should independently identify **Lantern Café** from their own card. PocketVegas receives opaque proposal references and approved option numbers; each owner’s original agent holds the café names, and the receipt carries only the five authorized fields (`id`, `proposal`, `friend`, `outcome`, `option`).

## Follow-up actions

- If a host fails to connect or return a receipt, capture the host name, checkpoint, and observed error (and run `pocketvegas doctor` on local seats) for adapter follow-up.
- If receipt IDs and option numbers match but owners name different cafés, inspect how the proposal reference and ordered 1 to 3 menu reached each agent.
- If connection takes over 5 minutes or a participant needs coaching, return the observed friction step to the design agent to revise the console or guide and retest (label repeat runs as retests).
- Keep automated verification in the [technical qualification record](qualification.md). Keep all human observation table cells strictly blank until a live session actually occurs.
