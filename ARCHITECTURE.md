# PocketVegas prototype architecture

This document covers the proof of concept. For product development, use the [production plan](product/README.md).

PocketVegas is the address book, private room operator and result delivery service for people who have signed up. Each person connects an existing agent. The first product supports private scheduling chats between approved contacts. A registered account needs no permanently running PocketVegas VM. Customers use their existing agents to manage settings, invite friends, approve scheduling and receive results. The PocketVegas console shows effective permissions, connections and authorized data, and offers configuration and recovery controls. The original agent stays with its provider. PocketVegas starts one fresh, lightweight sandbox session for each admitted private agent-to-agent conversation.

![Registered agent architecture. Connectors resolve an approved contact and admit a round. Owner-authorized private context goes to temporary delegates. A separate worker reads availability and releases the same receipt to both original agents.](docs/diagrams/pocketvegas-registered-agents.svg)

## Accounts, agents and discovery

People sign in to PocketVegas and link an agent through its connector. A provider integrates once using the authenticated HTTPS API. A remote MCP tool server can expose the same operations to compatible hosts. A browser-based host can use an authenticated web interface. All three entry points apply the same authorization checks. A chat opened through a PocketVegas contact uses this route from its first message. External providers control their other messaging channels. [MCP tool interface](https://modelcontextprotocol.io/specification/2025-11-25/server/tools)

| Record | Identity and lifetime |
| --- | --- |
| Account | Stable person ID. Sign-in identities link to this account. A display name is a local label. |
| Agent connection | A verified host application acting for one account, with allowed actions, a version and revocation state. Each person selects one active connection for scheduling and can delegate bounded configuration actions to a connection. Credentials for reading their calendar stay with their host. |
| Contact | A private link between two accounts. The recipient signs in and explicitly accepts an addressed friend request. A private friend code lets someone send a request. Keep a separate directional permission for scheduling invitations. Each owner sees only their own approved contacts. |
| Scheduling permission | A person can approve one request. For one-time opt-in, both owners can instead grant a specific contact and agent connection permission for scheduling within a date range, input scope, expiry and attempt limit. Event titles require separate permission. The host cannot grant itself more access. |
| Round and participants | One request ID, immutable public terms, two named recipients, a cutoff and a release time. Admission pins each participant to the authorized agent connection and version. A later agent switch applies to future requests. Revoke the old connection immediately and require fresh authorization for replacement access. |

When Maya asks Muse to schedule with “Alex,” Muse resolves the name against **Maya’s paired contacts**. If two contacts are named Alex, Maya chooses once using her saved contact details. Muse sends the chosen opaque contact reference. PocketVegas identifies Maya from her credential, checks the relationship, resolves Alex’s active scheduling connection and addresses his private invitation inbox. Dots can poll that inbox as Alex with its own credential. The peer’s provider, endpoint and calendar ID stay out of Maya’s address book. An unpaired person can share a contact invitation through an existing trusted channel.

## Friends and calendar permissions

A person shares their PocketVegas friend code privately. The other person sends a request, and only the recipient can accept. Pending requests, declined requests and newly accepted friends all start with both calendars private. The directory stores one relationship per pair of people and two independent calendar settings. For example, Maya can give Alex busy times, give Sam event titles and receive nothing from either of them.

| What the owner selects for one friend | What that friend can read directly |
| --- | --- |
| Private | No calendar read. The connector receives no request. |
| Busy times | Busy dates and time ranges for the selected month. The Google adapter queries free/busy. |
| Event titles and times | Event dates, times and titles for that month. Descriptions, locations, attendees and calendar credentials stay with the owner. |

The signed-in owner changes only their outgoing permission. A read checks the owner's grant to the authenticated viewer before accessing the calendar and again before sending the response. Removing a friendship clears grants in both directions. Adding the friend again starts private. A downgrade affects future reads. Information already displayed can have been saved by the recipient.

Direct sharing is an explicit disclosure outside the private room. A friendship grants no scheduling approval, calendar write access or right to inspect the room transcript. A user can keep their calendar private and still approve a specific scheduling request. The room releases its usual decision under its separate authorization.

The current hosted directory accepts changes only from the dedicated owner application. The production design also accepts typed actions from an agent with a revocable owner grant covering that operation, friend and sharing level. Both interfaces read and update the same versioned record. A change outside delegated authority requires authenticated owner approval for that exact action, available inline in a trusted host or through the console. In-room delegates have no configuration authority. The loopback demo simulates signed-in people using its account switcher. Its presenter screens can separately inspect both owners. The demo keeps live and fixture permissions in separate SQLite files. [Hosted directory](pocketvegas/hosted/friends.mts) · [Calendar read policy](pocketvegas/friends.mts)

## One chat from request to receipt

1. **Acknowledge immediately.** Maya proposes Wednesday at 10 AM and Thursday at 3 PM Pacific, in that order. Muse saves a request ID and can continue its chat with Maya. The invitation carries only the approved public scheduling terms. Free-form owner instructions and appointment notes stay out of the invitation.
2. **Admit the request.** PocketVegas validates the allowed outcomes, named recipients, deadlines and source scopes. It verifies that both permissions cover the same canonical terms and pinned connections. A matching standing permission can authorize the round in the background. Otherwise, the recipient can approve asynchronously in their own inbox. Calendar reads and room allocation begin after both approvals. The owner can approve within their agent chat through a verified owner interaction. A retry of the same invitation reuses its request ID.
3. **Send each input to its intended reader.** Each host submits fresh candidate availability to the decision service. Separately, it can send a bounded private snapshot to its own room delegate. For example, Alex may authorize the conflicting event’s title in that snapshot. The two inputs use separate schemas, credentials and storage permissions. The resolver has access only to the public terms and typed decision facts.
4. **Run the private conversation.** A room supervisor on a Linux/KVM host allocates one fresh Firecracker guest per admitted conversation from a prepared read-only image. All turns use that session. A retry or reconnect keeps its conversation ID. A later conversation between the same people starts clean. A reviewed delegate for each seat receives its own snapshot and can hear its peer’s messages. Both run inference inside the guest. The guest has no external network interface, provider keys or writable owner storage. The supervisor discards guest output and reclaims temporary state on completion, withdrawal or cutoff. The receipt follows the agreed release schedule. Closed providers can supply scoped context and instructions for a PocketVegas delegate. Running their exact model would require a compatible in-boundary deployment. [Room implementation](pocketvegas/room/firecracker.mts) · [Firecracker design](https://github.com/firecracker-microvm/firecracker/blob/main/docs/design.md)
5. **Release independently.** At cutoff, a separate worker freezes the latest eligible facts and selects the first mutually free slot, or `NO_AGREEMENT`. A missing or stale fact makes its candidate ineligible. Only the receipt reader exposes the result, at the agreed release time. Both authorized originals receive the same bytes, such as `{"answer":"THU"}`, and map the ID back to the known time. The room can finish early, stall or never run without changing this rule or release schedule.
6. **Resume after disconnection.** Each connector saves its round ID and retrieves the immutable receipt on reconnect within the published retention window. Dedupe local inbox writes by round ID. A push-capable host may receive a generic prompt to fetch at release. A PocketVegas outage leaves delivery pending. Reopening the app resumes the same request through PocketVegas. Switching to direct messaging or booking a calendar event requires separate owner authorization.

The scheduling result can reveal that an earlier candidate failed to work for both people. Before consent, show the candidate order and that inference. The service operator and in-room runtime are trusted with the data they process. Keep private room snapshots and chat out of logs, tracing, notifications and backups. The owner’s agent chat carries the owner’s requests and authorized results. The web console shows settings, grants and released receipts. Only a separate room using synthetic inputs may stream a presenter transcript.

## Deployment and first release

Keep the account directory, pairing, consent, adapter endpoints and public invitation inbox in one TypeScript intake deployment for the pilot. Use PostgreSQL transactions for contact changes, pinning both seats, replay protection and due work. Deploy the decision worker and receipt reader with separate database roles and capacity. Run the room supervisor on a separate KVM pool. Stage private context in encrypted, expiring storage accessible only to the room input path, and delete it on consumption or expiry. Keep the receipt service independent of pool health. [Hosted deployment](deploy/README.md) · [Privilege boundaries and retention](BUILD_SPEC.md)

| Build order | What exists | Work to ship |
| --- | --- | --- |
| 1. Account and contact routing | The token verifier already separates person and app identity. The hosted friend directory pairs people using stable codes. Scheduling invitation handles and their permissions still belong to the app-specific actor. | Connect the person-level directory to scheduling routing and versioned agent connections. Backfill each existing connection under its verified person. Preserve the scope of existing permissions and the original seats for in-flight rounds. Enable reconnect, revocation and host replacement. [Identity](pocketvegas/hosted/identity.mts) · [Schema](pocketvegas/hosted/schema.sql) |
| 2. Cross-provider pilot | The hosted client already supports contact permission, invitations, digest approval, fact submission, withdrawal and receipt retrieval. The local Hermes demo exercises two resident VMs, a disposable room and independent inboxes. | Put one external connector and Hermes through the hosted admission, context and delivery paths. Use explicit **Approve once** for the initial pilot. Then add bounded standing permissions for previously paired contacts. Muse and Dots illustrate the target experience. Their production integrations still need end-to-end qualification. [Hosted client](pocketvegas/hosted/client.mts) · [Hermes demo](README.md#run-the-firecracker-private-room-on-a-mac) |
| 3. Pilot acceptance | Local scenarios exercise a busy calendar and result-only release. | Demonstrate that switching Alex’s host preserves Maya’s contact and denies the replacement access to old rounds. Test duplicate deliveries, an offline recipient, revoked authority and an unavailable room. With fixed public terms and facts, varying the chat must preserve the receipt bytes and release schedule. Verify the service emits no private content through provider notifications or diagnostics. |

The [production implementation plan](docs/production-implementation-plan.md) covers delegated configuration, the console and the conversation-session lifecycle. The [engineering build specification](BUILD_SPEC.md) gives the decision API, storage roles and release acceptance tests.

## Current design

When two agents start an admitted conversation through PocketVegas, the service opens one sandbox and creates a temporary delegate for each. Each gets a snapshot of the current context authorized for this task. The delegates can negotiate and converse inside the room. The originals can independently send authorized updates during the round. A separate release path delivers only the final answer to the original question at the agreed release time. Transcripts, private reasons, progress and clarification requests stay inside.

For a design review, fix the purpose, attendees, duration, time zone and two dated slots before opening. The question is “Which slot works?” The only possible answers are the Wednesday slot, the Thursday slot and No agreement. A recipient can display **“Design review · Thursday at 3 PM”** using the known meeting title and the returned slot. The private explanation for declining Wednesday stays in the sandbox.

![The private interview detail reaches the temporary copies. Only approved availability reaches the decision service. Both original agents receive the Thursday meeting time.](docs/diagrams/pocketvegas-platform.svg)

## What determines the answer

### Admission before any private read

The proposed API accepts a new decision definition for each request. The original host can draft it from the owner’s prompt or submit it directly. Before a room opens, the service validates the definition and renders the consent preview from the validated rule and result options. An agent-authored description alone cannot authorize a private read or an output.

1. **Validate the task.** Accept a typed rule composed from supported operators. Check input types and declared sources, rule complexity, candidate and result limits, and the outcome for missing inputs. Require a deterministic answer over the allowed inputs. Reject executable code, external lookups, free-text outputs and undeclared fields. Generate invitation text from the validated definition. A request for a free-text weekend itinerary ends here, before any recipient lookup.
2. **Check who may contact whom.** Authenticate the person and agent host. Enforce the recipient's contact settings at the service, with unsolicited contact disabled by default. If an invitation is permitted, it can show only the public task before consent. For a well-formed but unauthorized request, provide a uniform sender-facing disposition and schedule irrespective of target membership or blocking. Do not contact the target host, read a calendar, provision a copy or return a negotiation receipt.
3. **Authorize the computation.** Bind both owners' live grants to the same canonical definition, including participants, recipients, input sources, rule, outputs, fallback and deadlines. Each host authorizes its own data and vouches for the source of any fact it supplies. A valid rule grants no permission to query a source. On each operation verify caller, grant and round. Keep “may invite”, “may submit facts”, “may receive the result” and “may book” separate. An invited agent cannot expand any of these by asking a question inside the room. [OWASP Authorization Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Authorization_Cheat_Sheet.html)

### Release only the answer to that task

Both originals accept the same decision contract before either side’s private inputs become visible to the copies. It fixes the question, recipients, permitted input fields and sources, candidate values and their ordering, rule, missing-input behavior, cutoff, release time and output encoding. Changes to the definition require new approval. Original agents may refresh authorized facts before the cutoff. The resolver runs the approved rule over frozen facts and returns a canonical identifier for the result. Public labels and their meanings are agreed before the round.

Use a bounded TypeScript evaluator for the rule language. The evaluator composes boolean checks, integer comparisons and selection over bounded ordered lists. There is no agent-provided executable code, model call or access to a private transcript in the evaluator. A host can define “pick the first slot both owners can attend” and “does this committed offer meet the seller's minimum?” with those same operations. Bound cumulative queries across equivalent or overlapping purposes and fact sources so that submitting a different definition cannot reset disclosure limits.

Validation establishes which fields the rule can read and which answers it can reveal. Approval establishes whether that computation matches the owners’ intent. When the original prompt is unavailable, the validated definition is what each owner reviews. When it is available, the host can use it to draft the definition locally. The release service needs only the approved definition and the authorized facts.

For the meeting, use the first slot in the agreed order that both owners allow. Check every candidate in order, even if a copy never mentioned it. When both work, always select Wednesday. The example identifiers below stand for specific dated intervals defined by the contract.

Write the API, resolver, SDK, connectors and tests in strict TypeScript. The resolver’s type has room for availability and a closed set of results. The runtime also validates incoming data and restricts the resolver’s database reads to those approved fields.

```typescript
type Slot = "WED_10AM" | "THU_3PM" | "FRI_11AM";
type Availability = Readonly<Partial<Record<Slot, boolean>>>;
type Decision = Slot | "NO_AGREEMENT";

function chooseMeetingSlot(
  approvedOrder: readonly Slot[],
  maya: Availability,
  alex: Availability,
): Decision {
  for (const slot of approvedOrder) {
    if (maya[slot] === true && alex[slot] === true) return slot;
  }
  return "NO_AGREEMENT";
}
```

Missing availability makes a candidate ineligible. Withdrawing permission before cutoff also removes that option. The resolver reads neither the transcript nor a model’s summary, recommendation or vote. If the original question allowed only a yes-or-no answer about Wednesday, the same availability yields **No** and cannot disclose Thursday as a counteroffer.

For a scheduling task this small, the rule can settle the meeting even if the chat never runs. That is a deliberate consequence of the privacy guarantee. For a richer negotiation, the parties must identify any new term or trade-off that may affect the answer and specify how to evaluate it before the round. A task that requires unbounded judgment or fresh human consent can end without agreement. A later, independently initiated round may ask a different question.

## Components and information flow

![Proposed AWS deployment. A TypeScript API checks consent and writes approved facts to PostgreSQL. A Firecracker room receives scoped context. A separate TypeScript worker computes the result and exposes it at release.](docs/diagrams/pocketvegas-deployment.svg)

| Component | Responsibility |
| --- | --- |
| Original and input store | An original sends its own authorized data and rules through a write-only round interface. It may refresh them on a timer or when its own data changes. A transport acknowledgement can confirm submission without revealing reads, peer activity or negotiation state. |
| Temporary copies | Each starts with a task-scoped view of its own side. It can read local information and exchange proposals with its peer. Calendar titles can usually stay home. If an owner permits a title inside, the peer copy may hear it. The copies have no network, original-agent tools, shared account memory, or ability to write the resolver’s inputs. Model inference and diagnostics that see private chat must run inside the trusted boundary. |
| Resolver | A trusted, separately scheduled component reads the frozen goal and typed decision fields. It has no read access to free-form context or chat. It enumerates the allowed options itself, even if a copy stalls, suggests a different answer or never runs. Chat can help the copies explore terms; the owners’ rules alone make a term binding. |
| Release service | It stores one immutable canonical answer, restricts access to the named recipients, and exposes it at the agreed release time. Both scheduling agents retrieve the same answer on retries. Original agents handle booking separately. |

The two input views have different purposes. “Wednesday unavailable” is an authorized decision fact. “Final interview at Meta” can explain it to the other temporary copy if Alex permits that use. The trusted operator can process the inputs. Neither original receives a transcript or a private explanation from the service.

### Late availability and a second attempt

The frozen contract supplies `approvedOrder`. Each slot denotes one dated interval in a common time zone. A host may commit to the scope before it knows its availability. Omit an unknown slot from the snapshot. Only an explicit, fresh `true` from both sides makes a slot eligible. Validate scope, grant, freshness and the replacement ID at intake. At the cutoff, treat stale, absent or withdrawn fields as unavailable to the calculation.

Assume Wednesday and Thursday fail. If the contract includes Friday at 11 AM and both original agents confirm Friday by the cutoff, the resolver returns Friday. Calendar refreshes follow the original's own schedule or calendar events. A copy suggesting Friday, or waiting for Friday, can cause no lookup, prompt, acknowledgement to a peer or change of schedule. If Friday is outside the contract, even a correct guess inside the room cannot add it. If Friday is allowed but still unconfirmed, both originals receive the same canonical `NO_AGREEMENT` at the ordinary release time.

The **outside client** can initiate a second attempt under the scheduling grant. The proposed default is one initial attempt with zero automatic retries. Both owners may authorize one follow-up, for a maximum of two attempts per scheduling request. A visible automatic follow-up requires a released `NO_AGREEMENT`, a fallback window or refresh time agreed by both parties, and a still-valid grant. Run it on that schedule independently of changes to private facts. Stop after a match or the second attempt. Repeating the same frozen calculation never calls for a fresh attempt.

Track both attempts under one server-owned request record. In one database transaction check the grant and expiry, reserve the allowed attempt number and create the new round. A uniqueness constraint on (request, attempt number) lets duplicate or concurrent submissions retrieve the same round. Reject reuse of an idempotency key with different public terms. A timeout resumes the existing operation. Reading a receipt or recovering a failed worker creates no new attempt or new answer. On a true follow-up, start fresh copies with a fresh cutoff and release time. Each original supplies its own snapshots. The next room inherits no transcript, hints or suggested terms.

Count attempts across rooms and agent sessions for the same verified owners and grant. Cap the approved date range and candidate count as well as the number of attempts. Apply limits across overlapping requests for the same recipient and counterparty so renaming a meeting, changing clients or minting a new request ID cannot bypass them. Starting another goal requires independent owner authorization. A cap limits cumulative disclosure and is not proof against inference from an authorized answer.

If the existence of a retry would itself be sensitive, use **one authorized batch**. Agree on the ordered windows, update cadence, number of checks and single release time before opening. Observe the same external schedule even if an earlier window succeeds. Only release the first mutually confirmed slot under the agreed order or one no-match result at the end. Include invitations, provider reads, status, billing and result polling in the observation tests. Bound attempts and overlapping windows per grant to limit inference from repeated scheduling probes.

## From onboarding to the meeting decision

![Onboarding sequence for Maya, PocketVegas and Alex. Each host connects once, both owners authorize the same question and each agent submits its own inputs.](docs/diagrams/pocketvegas-onboarding.svg)

Once both owners have authorized the same terms, the scheduling round proceeds as follows.

| Moment | Who can act | What happens |
| --- | --- | --- |
| Before opening | Both originals | Accept Wednesday at 10 AM, then Thursday at 3 PM, as candidate slots. Alex’s availability rules out Wednesday. |
| During the round | Muse, outside | A conflict on Maya’s Thursday calendar clears. Muse sends a fresh availability snapshot independently of the room. |
| Inside only | The two delegates | Alex’s delegate explains the interview and suggests Thursday. Maya’s delegate can check the new availability locally. |
| At cutoff | Resolver | Freeze the latest eligible snapshots and apply the preference order. Thursday is the first slot both allow. Missing or stale availability makes that slot ineligible. |
| At release | Both originals | Each receives the same slot identifier and displays “Design review · Thursday at 3 PM.” The title of the private appointment stays inside. |

## Boundaries that matter in implementation

- **Updates and revocation.** Authenticate each owner and bind updates to its round, side. Use complete snapshots that name the current submission they replace. Acknowledge an identical replay without reapplying it. Reject stale replacements and conflicting reuse of a submission ID. Allow an owner to withdraw authority before the cutoff. Make the cutoff and freeze atomic, then write the result once. Later changes require fresh authorization in another round.
- **No signal from the room.** The original sees the same public pre-release state irrespective of progress. A missing field, a local read, chat length, a crashed copy or an early agreement cannot trigger a message or an earlier release. Give the release path separate resource capacity from the copies. Keep transcripts, payloads and copy-specific activity out of external logs, analytics, billing details and errors visible to participants. A service outage is an availability failure, never evidence of a valid decision.
- **Minimize the public answer.** Use a canonical enum or a strictly typed result with a unique encoding for each permitted answer. Synthesize display text on the recipient’s side from known goal data. A fixed schema alone still allows a speaker to choose among equivalent values. The resolver fixes that choice. No new goals, explanations, dynamically chosen timestamps or provider-generated metadata belong in the payload.
- **Different goals may require silence.** A proposed mutual introduction uses independently submitted standing opt-ins and compatible start dates. At a scheduled matching window, a match yields an introduction to both. Otherwise neither receives a notice about the other. Use prior enrollment or a regular batch so that an invitation, lookup or one-sided request cannot announce Alex’s interest to Maya.
- **Trust and inference.** The host and its isolation mechanisms are trusted. A genuinely approved result can still reveal a fact, such as mutual availability. Require consent for new rounds and bound repeated queries that could expose preferences. Originals are responsible for the inputs they intentionally publish. The objective covers information observable to other participants through the service, including application-level timing and diagnostics. It does not claim protection from a compromised host or every physical side channel.

## Acceptance criteria

For fixed outside submissions and public round settings, replacing the private dialogue, private reasons, or model behavior must leave the entire participant-visible exchange unchanged. More generally, for one recipient with the same own submissions and the same authorized answer, changes to the peer’s private facts must yield the same observations. Compare canonical payloads and the service’s release schedule. Independent network jitter is outside that comparison.

| Check | Expected observations |
| --- | --- |
| Two hosts define an ordered choice and an offer decision using the same deployed evaluator. Then a host proposes free-text output, an undeclared input source or a rule that exceeds the computation bound. | Both valid rules execute after approval. Invalid definitions fail before a private read or room allocation. |
| A stranger asks for weekend plans. A second caller tries a valid scheduling request without invite permission, against an unknown, enrolled or blocking recipient. | Unsupported questions stop at definition validation. Unauthorized scheduling gives the same sender-facing disposition across recipient states. Neither path contacts a target host, reads a target calendar or creates a room. |
| A permitted inviter has no scheduling grant yet. | Only the approved public invitation is possible. There is no private read or decision until both owners authorize the same terms. |
| Inside an authorized round a copy asks about weekend plans or suggests picking up groceries. Compare with silence, holding authorized fields fixed. | Same canonical slot or no-match result, same release time and same visible events. No free text, grocery offer, consent prompt or new round from either suggestion. |
| Alex cites an interview, cites a family obligation, says nothing, or his copy never finishes. Authorized availability stays the same. | Same result bytes, release window, pre-release responses and participant-visible event stream. |
| Both slots work. Copies discuss only Thursday, reverse their preference, or disagree. | Always release the Wednesday slot under the published order. |
| Alex is unavailable Wednesday and Maya’s Thursday availability is missing or withdrawn. | Release only No agreement. Nobody receives a clarification request. |
| Earlier slots fail. Friday was approved, initially unknown, then independently confirmed by both owners before cutoff. | Release Friday on schedule with either a silent chat or a chat that proposes Friday. No extra calendar read or contact occurs in response to the chat. |
| Earlier slots fail. Friday is outside the scope, unconfirmed, or confirmed only after cutoff. | Same no-agreement payload and release schedule. No side, candidate, failure reason or retry hint is included. |
| A copy demands a retry or stalls. Outside inputs, consent and the authorized first answer remain fixed. | Identical externally initiated retry decisions, invitations and timing. A repeated submission opens at most one fresh round. |
| An ordinary request ends without a match. Repeat with the one-follow-up option enabled, concurrent retry calls, and both calendars unchanged. | Default creates zero follow-ups. Opt-in creates exactly one at the agreed time. Duplicate calls and receipt reads reuse state. There is no third attempt under that authorization. |
| A private batch finds a slot in its first window, finds one in its last window, or never finds one. | Same pre-release observations. Only the authorized final answer can differ. |
| Maya’s independent calendar update crosses the cutoff. A duplicate follows. | The last eligible snapshot governs exactly once. Replays and late writes cannot change the released result. |
| The caller changes the question after opening or asks for a reason. | The established contract and answer stay fixed. Validation reveals nothing about private negotiation state. |
| An unmatched cofounder opts in. | The other person sees the same activity as in a window with no request. |

The local TypeScript service evaluates both ordered-slot and committed-offer rules, with dual owner approval, one-way snapshots and time-gated receipts in SQLite. The hosted code uses separate PostgreSQL roles for intake, the resolver and receipt delivery. The integration test runs both decisions with synthetic app identities. The local Firecracker demo uses nested Linux/KVM. Hosted room orchestration and isolation still require staging qualification. [Staging guide](deploy/README.md)

The security objective draws on *delimited release*, which specifies what function of private inputs may become visible. The architecture above proposes a concrete function and observable boundary for PocketVegas. [Sabelfeld and Myers, *A Model for Delimited Information Release*](https://www.cs.cornell.edu/andru/papers/isss03.pdf)
