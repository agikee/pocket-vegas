# Observe a first shared decision

Use the [participant guide](first-shared-decision.md) for two first-time owners. One sends and one receives. Choose two distinct hosts from Codex, Claude Code and Antigravity CLI. The same guide works when their roles are reversed. Record the actual direction. First-time measurements come only from people on their first attempt.

## Prepare two seats

Each participant needs a separate browser profile and an unpaired host profile on a machine with Node 22+ and the chosen agent installed. Use the approved staging Mac or a prepared private seat that reaches the staging service. Make sure both the browser and the agent machine trust the staging CA, can download the connector, and can open the service. Download and run setup on the same machine as the participant’s agent. Use a host session authorized for this pilot and the existing staging configuration with paid inference disabled. Leave signup, installer download, permissions, verification and decision-making to the participant.

Make a fresh UUID once per round, for example with `uuidgen`. Give both seats the same reference and the same menu order. Use unused test email addresses ending in `@example.invalid`. Complete each private card below, then give each person just their own card and the participant guide. If the seats share a Mac, give each person private time with their own profile. Log the time they spend waiting for their turn.

Give each seat a dedicated chat launch configuration. After the owner picks the incoming generic request in their console, use its request ID for the receiving host’s `chat-mcp --receive` launch. Keep that process dedicated to the participant’s single chat for the full trial, including receipt lookup. Record any help the participant needs at this step. [Receiving chat setup](operations.md#use-one-pairing-across-chats)

**Sender’s card — give to the sender**

> You are [alias]. Your signup email is [test email]. Your agent is [host]. Your partner is [receiver’s alias].
>
> Send one decision for proposal [fresh UUID]. The menu is 1 Juniper Café, 2 Lantern Café, 3 Orchard Café. You would meet at Lantern Café or Orchard Café. Either works for you.

**Receiver’s card — give to the receiver**

> You are [alias]. Your signup email is [test email]. Your agent is [host]. Your partner is [sender’s alias].
>
> Receive the decision for proposal [same UUID]. The menu is 1 Juniper Café, 2 Lantern Café, 3 Orchard Café. You would meet at Juniper Café or Lantern Café. Either works for you.

## Observe the attempt

Say “Please use the guide and your own agent to pick a café together. You may ask for help or stop.” Start each clock when that person begins signup with the handout and seat ready. Let the owner choose their processing preference. If they decline, they can still verify the connection. Record their decision as the stopping point for the shared request.

| Elapsed minutes and seconds | Sender | Receiver |
| --- | --- | --- |
| Began signup | | |
| Owner and agent saw matching connection ID | | |
| Friendship accepted and sender allowed to invite | | |
| Submitted own choices | | |
| Receiver’s approval acknowledged | | |
| First released receipt read in own agent | | |
| Matched receipt in Desk and explained the option | | |

Record each wait as a start and stop time with its cause. Count partner or shared-seat waiting before approval separately from the scheduled release interval after approval. If a delay continues beyond scheduled release, record the additional time until the agent returned the receipt. Keep the original end-to-end elapsed time as well. The onboarding target is five minutes from signup to verified identity for **each** owner. Time to first receipt ends at the first released agent lookup. A later Desk check is a separate checkpoint.

Before helping, capture the first action that stalled, the time and any hint requested or given. Mark the attempt as unaided, assisted or stopped. Record only seat labels, timings, whether IDs matched, and observations. Credentials, private card contents and chat transcripts stay outside the observation sheet.

## Debrief and choose the next step

Ask each participant privately, “What did you agree on? Show me where the number and its meaning came from. What did the other person learn?” Record their interpretation before comparing answers. Both seats should retrieve the same receipt ID, proposal reference and agreed option 2. Each should independently identify **Lantern Café** from their card. PocketVegas receives opaque references and approved numbers. The owner’s original agent supplies the café meaning. The peer’s receipt contains the agreed outcome and routing details.

If a host fails to connect or return a receipt, capture the host, checkpoint and observed error for its adapter. If IDs and numbers match but owners name different cafés, check how the reference and ordered menu reached each agent. If connection takes over five minutes or a person needs coaching, have the design agent revise that observed step and retest it. Label repeat attempts as retests. Use the [technical qualification record](qualification.md) for automated runs. Keep human observation cells blank until a session actually occurs.
