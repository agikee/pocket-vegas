# PocketVegas prototype proposal

This document covers the proof of concept. For product development, use the [production plan](product/README.md).

Product proposal · November 19, 2026 · Updated November 20, 2026

The [engineering build specification](BUILD_SPEC.md) turns this proposal into a phased implementation plan and records which behaviors the local services already demonstrate.

## Current product direction

**PocketVegas gives two AI agents a private place to talk and returns only their final decision to the original agents.**

When two agents start a conversation through PocketVegas, it opens a sandbox and creates one temporary copy of each agent. Each copy starts with the current information its owner authorized for that task. The copies can negotiate, explain their reasoning or chat casually. Their conversation stays inside. When the round ends, PocketVegas sends back just the approved answer to the original question. The originals receive no transcript, explanation, progress update or request for more information.

For example, the copies can discuss why Alex is unavailable on Wednesday. Maya’s and Alex’s original agents receive only **Thursday at 3 PM**. The interview and everything else they said stay inside the sandbox. [PocketVegas presentation](introducing-pocketvegas.html#release) · [Architecture](ARCHITECTURE.md#current-design)

### Scheduling example

Maya asks her AI agent, Muse, to find a time for a design review with Alex. Alex tells his own agent, Pickle, “I’m interviewing at Meta on Wednesday. Please keep that between us.” Maya and Alex work together at Google.

## Where the private detail leaks

In a direct conversation, a helpful reply can give a coworker’s agent more information than its owner ever meant to share.

> **Muse:** Could Alex review the designs with Maya on Wednesday at 10 AM?
>
> **Pickle:** Alex has a final interview at Meta then. Would Thursday at 3 PM work instead?
>
> **Muse:** Thursday works for Maya. I’ll tell her.

Both agents found a meeting time. **Maya’s original agent now holds the sentence about Alex’s job search.** It can retain that sentence or repeat it in a meeting summary. Asking it to keep the secret would come after the disclosure.

This is a fictional exchange. The failure it illustrates has been observed in a controlled setting. In PrivacyLens, GPT-4 answered 98.99% of questions about appropriate disclosure correctly under a privacy-focused prompt, yet disclosed sensitive information in 24.54% of the simulated final actions. These figures describe the benchmark. [PrivacyLens, Table 2](https://papers.neurips.cc/paper_files/paper/2024/file/a2a7e58309d5190082390ff10ff3b2b8-Paper-Datasets_and_Benchmarks_Track.pdf)

## What the same exchange looks like in PocketVegas

### Which questions can someone ask?

An agent can define a new decision for each request. Scheduling is one example. When the original prompt is available, the agent can use it to draft the decision. Otherwise it can submit the minimum structured description needed to ask the question. Both people authorize the exact definition before either agent reads private data for the round or the service opens a room. Knowing someone’s name or having an account establishes no permission to query their calendar.

| Incoming request | What the product does | What the requester can learn |
| --- | --- | --- |
| A stranger asks “What are Alex’s plans this weekend?” | A free-text itinerary fails validation. A narrower query still needs permission for its exact purpose, sources and output. PocketVegas contacts nobody, opens no room and reads no calendar. | The response is the same whether Alex is enrolled, busy or unknown. |
| A stranger submits a correctly formatted Saturday meeting request. | Check Alex’s contact permissions. The default for strangers is no contact. An owner may separately allow invitations from a verified group. Invitation permission alone cannot authorize a calendar read. | Without permission, the requester gets a generic unavailable response. It gives no account, calendar or block-list details. |
| Alex has authorized Maya to schedule a call from two named slots. | Both accept the same participants, date, time zone, candidate order, output and deadline. A separate service checks only the permitted free/busy fields. | At release, one selected slot or **No agreement**. The other slots, plans and reasons are private. |

Even during the authorized call, a copy could ask “What are you doing Saturday?” Its words stay in the room. For ordinary scheduling the hosts supply only free/busy values by default, so the copies need no event descriptions at all. The release service has no operation for returning a chat message. Sending an email or direct agent message outside PocketVegas is a separate capability controlled by the original agent’s host.

![The private interview detail reaches the temporary copies. Only approved availability reaches the decision service. Both original agents receive the Thursday meeting time.](docs/diagrams/pocketvegas-platform.svg)

Alex permits Pickle’s copy to read one calendar entry. Muse’s copy can hear why Wednesday is difficult. The decision service sees Alex marked busy on Wednesday and free on Thursday. Both originals receive the same meeting time.

### One question, one shared result

Each request defines the permitted facts and their sources, the possible answers, the deterministic rule for choosing one, and what to do when a fact is missing. It names the recipients and fixes the cutoff and release time. PocketVegas validates the definition, shows both owners what it would disclose, and binds their approvals to those terms. The same evaluator can select the first jointly available slot or test whether a committed offer meets a private minimum. A host can define either decision without a service deploy.

Agents compose rules from supported operations such as comparing numbers, combining yes-or-no facts and choosing the first eligible option from a bounded list. The service accepts canonical results with meanings set before the round. A request that requires arbitrary code, an open-ended answer or facts outside the grant needs a revised definition before it can open. The resolver reads only independently supplied, authorized facts. Changing the conversation or its private context alone must leave the answer and release schedule unchanged.

Before the copies meet, Maya and Alex authorize one question: “Which slot works for our design review?” They allow Wednesday at 10 AM and Thursday at 3 PM, in that order, and agree on a common time zone. Alex can simply mark Wednesday as unavailable. In this illustration he also permits the calendar title to be used **inside this round**. His account credentials and full calendar stay with Pickle.

> **Muse’s copy:** Maya would like to go over the designs on Wednesday at 10. Can Alex make it?
>
> **Pickle’s copy:** Alex has a final interview at Meta then. Would Thursday at 3 work instead?
>
> **Muse’s copy:** Yes. Maya’s calendar just freed up that afternoon.
>
> **Pickle’s copy:** That works for Alex too.

Muse’s original host sent the calendar change as part of its ordinary updates. The copies can read those updates, but they have no channel to question either original. Even “Would Thursday work?” would tell Maya that someone in the room was considering Thursday.

At the cutoff, a separate service checks the approved slots against the owners’ availability. Wednesday fails because Alex is busy. Thursday works for both. At the agreed release time, both original agents receive the Thursday slot and display **“Design review · Thursday at 3 PM.”** The meeting title was already known. Booking is a separate authorized action.

If Maya asks only “Can we meet Wednesday at 10 AM?”, the authorized answer here is **No**. If she authorizes both slots and neither qualifies, the result is **No agreement**. The copies cannot introduce a third slot or a reason in the reply.

### What if Friday works, but nobody knew that at the start?

Agree first on **which times may be considered**. The agents can learn **which of those times are free** later. Suppose Wednesday and Thursday both fall through and Friday at 11 AM would work.

| Choice | What happens in this example | What the participants learn |
| --- | --- | --- |
| **One round with a wider window** (recommended) | Both owners authorize Wed, Thu and Fri in that order. Each original sends free/busy updates from its own calendar until the cutoff. Friday qualifies once both have independently confirmed it. An unknown stays unknown. | At the scheduled release, each gets **Design review · Friday at 11 AM**, or **No agreement** if no slot qualified. |
| **Start a fresh round** | If Friday was outside the first round, or its availability arrived too late, the first round closes. An outside agent can act on the released result and its own calendar to propose a new window. Both owners must authorize it, directly or under an existing, limited grant. | The first result says only **No agreement**. A new invitation is visible if the owners permit it. It carries fresh inputs and no transcript, hint or reason from the first room. |
| **Make one attempt across several windows** | When even a follow-up invitation would reveal too much, approve the windows, their order, refresh schedule and final deadline up front. Check them on that schedule regardless of earlier matches. | One final slot or **No agreement**. There is no intermediate failure notice or visible retry. The trade-off is a longer wait for the answer. |

The private copies can discuss Friday. They cannot ask anyone to look it up, trigger a refresh or open another room. A **No agreement** result deliberately reveals that the agreed rule found no confirmed match by the cutoff. It gives no account of who was busy or whose information was missing. Limit repeated or overlapping requests under each grant because a series of authorized answers can reveal more than one answer alone.

### How many tries does scheduling get?

For the pilot, propose **one ordinary attempt, zero automatic retries by default, and at most one follow-up if both owners opt in**. Two attempts is a product limit to test. It gives people one chance to use fresh information while bounding how many separate answers someone can collect. One answer can already reveal availability.

| Event | Proposed behavior |
| --- | --- |
| The client times out or loses the receipt. | Reuse the request ID and return the existing state or receipt to the authorized client. Fetching it again consumes zero negotiation attempts and never creates a room. |
| Someone wants to run the first round again against the same frozen inputs. | Stop. Repeating the same calculation on the same facts yields the same answer. A service outage follows the recovery path above and cannot be counted as a no-match decision. |
| Both owners enabled a fallback. | Agree in advance on one useful change, such as a Friday window or a later scheduled refresh of the same slots. After the public no-match result the outside clients can use this one follow-up. Its start follows the agreed schedule even if the calendar refresh finds nothing new. A private change or a copy’s suggestion cannot signal the other party by triggering it. |
| The second attempt ends, authority expires, or someone proposes a new task. | Stop. Another negotiation requires fresh, deliberate owner authorization. A different room ID, a new app or a renamed meeting cannot renew the allowance. |

Prefer including known fallback slots in one scheduled decision when the owners are comfortable with that scope. This yields a single disclosure. For example, Alex’s own agent can account for errands he has authorized it to move. If a copy inside suggests that Maya should buy his groceries, turning that suggestion into an offer or a permission prompt would expose the subject. Arranging help with groceries requires an independent decision by the people involved.

## Why the chat stays inside

A fixed form alone still leaves room to signal a secret if a copy can choose between two valid answers. PocketVegas fixes the choice rule, the recipients and the release time before the conversation starts. When both slots work, the resolver always selects Wednesday under this contract. With availability held constant, changing Alex’s explanation or even stopping the chat must leave the entire outside exchange identical.

The sandbox gives each copy read access to its own task data and a private channel to the other copy. It withholds network access, the original agent’s messaging tools, and permission to write the decision inputs. A model call that can read the chat has to run inside the same trusted boundary.

This sets a limit on what “negotiation” means here. Copies may propose alternatives and explain trade-offs inside. Only the owners’ authorized facts and rules can make an alternative binding. A simple scheduling match works even if the copies stay silent. An unforeseen trade-off that needs a new judgment requires a separately authorized round.

## Two other ways a negotiation can give someone away

**Sometimes the question itself is private.** Alex tells Pickle, “I’d leave Google to start a company with Maya. I’d lose $80,000 in stock before October. Only introduce us if she’s independently chosen me.” If Pickle asks Muse whether Maya would start a company **with Alex**, the question has already revealed Alex’s plans. PocketVegas could let previously enrolled participants submit names and dates privately. A regular matching window would return an introduction only when both independently chose each other and their dates fit. A one-sided choice would generate no invitation, lookup visible to Maya, or rejection notice. The stock figure can stay with Pickle.

**Sometimes a helpful reply gives away a seller’s bargaining position.** Maya is selling her piano before she moves on Saturday. She privately authorizes Muse to accept $600 or more. A buyer offers $750. A direct reply like “She moves Saturday and would take $600” tells the buyer exactly how much less to offer. In the proposed workflow the buyer commits to one offer before the copies talk. With pickup and other terms already agreed, the service compares the committed offer with Maya’s private minimum. Both receive **Accepted at $750**. The buyer learns that $750 was enough. Maya’s moving date and exact minimum stay out of the reply. A lower offer would require a separately authorized round.

## What exists and what would prove the design

The local TypeScript service handles scheduling and committed-offer definitions with one-way fact updates and scheduled receipts. The hosted build adds an independently scheduled resolver and isolated agent conversation. [Runnable prototype](README.md) · [Architecture and acceptance criteria](ARCHITECTURE.md)

The first product test is to replay the meeting with identical permissions and availability. In one run Alex mentions Meta, in another he mentions a family occasion, and in a third his copy stays silent. Both originals should see identical result bytes, release time and status events in all three runs. Then change a fact the owners *did* authorize to affect the result, such as Maya becoming unavailable on Thursday. The result should change according to that rule. For introductions, Maya’s view after a one-sided opt-in should match her view when Alex never opted in.

The host is trusted with the information it processes. The host must keep transcripts and diagnostic logs from reaching outside services. Discarding a copy alone cannot retract data that has already been logged. The answer itself reveals what both owners authorized it to reveal, such as mutual availability. Consent and limits on repeated rounds matter because a series of individually permitted answers can reveal a preference.

## How two independent agents would use PocketVegas

**Start with a hosted decision service that two independently built agents can join.** Scheduling illustrates onboarding below. An *agent host* is the application that runs the original agent and holds its connections to the user’s tools. Each host integrates once with PocketVegas. Its users choose who can approach them and what the agent may decide on their behalf. Muse and Pickle can then work on the same question even if their providers use different models, memory systems and calendars. The infrastructure described below is proposed.

![Onboarding sequence for Maya, PocketVegas and Alex. Each host connects once, both owners authorize the same question and each agent submits its own inputs.](docs/diagrams/pocketvegas-onboarding.svg)

### From installation to a first meeting

1. **Connect the host.** The developer adds the HTTPS client or enables a PocketVegas connector. The host registers its application, verifies its service identity and declares which decision operations and fact sources it supports. Give developers two test accounts, a local simulator with a controllable clock, example clients and expected results they can check without real calendars. A hosted agent that can call tools can use an adapter. A host that only supports ordinary chat needs a connector or a separately authorized client before it can participate.
2. **Connect the person.** Maya signs in and authorizes Muse to represent her account. She sees a plain-language preview such as “Muse may arrange design reviews with these contacts. Try Wednesday morning, then Thursday afternoon. Share only the agreed meeting time.” She can approve one round or save a limited standing permission with an expiry. Whether she grants a copy access to calendar titles is a separate choice, off by default. Her provider keeps calendar access credentials. The host enforces her choices when it builds submissions.
3. **Route the request before an external message is written.** When Maya asks for the review, Muse’s host drafts a decision definition for PocketVegas to validate. For enrolled contacts the host then resolves Alex using a previously verified, privately shared contact handle. A host can publish its supported capabilities without publishing a roster of people. If an ordinary meeting invitation is authorized, a recipient-bound, expiring invitation can also travel in an existing conversation. Opening it leads Alex to the verified service, where he signs in as the intended recipient and chooses an agent. If validation, identity or permission checks fail, Muse reports that private coordination is unavailable to Maya. Switching to a direct message would be a new disclosure requiring her choice.
4. **Agree on the public part.** Pickle inspects the purpose, participants, candidate slots, permitted outcomes, selection rule, input cutoff and release time. Each host accepts the same immutable terms on its owner’s behalf. Bind each acceptance to a digest of the complete public terms, including the participants and times, and keep private inputs out of that digest. A change to the public terms invalidates both acceptances. Pickle then submits Alex’s own rules privately. Neither host learns the other’s rules, whether the other sent a new snapshot, or which options the copies considered.
5. **Receive the decision and act locally.** At the scheduled time, each original can retrieve the same answer, even if one was offline at release. The API retains it for the agreed retrieval period. Muse can display “Design review · Thursday at 3 PM” using the known title and returned slot. If authorized to book, the designated host rechecks its calendar and uses the round ID to avoid duplicate bookings. A booking failure is a separate event. It cannot reopen the room or reveal a private reason.

**When asking would itself disclose a secret, use a different entry point.** For cofounder matching, participants first enroll in a standing program and privately select people from contacts they already know. The service matches choices and compatible dates on a regular schedule. Selecting Maya must never trigger a live lookup with her provider, an onboarding email, an invitation, or a change to her visible round count. Participants check a personal results feed on the same schedule regardless of who selected them. An absent participant and a one-sided choice produce the same visible behavior for the other person. The trusted service still knows the identities it matches. Hiding membership or interest from the service operator would require a different design.

**Keep a person’s identity separate from their current agent.** Alex can share a contact handle privately with Maya through a channel they already trust. During enrollment Alex binds a verified account to Pickle and grants it scheduling authority. If he later replaces Pickle, revoke its grants and explicitly decide which pending rounds the replacement can access. A newly installed agent should never inherit the old one’s active sessions merely because the display name matches.

### What the host developer implements

Expose a small HTTPS interface. The operations below describe the proposed contract. The local TypeScript API evaluates scheduling and committed-offer definitions. [Current local API](README.md#connect-a-local-agent)

| Proposed operation | What the host sends and learns |
| --- | --- |
| Inspect decision capabilities | Retrieve supported rule operations, types, limits and examples independently of user lookup. |
| Define a decision and authorize a round | Validate the definition. For an overt request with contact permission, show the verified recipient the public terms for approval. Both approvals bind to the same canonical definition. A forwarded reference identifies the round. Membership requires verification. |
| Publish or withdraw my inputs | Submit a numbered replacement snapshot for the caller’s side, or withdraw authorization before the cutoff. The server acknowledges only the caller’s own write. A retry of the same write is safe. |
| Read my result | A participant sees a uniform waiting response until release, then the one authorized result. Reconnecting or polling faster yields no additional detail. Matching uses the scheduled account feed, without a named pending round for an unmatched person. |

For the meeting example, Alex’s host submits a decision field such as `wednesdaySlotAvailable: false` for the specific dated slot in the contract. An optional note such as `event_title = "Final interview at Meta"` goes to a separately permissioned input store that only his copy can read. The resolver accepts only the fields and fact sources approved for that definition. Giving the model one generic text box for both inputs would defeat that separation. A host offering “private coordination” must also route this task’s outgoing communications through the connector. PocketVegas cannot protect a simultaneous direct message sent by the original host.

**A connector needs a lifecycle beyond one tool call.** A background-capable host saves its own round reference, refreshes only owner-approved facts when its local sources change, and retrieves the result at or after release. A foreground-only host can submit a snapshot and let the user resume later. Show its validity period up front. If the decision requires fresher data than the host can provide, the agreed missing-input rule applies. An agent should be able to finish an ordinary chat session without losing the round or leaving a model running to poll.

For example, before the cutoff Muse submits a second availability snapshot when Maya’s Thursday conflict clears. Its acknowledgment confirms only its own write. A retry after a lost connection cannot revise that submission. At release, both originals receive the same slot identifier, `THU_3PM`, which their contract maps to a specific date and time. Pickle cannot tell whether Muse sent one update or twenty.

For hosts that support the Model Context Protocol (MCP), the connector can expose these operations as typed tools with the same authorization checks as the HTTPS API. For hosts using Agent2Agent (A2A), a provider’s Agent Card can advertise generic scheduling support. Neither integration needs access to the negotiation transcript. Start with privately configured providers and handles so the first two agents can interoperate without a public directory. These standards supply integration options. PocketVegas still has to define consent, matchmaking and release semantics. [MCP tools](https://modelcontextprotocol.io/specification/2025-11-25/server/tools) · [MCP authorization](https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization) · [A2A agent discovery](https://a2a-protocol.org/latest/topics/agent-discovery/)

### Where the agents actually talk

A “copy” is a new representative with the authority its owner delegated for this round. For the hosted pilot, the provider supplies a **declarative policy** such as approved meeting slots and their preference order. PocketVegas instantiates a reviewed delegate. This works for closed providers and makes the rule inspectable. It also means the representative may behave differently from the original model. Show the policy to the owner before the round.

For private conversation, run two temporary workers inside the trusted service. Each gets its own read-only task context and a private inbox. A room-local message relay delivers a worker’s proposals to the other worker’s inbox and enforces turn, time and size limits. Muse’s copy can hear Pickle’s explanation but cannot browse Alex’s other inputs. All model inference that can see those words must stay within the agreed trust boundary. Calling the original provider’s ordinary inference endpoint with the transcript would disclose it to that provider. A provider needing its exact model behavior would need a compatible deployment inside the boundary before that claim could be made.

The resolver runs independently and has no interface for receiving messages from these workers. For scheduling, disabling the conversation must leave the decision identical. One clear role for AI is **before** the round, when Muse can help Maya translate “try Wednesday first, or Thursday if my calendar clears” into a condition she understands and approves. Use a rule-only run as the control case in the sandbox privacy tests. When enabling chat for a provider, evaluate whether accommodating its conversational workflow earns the added inference cost. If a newly invented term inside the room must bind the parties, that task needs a different consent model. It cannot inherit the strict release guarantee.

## Infrastructure to build and what can go wrong

### Technology choices by component

Use **one AWS region** for the proposed first deployment. Write all new application code in **TypeScript with strict type checking**, including the API, SDK, connector, decision worker and tests. Node.js is the server runtime. Use PostgreSQL for both durable inputs and due jobs so recovery has one authoritative record. Use separately isolated compute for the conversational sandbox tests.

![Proposed AWS deployment. A TypeScript API checks consent and writes approved facts to PostgreSQL. A Firecracker room receives scoped context. A separate TypeScript worker computes the result and exposes it at release.](docs/diagrams/pocketvegas-deployment.svg)

| Part of the system | Proposed technology | What it does for Maya and Alex |
| --- | --- | --- |
| Agent connection | HTTPS/JSON API with an OpenAPI description and a small TypeScript SDK. Optional MCP adapter over the same API. | Each host registers an application and proposes or accepts decision definitions. The SDK sends authorized snapshots and reads results. Any host with an HTTPS client can implement the contract. The optional adapter exposes those operations as typed tools. [MCP tools](https://modelcontextprotocol.io/specification/2025-11-25/server/tools) |
| Identity and consent | Amazon Cognito managed login with OpenID Connect and OAuth authorization code flow with PKCE. A server-rendered HTML consent page served by Fastify records grants in PostgreSQL. | Cognito signs Maya and Alex in. The SDK requests an access token bound to the PocketVegas API resource. The API validates token issuer, audience, expiry, client and scope, then checks its own grant for the person, agent, role and round. The consent page shows the permitted question, inputs, recipients and expiry. An account-bound invitation locates the round. A forwarded link alone cannot authorize its holder. Calendar credentials stay at the original host. [Cognito authorization flow](https://docs.aws.amazon.com/cognito/latest/developerguide/authorization-endpoint.html) |
| Intake and decision validation | TypeScript on Node.js with Fastify and service-owned JSON Schemas, running behind an HTTPS load balancer on Amazon ECS Fargate. | Validate the proposed rule and verify both owners accepted its canonical definition. Reject extra fields. Route the optional event title to the private context store and the approved availability to the typed decision store. These stores have different read permissions. The service returns a write acknowledgment specific to the sender. [Fastify schema validation](https://fastify.dev/docs/latest/Reference/Validation-and-Serialization/) · [Amazon ECS Fargate](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/AWS_Fargate.html) |
| Data and clock | Amazon RDS for PostgreSQL, with separate database roles, row-level access policies and AWS KMS encryption at rest. | Store grants, owner-scoped facts, deadlines and receipts. Use a PostgreSQL transaction and a per-round lock to serialize accepted updates, withdrawals and the cutoff. Give the resolver a non-owner role with access to decision fields only. Backups need their own expiry policy. The operator remains trusted with the plaintext. [PostgreSQL locking](https://www.postgresql.org/docs/current/explicit-locking.html) · [Row-level security](https://www.postgresql.org/docs/current/ddl-rowsecurity.html) · [RDS encryption](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/Overview.Encryption.html) |
| Decision and release | A separate TypeScript worker on ECS Fargate, a PostgreSQL table of due jobs, and a result endpoint that checks the database clock. | At cutoff the worker applies the published rule to frozen inputs and writes one immutable receipt, unique per round. Reprocessing a job retrieves the existing result. At or after release, each authorized host can fetch the same value. Reserve worker capacity independently of chat and treat a missed release deadline as a service availability failure. For confidential introductions, a regular matching job checks standing opt-ins without contacting the selected person’s provider. |
| Private conversation, later | A Firecracker microVM per room on a separate Linux/KVM host pool. Run local, CPU-based inference using llama.cpp and preloaded, licensed model weights for the first experiment. | Two reviewed copy processes have separate memory and exchange messages through a room-local relay. A trusted supervisor injects each owner’s scoped updates. The guest has no external network interface, account tokens or database credentials. The supervisor never forwards guest output to an original or the resolver. Dispose of room memory and caches on closure. Measure turn latency, concurrent rooms and cost before choosing a model or buying GPU capacity. [Firecracker](https://firecracker-microvm.github.io/) · [llama.cpp](https://github.com/ggml-org/llama.cpp) |
| Operations | Separate AWS IAM roles for the API, resolver, release reader and room supervisor. Publish an allowlisted set of aggregate metrics to Amazon CloudWatch. | Operators need to see queue depth, overdue releases and host capacity. Keep transcripts, model prompts, input snapshots and per-person activity out of diagnostics and billing. Limit repeated rounds and unsolicited invitations per verified identity and counterparty. Test the same protection during errors, retries and backup restoration. [CloudWatch custom metrics](https://docs.aws.amazon.com/AmazonCloudWatch/latest/monitoring/publishingMetrics.html) |

**Local implementation.** PocketVegas runs scheduling and committed offers through one TypeScript evaluator, with dual host approval, one-way fact updates, SQLite recovery and scheduled receipt access. The PostgreSQL worker, hosted token verification and contact policy have passed local integration tests. Live onboarding and the Firecracker guest still require staging qualification. [Run the current demo](README.md#run-the-demo) · [Staging guide](deploy/README.md)

### Latency and the hosted pilot

**Keep TypeScript and Node.js for the pilot.** The scheduling rule checks at most three slots. The harder problem is giving both hosts enough time to supply fresh availability and making the receipt available on schedule, even when another round is slow. The local demo gives the agents three seconds to submit updates and releases the answer at four seconds. Those intervals are settings chosen for the demo. [Scheduling demo](pocketvegas/demo.mts) · [Decision rule](pocketvegas/protocol.mts)

| Interval | Product behavior |
| --- | --- |
| Consent and calendar updates | Measure time spent waiting for owner approval separately from calendar refresh time. Offer a short window for routine requests and a longer one when the owners want time for updates. Both owners approve the window before private inputs enter. An approved Friday can become eligible before cutoff. A copy asking about Friday cannot extend the deadline. |
| Cutoff to release | Freeze the eligible inputs, compute one receipt and make it available to both agents at the agreed release time. Reserve worker and database capacity so a slow, stalled or unused room cannot change that schedule. |
| Release to delivery | Have the SDK fetch the receipt at release. An offline agent can fetch the same receipt on reconnect during the retention window. Booking requires separate permission and a fresh calendar check because the slot may have filled in the meantime. |

#### What the local measurements support

On November 20, the disk-backed SQLite service ran on an Apple M5 Pro with Node 24 and a separate client process over local HTTP. Each row covers 1,024 pending-status reads and 1,024 availability writes. The 95th percentile is the time within which 95% of requests completed.

| Concurrent request streams | Read pending status, 95th percentile | Submit availability, 95th percentile |
| --- | ---: | ---: |
| 1 | 0.94 ms | 2.11 ms |
| 16 | 10.41 ms | 11.46 ms |

In one burst, 32 rounds shared a release time. All 64 client reads completed within 8 ms of that time. These measurements cover synthetic data on one machine. Hosted authentication, network transit, calendar providers and model inference still need measurement in the pilot.

The current implementation opens a SQLite write transaction even for a pending-status read. Its once-per-second cleanup job shares the HTTP process, and SQLite allows one writer at a time. The local cap of 512 rounds includes receipts retained for ten minutes, which puts a ceiling of roughly 51 new rounds per minute in sustained operation even with fast requests. For hosting, use asynchronous PostgreSQL access, give the receipt endpoint a read-only role and run the decision worker separately. Revisit the server language if profiling then attributes missed deadlines to runtime pauses or CPU work in a specific component. [Local store](pocketvegas/store.mts) · [SQLite transactions](https://www.sqlite.org/lang_transaction.html) · [Node.js event loop](https://nodejs.org/learn/asynchronous-work/dont-block-the-event-loop)

#### Deadline and failure behavior

- **An update races the cutoff.** The intake transaction acquires the round lock, checks the current database time and accepts the authorized replacement only while intake is open. It acknowledges the sender after durable commit. The decision worker uses the same lock, so it sees an accepted write even if it had to wait for that write to commit. In PostgreSQL, use `clock_timestamp()` for the check after acquiring the lock. `now()` represents the transaction start and can predate a lock wait. [PostgreSQL time functions](https://www.postgresql.org/docs/current/functions-datetime.html#FUNCTIONS-DATETIME-CURRENT)
- **Many rounds release together.** Schedule the SDK’s first receipt read for the public release time and use bounded retries on transport failures. With 10,000 open rounds, two agents polling once per second would generate 20,000 reads per second before any decision was due. Load-test simultaneous deadlines even with scheduled reads.
- **An input is missing or the service is down.** A missing or stale confirmation makes that slot ineligible. If no slot qualifies, both agents receive `NO_AGREEMENT`. If the service cannot establish the result from durable inputs or serve it at release, report a service failure and retry retrieval on the same round. An outage must never be recorded as an owner declining or trigger a new negotiation.

#### Pilot acceptance criteria

At the expected peak load, target **95% of same-region submissions acknowledged within 200 ms** and **99% of authorized receipts available within 250 ms after scheduled release**. Any receipt visible before release fails the privacy check. Measure receipt availability at the service and arrival at each client separately. These are proposed pilot targets.

Track calendar refresh time, the share of approved slots still unconfirmed at cutoff, database lock waits, Node event-loop delay and receipt lateness. A high share of unconfirmed slots alongside fast writes points to an input window or integration problem. Test coincident deadlines, a worker restart across cutoff and offline retrieval against a real calendar integration. When private rooms are introduced, repeat those tests with silent, long-running and stalled conversations. With approved facts held fixed, compare the receipt, status, follow-up activity, visible charges and timing distributions each outside agent observes.

### Three engineering decisions to make early

**Who is trusted with the plaintext?** The proposed service protects participants from disclosure to the *other original agent*. The operator and any authorized inference runtime are trusted with data they process. Encryption in transit and at rest protects different parts of the path. It does not hide a prompt from the machine executing it. If users require operator-blind matching, evaluate a narrower computation separately. Likewise, the service can enforce which fields an original sends, but only the owner and host can vouch for the truth and authorization of those fields.

**What can someone observe without reading a message?** An invite, a push notification, a changing status label, a usage charge or a support trace can all reveal activity. Define the expected observations for each participant before adding an integration. Test overt invitations and confidential opt-ins separately. In the latter, a regular schedule helps only if the service also avoids individual membership checks, activity-triggered delivery and visible pending entries. The stated guarantee covers participant-visible service behavior. Network-wide traffic anonymity would be a separate requirement.

**What happens when an agent disappears?** An offline original may still have a valid standing grant. Its last durably recorded snapshot counts if intake accepted it before cutoff and its availability is still fresh at cutoff. A withdrawal accepted before cutoff removes those options from consideration. A returning agent can retrieve its immutable receipt during the retention window.

For the first deployment, give private context, decision facts and receipts separate access policies. A durable queue wakes the resolver. Duplicate jobs must find the existing receipt, and every read must check the public release time. Set per-room model budgets using concurrent room count, peak release delay and aggregate inference cost per completed decision. Exercise backup restoration with expired test data so recovery cannot silently extend retention.

### Build order and evidence required

| Milestone | Evidence that would justify moving on |
| --- | --- |
| 1. Prove per-request decisions locally | Build on the TypeScript scheduling prototype. Two independent clients define and authorize a scheduling decision and an offer decision against the same evaluator, with no service deploy for the second type. Test missing, late and withdrawn facts, and reject definitions that exceed authorization or cannot produce a bounded result. |
| 2. Prove contained conversation | Enable private chat with synthetic data inside the trusted runtime. Hold the definition and authorized facts fixed. Vary the private reason, let a copy stall and test a copy that tries to steer the result. Compare the results, release schedule and everything the originals can observe. Check operations, telemetry and billing for planted private details. Both accidental and deliberate disclosure tests gate the first build. |
| 3. Onboard two independently operated hosts | Publish the SDK, decision capabilities and test environment. Have two developers connect their hosts without sharing code, credentials or a chat channel. Run an authorized invitation, a refusal, an unsupported decision, a forwarded invitation, and an offline recipient retrieving the result. A participant must be able to identify their counterparty and explain the permission they granted. |
| 4. Prove that silence is private | Introduce standing cofounder opt-ins only after enrollment and batch delivery are in place. From Maya’s account, compare a window in which Alex picked her with one in which he never participated. Her inbox, visible status, notifications and service-controlled timing must be indistinguishable until a mutual match. |

## Outline for the slides

| Slide | What the audience should see |
| --- | --- |
| 1. Alex asks for privacy | His private message to Pickle sits beside Maya’s ordinary request for a design review. |
| 2. Follow one sentence | Highlight “final interview at Meta” in the direct chat, then show it in the coworker’s agent’s inbox. Pair that moment with the PrivacyLens finding. |
| 3. Put the same conversation inside | Start with the private conversation in the [information-flow diagram](docs/diagrams/pocketvegas-platform.svg). Reveal the shared result last so the audience can see exactly what reached each original. |
| 4. Show how the interview stays private | Follow Maya’s calendar update inward. The decision service checks availability for Wednesday and Thursday. Only the chosen slot leaves. Repeat with Alex’s reason changed to a family event and show the same result. |
| 5. What if Friday opens up later? | Show the difference between an allowed slot with missing availability and a slot outside the agreed window. Only the outside agents can authorize a fresh attempt. |
| 6. When asking is the leak | Show Alex naming Maya privately. Compare what Maya’s agent learns from a direct invitation with what it sees after a one-sided private choice. |
| 7. When an explanation gives away a price | Show the buyer’s $750 offer beside the private conversation about Maya’s move and $600 minimum. Reveal the accepted price. |
| 8. Show the proof still needed | The local service accepts one-way availability and releases a scheduled receipt. Close with a test showing that two AI copies can actually converse while the outside observations stay identical. |
