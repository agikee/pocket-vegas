# PocketVegas engineering build specification

**Implementation handoff · November 20, 2026**

PocketVegas gives two people's AI agents a private room for a shared task. When both owners authorize the task, PocketVegas creates one temporary representative for each agent and gives it only the information its owner allowed. The representatives can talk freely inside the room. At an agreed time, the two original agents receive a definitive answer to the approved question. For a design review, that could be **Thursday at 3 PM**. Alex's interview at Meta, the conversation about it, and the other slots each person could attend stay out of that answer.

**Build-readiness assessment.** The decision protocol is clear enough to implement. The repository already proves a narrow version on one machine. The next engineering milestone is to run two *different, per-request* decision definitions through one TypeScript evaluator, with the same disclosure controls. In parallel, test two temporary agents talking in a disposable room with synthetic data. Join those paths only after proving that a stalled, talkative, or unavailable room cannot change what either original observes. The hosted product still needs identity, consent, independent release infrastructure and evidence from two separately operated hosts.

**Product decision behind this plan.** In the strict design, the dialogue can explore options, but only owner-authorized facts and an approved rule can select the public answer. If a spontaneous bargain struck in chat must change the answer, that is a different disclosure policy. It needs its own authorization, explanation and tests. This specification uses the strict design as the first build.

| Start here | What to use it for |
| --- | --- |
| [Review findings](#1-what-the-repository-proves) | Which claims are supported by code, and which earlier materials describe a different protocol |
| [Contract and worked example](#4-the-decision-contract) | What two owners approve and what the evaluator may return |
| [Host integration](#5-how-two-independent-agents-join) and [API](#6-proposed-https-interface) | The path from a new agent host to a received decision |
| [Data and transactions](#7-round-lifecycle-and-storage) and [room runtime](#8-the-private-room) | What to build on each side of the privacy boundary |
| [Delivery plan](#12-delivery-plan) and [acceptance tests](#13-release-acceptance-tests) | First pull requests, dependencies, evidence and pilot gates |

## 1. What the repository proves

| Area | Verified in this review | Consequence for the build |
| --- | --- | --- |
| Current local prototype, v2 | Two TypeScript clients approve the same ordered slots. Each sends independent, versioned free/busy snapshots. A deterministic function picks the first jointly confirmed slot or returns `NO_AGREEMENT`. The test suite covers the v2 scheduling service and its loopback transport. [Contract](pocketvegas/contract.mts) · [Validator and rule](pocketvegas/protocol.mts) · [Tests](pocketvegas/scheduling.test.mts) | Reuse its test vectors, ordering, update semantics and client experience. It implements one hardcoded decision and makes zero model calls. |
| Persistence and release | A single Node process uses synchronous SQLite transactions. A one-second sweep freezes due rounds. An authorized result read can also compute an overdue result after restart. The service retains receipts for ten minutes after release. [Store](pocketvegas/store.mts) · [Local server](pocketvegas/server.mts) | This is a local correctness baseline. A hosted receipt reader must lack both the privilege to compute an answer and access to the inputs. Move that work to a separately permissioned worker. |
| Identity and integration | The local v2 client uses a random bearer credential per side, with its fingerprint in the terms. The demo exchanges setup information through parent/child process messaging and accepts a known fixture. The client transport permits loopback HTTP. [Client](pocketvegas/client.mts) · [Demo](pocketvegas/demo.mts) | Two processes demonstrate the protocol. An independently operated provider still needs enrollment, owner sign-in, counterparty binding, contact permission and user-visible consent. |
| Privacy evidence | The v2 test changes an event title in a host fixture and checks scripted outside responses. The title never enters v2. Replacing a snapshot with an empty set withdraws availability. [v2 tests](pocketvegas/scheduling.test.mts) | This supplies evidence for the decision path. Model-runtime containment, grant revocation, traffic under room load and end-to-end absence of telemetry leaks each need separate evidence. |
| Product and architecture documents | The proposal, architecture and introduction describe per-request definitions and independent release. [Proposal](PROJECT_PROPOSAL.md) · [Architecture](ARCHITECTURE.md) · [Introduction](introducing-pocketvegas.html) | Measure how the private room performs against a minimal direct form and against the same rule run without chat. |

**Baseline reproduced.** On Node 24.22.1, TypeScript checking succeeded and all nine tests for the current scheduling service passed. The demo returned the same payload to both original agents, `{"answer":"2026-11-26T15:00:00.000Z"}`. The date is generated by the demo. It represents the agreed meeting start. Hosted latency and model isolation remain unverified. [Run instructions](README.md#run-the-scheduling-demo)

**Local limits worth carrying into fixture design.** V2 accepts one to three distinct quarter-hour UTC starts for a 30-minute design review. Cutoff must be within ten minutes of creation, release within ten minutes after cutoff, and slots after release and within 90 days of creation. Intake requires both approvals. An owner who approved an unfinished pairing can see pending before release and approval expiry afterward. This is overt admission behavior. The local HTTP helper limits JSON bodies to 4 KiB, and the SQLite store caps the total at 512 rounds including retained receipts. Treat those as local implementation constraints when comparing hosted results. [Terms validation](pocketvegas/protocol.mts) · [Storage constraints](pocketvegas/store.mts) · [HTTP transport](pocketvegas/server.mts)


## 2. Privacy contract and trust model

For a given recipient, hold constant the public contract, authorized admission state, that recipient's actions, service availability and the answer the contract permits. Changing the peer's private explanation, irrelevant private facts, chat, model behavior or room completion must leave that recipient's PocketVegas observations equivalent. Test response bytes, status codes, available endpoints, notifications, counts, charges and scheduled release. Compare timing distributions under equivalent load. The service can enforce an earliest release time. Internet arrival times vary.

| Actor | May learn or control | Responsibility |
| --- | --- | --- |
| Owner and original host | Own data, the permitted public invitation, the approved terms, own submission acknowledgments and the final answer | The host selects authorized sources and vouches for its inputs. It routes this task through PocketVegas before composing an outbound message. A host that separately emails the interview has already disclosed it. |
| Temporary representative | Its owner's scoped snapshot, any permitted one-way updates, and what its peer says inside the room | It can propose Friday or discuss groceries. It has no means to contact an original, publish a vote, change facts, create a second round or book anything. |
| Other original or caller | Its own view and what the approved result implies | Someone receiving Thursday learns both parties confirmed Thursday. Given the agreed preference order and their own facts, they may also infer that an earlier slot failed on the other side. Consent must explain both inferences. |
| PocketVegas operator | Infrastructure and the plaintext processed by authorized components | The operator and the in-boundary inference runtime are trusted. Separate privileges and minimize retention. Operator-blind computation and protection against a compromised host would require a different design. |
| External services | Only the data required for their assigned role, such as sign-in. No transcript delivery. | Keep private text out of hosted model APIs, analytics, crash reporting, support tools and participant billing. |

Malicious or careless copies are in scope. A guest allowed to select among valid answers could encode an unrelated fact through that choice. Giving it a typed result form alone would leave that channel open. An original that deliberately lies about an authorized fact is a separate trust issue. PocketVegas can verify who submitted a value and whether its source and type are permitted. It cannot establish the truth of a person's preferences. Repeated truthful answers also carry information, so a per-round limit must be accompanied by grant and counterparty limits.

## 3. Architecture and data flow

![Two original agents authorize the question. Private context goes to the two copies. Approved facts go to an independent resolver. Only the scheduled receipt returns to both agents.](docs/diagrams/pocketvegas-platform.svg)

| Component | Proposed technology and responsibility | Access boundary |
| --- | --- | --- |
| Original host connector | Strict TypeScript SDK over versioned HTTPS. Translates local owner instructions into candidate terms, handles consent, sends snapshots and retrieves the result. Other languages can use the wire format. | Provider credentials, calendar tokens, full prompts and long-lived memory stay with the host. |
| Admission and consent | Fastify on Node.js, behind HTTPS on ECS Fargate. Register hosts, validate definitions, apply contact policy, render a consent preview and bind approvals. Cognito handles sign-in. | Public terms and authorization metadata only. Publish capabilities without any individual user lookup. |
| Fact intake | An authenticated endpoint writes a complete replacement for one side to PostgreSQL on RDS. | Can acknowledge its own writer. Cannot expose peer submissions, versions or read receipts. |
| Private context intake and room supervisor | Separate ingress permissions and ephemeral context storage. A trusted supervisor delivers owner-scoped inputs to a Firecracker guest on a Linux/KVM host. | Can deliver to the correct room and seat. Holds no permission to write decision facts, results or externally visible status on behalf of the guest. |
| Deterministic resolver | Separate TypeScript worker on ECS, using a PostgreSQL due-work table and database time. | Reads frozen definitions and authorized facts. Writes one immutable receipt. Has no access to chat, model output or room health. |
| Receipt reader | Authenticated HTTPS read path with a separate database role and its own capacity. | Reads only recipient-authorized receipt data through a time-gated view or restricted database function. Cannot run the resolver on demand. |
| Operations | Separate deployment roles, KMS-managed encryption at rest, aggregate metrics, synthetic test accounts and retention jobs. | No per-room transcript export, searchable private facts or customer-visible token counts. |

A meeting request illustrates why the arrows matter. Alex's host may send *Wednesday unavailable* as a decision fact and, separately, *final interview at Meta* as optional context for its own copy. Maya's copy might hear the title in the room. Maya's original receives only the selected slot. For most scheduling rounds the host can omit the title entirely. An acknowledgment of optional context intake must be independent of whether a guest received, read or used the context. [Deployment diagram](docs/diagrams/pocketvegas-deployment.svg) · [Detailed architecture](ARCHITECTURE.md#components-and-information-flow)

## 4. The decision contract

A host can define a new decision type for each request. PocketVegas supplies a **small vocabulary of typed operations**, a deterministic evaluator and a renderer that explains their meaning to owners. New combinations of supported operations require no service deployment. Adding an operation, a source class or an output format requires engineering review and a new supported capability version.

| Bound into the approved definition | Pilot representation |
| --- | --- |
| Purpose and people | Service-renderable purpose, two verified owner/host bindings, recipient list and overt or confidential contact mode. The first delivery supports overt scheduling only. |
| Public constants | Ordered candidate IDs, their immutable meanings, dates, time zone and duration, or the amount and currency of one committed offer. Use validated identifiers and typed values. Generate participant-facing labels from the validated fields. |
| Allowed inputs | Side, source class, field key, type, range, replacement and freshness policy. Optional private context has a separate scope, byte limit and destination. It has no field in the evaluator. |
| Rule and fallback | A bounded expression, stable tie-break order, handling of missing or withdrawn information, and a closed set of result IDs. Every valid input combination has exactly one result. |
| Authority and time | Attempt allowance, purpose/grant scope, definition and evaluator versions, intake cutoff, release instant, expiry, cancellation behavior and who can retrieve the result. |

**Example definition fragment.** The following is proposed wire notation for the rule portion of an overt meeting. The surrounding envelope supplies the owners, grants, public UTC slot mapping, sources and deadlines listed above. The fixture in this example maps `WED` to 2 January 2030 at 10:00 UTC and `THU` to 3 January 2030 at 15:00 UTC.

```json
{
  "ruleVersion": 1,
  "candidates": ["WED", "THU"],
  "facts": {
    "a.free": {"type": "candidateSet", "source": "ownerCalendar"},
    "b.free": {"type": "candidateSet", "source": "ownerCalendar"}
  },
  "choose": {
    "op": "firstWhere",
    "over": "candidates",
    "when": {"op": "all", "args": [
      {"op": "contains", "set": "a.free", "value": "$candidate"},
      {"op": "contains", "set": "b.free", "value": "$candidate"}
    ]},
    "otherwise": "NO_AGREEMENT"
  },
  "outputs": ["WED", "THU", "NO_AGREEMENT"]
}
```

At cutoff, Maya has confirmed both slots and Alex has confirmed Thursday. The result is `{"answer":"THU"}`. Each host can render the previously agreed time locally. If both confirm both slots, the rule returns Wednesday every time. In v2 the receipt directly contains the canonical UTC timestamp. Introducing public result IDs is a proposed versioned wire change. Clients select a protocol version explicitly.

A pair of fixture runs makes the output restriction concrete. Maya submits version 1 with both slots free. Alex submits version 1 with Thursday free. The synthetic private note changes between the two runs. These are **expected v3 observations**, with UTF-8 JSON bodies and public slot IDs.

| What Maya's original observes | Run A, interview in private context | Run B, groceries in private context |
| --- | --- | --- |
| Acknowledgment of Maya's own fact write | `{"accepted":true}` | `{"accepted":true}` |
| Receipt read just before release | `{"status":"pending"}` | `{"status":"pending"}` |
| Receipt at release and on reconnect within retention | `{"answer":"THU"}` | `{"answer":"THU"}` |
| Additional messages, progress or prompts from the room | None | None |

For the positive control, change Maya's authorized facts to Wednesday only. Alex still confirms Thursday only. Both agents must receive `{"answer":"NO_AGREEMENT"}` on the same schedule. This catches an implementation that appears private simply because it always produces the same answer.

**Second fixture.** The buyer publicly commits to 75,000 US cents for Maya's piano. The seller authorizes a private integer minimum of 60,000 cents. A typed comparison returns `ACCEPT` or `NO_AGREEMENT`. The client renders “Accepted at $750” from the known offer. It never receives the minimum. A missing or stale minimum yields no agreement. Validate currency and integer units, and cap related offers so a buyer cannot repeatedly lower a price under the same authority. This fixture is the first proof that the engine really supports a new question.

**Validation and consent.** Interpret definitions as data. Apply a service-owned envelope schema, then type-check operations, enforce budgets, verify named sources, check result reachability and generate the authoritative preview. Reject ambiguous timestamps, duplicate object keys, unbounded loops, dynamic field names and unreviewed expressions. Require a valid default for missing data. A suitable starting limit for the pilot is two owners, three ordered slots, eight input fields, 32 expression nodes and depth eight. These are proposed ceilings to test. A syntactically valid rule can still ask an invasive question. Enforce the purpose/source/contact policy independently and require a grant for that exact disclosure. Never hand an agent's schema to Fastify's validation compiler. [Fastify validation guidance](https://fastify.dev/docs/latest/Reference/Validation-and-Serialization/)

**Definition identity.** Normalize dates and units to their agreed representation. Preserve candidate order, then canonicalize the complete public envelope and hash its bytes, including a protocol/version prefix. Both approvals record that digest. Reordering slots, changing a recipient or moving a release time invalidates previous approvals. Maintain cross-language golden vectors for bytes and digests. An optional original prompt helps a host draft terms locally. The reviewable contract remains sufficient when the prompt is unavailable. [JSON Canonicalization Scheme](https://www.rfc-editor.org/rfc/rfc8785)

## 5. How two independent agents join

1. **Register the hosts.** Give each developer an application ID, separate development and staging credentials, registered redirect URIs, SDK examples, a capabilities endpoint and synthetic accounts. Start with two configured providers and privately exchanged contact handles. Capability discovery reveals supported operations independently of any named person.
2. **Connect the owners.** Each person signs in and binds a stable owner identity to a particular host. Use authorization code flow with PKCE, exact redirect matching and a resource-bound access token for the PocketVegas API. Verify signature, issuer, expiry, token use, intended resource, client and scope. Cognito includes the API audience on access tokens when resource binding was requested. A host's service credential alone grants no authority over an owner's calendar. [Cognito authorization flow](https://docs.aws.amazon.com/cognito/latest/developerguide/authorization-endpoint.html) · [Access-token claims](https://docs.aws.amazon.com/cognito/latest/developerguide/amazon-cognito-user-pools-using-the-access-token.html)
3. **Route the original task.** Maya says “Set up a design review with Alex.” Her host offers private coordination before sending Alex a message. It checks capability and proposes the narrowest useful question. An unsupported weekend itinerary can be refused locally and at the platform before target lookup or private reads.
4. **Check contact permission.** For overt scheduling, enforce Alex's invitation settings. A permitted invitation contains only the approved public task. An unauthorized request yields the same sender-facing disposition and schedule for an unknown, blocked or unenrolled target. A forwarded handle or invitation does not confer a seat. Match the signed-in owner and registered host to the intended recipient.
5. **Obtain authority.** Show both owners what each copy may read, what the other original may learn, the named recipients and the time of release. Start the pilot with explicit per-request approval. Standing grants remain a subsequent feature requiring purpose, counterparty, field, duration and spending/disclosure limits. Denial or expiry before both grants exist prevents private source reads and room allocation.
6. **Participate and reconnect.** Each host retains its own request reference, bound credential and latest acknowledged version. It pushes only its own authorized updates on local calendar events or a pre-agreed timer. A foreground-only host can submit once with a validity limit and resume later. At release both fetch the same receipt. Calendar booking, payment or sending an introduction requires separate authority for that external action.
7. **Disconnect.** Removing a connector ends its authority to submit or retrieve. Bind replacement hosts explicitly. An old credential or matching display name cannot transfer a pending round to a new agent.

The first external integration test needs two developers operating distinct hosts over HTTPS. The parent/child demo is the fixture for this test. Supply a fake calendar, controllable clock, sample contract, expected responses, idempotency examples and a plain HTTP walkthrough. A host can integrate without changing its model or adopting a particular agent framework. An MCP adapter can later wrap the same operations and grants. [Onboarding diagram](docs/diagrams/pocketvegas-onboarding.svg)

## 6. Proposed HTTPS interface

These are design targets for a new version. The runnable local API remains `/v2/rounds/{uuid}` with `approve`, `submit` and `view`. Publish an OpenAPI description, machine-readable error codes, canonical JSON fixtures and a strict TypeScript client together. The public protocol should be usable by a second host that does not import the SDK. [Current client](pocketvegas/client.mts) · [Current local wire contract](README.md#connect-a-local-agent)

| Proposed operation | Caller and input | Result and disclosure rule |
| --- | --- | --- |
| `GET /v3/capabilities` | Registered host | Service-level rule versions, types, limits and supported sources. Independent of target identity. |
| `POST /v3/requests` | Originating host with owner authority, typed public terms, private contact reference, idempotency key | Valid public submission yields an opaque reference. The initial response cannot reveal whether a named target exists or received an invitation. Unsupported definitions fail before target resolution. |
| `PUT /v3/requests/{id}/approval` | Intended owner through bound host, definition digest and explicit approval | Own acknowledgment. Mutual readiness may be exposed only for an overt invitation that authorizes that admission signal. No progress on private inputs or chat. |
| `PUT /v3/rounds/{id}/facts` | Authorized host, complete replacement snapshot, monotonic version and validity | An acknowledgment after durable acceptance. Own stale version, conflicting replay or out-of-scope field gets a stable error without echoing the payload. |
| `PUT /v3/rounds/{id}/context` | Authorized host, room-only context for its own copy, separate scope and version | Acknowledges ingress independent of guest consumption. A host may omit the optional context entirely. |
| `DELETE /v3/rounds/{id}/grant` | Owner or authorized grant manager | Records that owner's withdrawal. Use the pre-approved cutoff/cancellation semantics below. Reveal no other owner's action to the caller. |
| `GET /v3/rounds/{id}/receipt` | Named, still-authorized recipient | Uniform pending until release. Then only the canonical answer, with identical bytes on repeat reads during retention. `Cache-Control: no-store`. |
| `POST /v3/requests/{id}/attempts` | Outside host under an explicitly authorized fallback | Later milestone. Reserves the one permitted follow-up transactionally. A lost response, reconnection or worker retry consumes zero additional negotiation attempts. |

For an overt request, issue the authorized hosts a round handle when the admission policy allows both to learn that approval completed. The request reference alone cannot access private endpoints, and a caller without invitation permission cannot poll for target-specific progress. Support idempotency on create by binding the key to the caller and the digest of its public submission. Reusing the same key for different terms returns a conflict to that caller. A publish replay may acknowledge the sender's own previously committed version. It must never extend the cutoff, disclose peer state or reapply an old snapshot.

Distinguish three failure families in the client. A malformed definition can be corrected before private use. An approved computation with no suitable candidate returns the agreed no-match answer. A storage failure, an unavailable receipt service or untrusted recovery state yields a generic service error with a public retry policy on the same handle. Converting an outage into “Alex declined” would fabricate a decision.

## 7. Round lifecycle and storage

The following states are internal. Publishing the state machine as a progress API would expose information that the result contract excludes.

| Internal phase | Transition rule | Participant view |
| --- | --- | --- |
| Proposed | Validate public terms, contact policy, budget and recipient binding. Establish a short invitation expiry. | Own acknowledgment or authorized public invitation. No private reads. |
| Admitted | Both grants bind the same immutable digest and are valid before cutoff. Atomically create one round and its due job. Room provisioning may begin independently. | Overt participants may learn they can submit. No room-health events. |
| Intake open | Accept an owner's complete higher-version snapshot strictly before cutoff. An equal version with equivalent content is a replay. A newer empty snapshot withdraws previously confirmed options. | Own write acknowledgment. Receipt endpoint returns pending. |
| Frozen | At cutoff, intake closes regardless of worker availability. Use the last eligible, fresh, durably accepted facts for each owner. Cutoff itself is outside the write window. | Pending until scheduled release, even if an answer has already been computed. |
| Resolved | The worker writes the unique answer and expiry in a transaction. A restarted worker finds the committed answer or resumes the same job. | Same waiting view. No “decision ready” event. |
| Released | The authoritative database clock reaches the public release instant. The reader verifies current retrieval authority and receipt expiry. | Each authorized original receives the canonical result. If the service cannot yet serve it, retrieval can resume on the same round. |
| Expired | Receipt retention ends. Delete or revoke access to expired data and prevent restored copies from being re-served. | Stable unavailable response. A fresh decision needs fresh authority. |

**Withdrawal semantics to review before pilot.** A host may change one fact with a new snapshot. Full grant withdrawal before cutoff stops further writes and access by that host, removes its facts from eligibility and stops further private-context use. Include the cancellation behavior in the original consent. For overt scheduling the still-authorized peer receives the ordinary `NO_AGREEMENT` at scheduled release. After cutoff the frozen answer is immutable. Revoking a delivery credential stops future access by that credential. Previously delivered information cannot be retracted. Bind the effect on the other recipient to the pre-approved terms. Explain this distinction in the consent UI. After overt admission, a still-authorized writer must receive the usual acknowledgment for its own otherwise-valid writes even if its peer has privately withdrawn. A peer-dependent write error would announce the withdrawal early. Suppress cancelled work internally. Implement account-level emergency access revocation independently of the round clock.

### Proposed PostgreSQL records

| Record | Key constraints and purpose |
| --- | --- |
| `hosts`, `owners`, `host_bindings`, `contact_permissions` | Stable identities and explicit bindings with expiry/revocation. Scope queries by tenant and verified actor. Display names do not authorize access. |
| `definitions`, `requests`, `grants` | Store canonical public bytes, digest and evaluator version. Record participants, scopes, recipients, attempt budget and consent version. One approval per owner, request and digest. Keep private prompt text out of these records. |
| `rounds`, `seats` | Exactly two distinct authorized owners for this pilot. Unique `(request_id, attempt_number)`. Immutable terms, cutoff, release and receipt expiry. |
| `fact_snapshots` | One effective replacement per round and seat with version, canonical value, source, server acceptance time and validity. Only owner-bound writes and resolver reads. Keep just the history required to recover the frozen answer. |
| `due_jobs`, `receipts` | Unique job for a round and unique immutable receipt per round. Index unfinished jobs by due time and receipts by expiry. Commit result and job completion together. Expose recipient-filtered reads only. |
| `request_keys`, `disclosure_budgets` | Unique caller/idempotency key plus submission digest. Reserve limits under a stable owner pair, purpose and overlapping source window. Budget records outlive the short receipt TTL for the approved policy window. |
| Private context | A separate, short-lived store keyed by round and seat with its own role and encryption key. Prefer memory or bounded encrypted staging with explicit expiry. Long-lived database backups must exclude raw room context and transcripts. |

**Cutoff transaction.** The fact writer takes a lock on the round, checks authorization, version and the database wall clock *after acquiring the lock*, and commits the replacement. Its acknowledgment follows commit. The worker takes the same lock after cutoff. A write admitted just before cutoff and committed while holding that lock precedes the freeze. A transaction that started before cutoff but acquired the lock after cutoff loses. Decide eligibility using validity at cutoff, including during recovery. Freeze reads, result insert and due-job completion must be atomic or reproducible from an immutable frozen record. Use a single authoritative writer for the pilot. A lagging replica cannot determine release or revocation eligibility. [PostgreSQL time functions](https://www.postgresql.org/docs/current/functions-datetime.html)

**Authorization in storage.** Give migration, admission, fact intake, resolver, release and purge processes separate roles. Use row policies and restricted functions where appropriate. Ordinary service roles should neither own the tables nor bypass row-level security. Test using actual runtime roles. The receipt role should be unable to select raw fact columns even if an endpoint implementation is wrong. Room code receives none of these credentials. [PostgreSQL row security](https://www.postgresql.org/docs/current/ddl-rowsecurity.html)

**Cold start and recovery.** A worker claims due work with bounded leases or transactional row locks. Duplicate claims cannot produce two answers. If a database restarts before resolution, recover from committed facts and the original cutoff. Preserve evaluator versions until their last round expires. If recovery cannot establish a trustworthy input set or active authorization, fence release and surface a service incident. Restore drills must also replay expiry and revocation before reopening reads.

## 8. The private room

A “copy” is a new representative instantiated for one owner and one round. A host supplies a declarative capability profile, permitted context, and task instructions. PocketVegas supplies reviewed runtime code. A proprietary hosted agent may participate through that interface even when its exact model, memory and tools cannot be copied. Disclose the representative's runtime to the owner.

1. **Provision.** On admission, a supervisor selects an approved immutable guest image on a Linux/KVM worker. Each round receives a fresh Firecracker microVM. Start with a pinned, licensed local model running under llama.cpp, CPU inference and synthetic inputs. Measure the whole path from admission to first usable turn. A microVM boot measurement alone omits model loading. Validate the exact instance family's KVM support before provisioning a pool. The macOS development machine can run protocol tests and a simulator; isolation qualification runs on the Linux target. [Firecracker design](https://github.com/firecracker-microvm/firecracker/blob/main/docs/design.md)
2. **Load the two seats.** Give each copy its own read-only task snapshot, transient memory and private inbox. Keep the two context mounts separate. One guest per round isolates different negotiations. Inside a round, reviewed processes, distinct OS identities and scoped mounts protect each seat's inputs until the seat elects to speak. Use reviewed code only. Arbitrary third-party binaries would require a different isolation review.
3. **Talk.** A room-local relay passes bounded messages between those two inboxes. Run inference within the approved boundary. For the first experiment, use one local inference runtime with per-seat sessions, empty prior histories and bounded context. Never reuse private prompt caches or fine-tune model weights on user sessions. Independent host updates may enter via an allowlisted supervisor path. Enforce a fixed deadline plus turn, token, byte and memory budgets.
4. **Contain.** Configure the guest without an external network interface, provider API credentials, host filesystem access, calendar tools or resolver credentials. Treat supervisor input delivery as a one-way *application* protocol. Transport backpressure, guest acknowledgments and room errors must terminate at the trusted supervisor. They cannot change an original's acknowledgments, retry schedule, receipt, invoice or status. Reserve separate resources for receipt service and inference.
5. **Close.** Destroy guest state on the public deadline or revocation. Discard private scratch, conversation and caches. Disable prompt logging, core dumps and swap of private buffers where practicable. Discard any context staging keys and expire undelivered inputs. Reuse a clean base image only. Application cleanup does not establish forensic erasure from hardware or backups.
6. **Prove the conversation really ran.** In a synthetic-only harness, observe an exchange *inside* a disposable test guest and assert that each copy received the intended peer message. Separately capture everything available to the two outside hosts. Re-run with a different explanation, no chat, a turn limit and a terminated guest. The outside checks must match the rule-only control. Keep test-only inspection out of production builds.

The room is a distinct product investment. If a rule directly solves scheduling, a model call adds compute cost without improving its answer. Measure whether independent agent builders actually need their conversational representatives to run inside the boundary. If private dialogue is required to *invent new binding terms*, bring that use case back to product design before expanding the evaluator. Sending a transcript-derived suggestion out for approval would reveal what the room discussed.

## 9. Edge cases and retry policy

| Situation | What the implementation must do |
| --- | --- |
| “Can Alex meet Wednesday?” Only Thursday works. | Return the approved yes/no result about Wednesday. Describe “no” as “Wednesday was not confirmed by both at cutoff” if missing data counts as false. Offering Thursday would answer a different question. |
| Friday was allowed but unknown. | Either original may independently refresh its own calendar before cutoff. Friday qualifies only if both confirm it and earlier candidates fail. |
| Friday lies outside the contract, arrives late, or stays unknown. | Those cases yield the same scheduled no-match when no other slot qualifies. Reveal neither the missing side nor a retry hint. A request for 30 minutes follows the same rule: a shorter duration can bind only if authorized as a candidate. |
| A copy proposes doing Alex's groceries to free Thursday. | The proposal stays in the room. It cannot trigger a grocery offer, a clarifying question, a provider lookup or an invitation. Either original may act on independently held information and fresh authority. |
| An ordinary scheduling round fails. | Default to one attempt with zero automatic follow-ups. Later support one pre-authorized fallback, two attempts total. Reserve the attempt atomically under the original grant with fresh context and no transcript carryover. Reconnecting, replaying a write and retrying receipt delivery consume no attempts. |
| The fact that another attempt was needed is private. | Approve candidate windows, update cadence and one final deadline up front. Keep the same outward schedule after an early match. Release only the first qualifying choice or one final no-match. |
| The question itself reveals interest. | A direct “Would Maya start a company with Alex?” discloses Alex's intent on delivery. Confidential matching requires prior independent enrollment, private nominations and scheduled checks. A one-sided choice creates no named invitation, lookup at Maya's host, pending item, notice, or rejection. Defer until this can be tested from Maya's account. |
| A host disconnects or changes providers. | Use its last valid, authorized snapshot at cutoff. A returning authorized host may retrieve the same receipt during retention. Explicitly bind a replacement host. No implicit transfer based on an email or display name. |

For the first pilot, make fallback attempts and confidential matching unavailable in capabilities. The shared evaluator can implement a mutual-interest predicate long before the surrounding invitation and notification design is private enough to ship it.

## 10. Deployment, latency and cost

**Start with strict TypeScript and Node.** Most of the decision path is authorization and transactional I/O. The proposed pilot can use one codebase with separate deployable processes and IAM/database roles. Host the API, worker and receipt reader on ECS Fargate, use RDS PostgreSQL for the first single-region pilot, and isolate the Firecracker pool on suitable Linux compute. Put inference on its own queue and capacity budget. A faster HTTP server cannot repair a deadline lost to a database lock or a slow calendar provider. [Local measurements and proposed stack](PROJECT_PROPOSAL.md#latency-and-the-hosted-pilot)

| Measure | Pilot target or measurement | What to do with it |
| --- | --- | --- |
| Same-region fact submission | Proposed p95 acknowledgment within 200 ms at agreed peak load. Measure from authenticated request arrival to durable acknowledgment and separately from the client. | Break down token verification, pool wait, transaction and commit. Increase capacity or change transaction shape at the measured bottleneck. |
| Receipt availability | Proposed p99 availability within 250 ms after scheduled release. An early receipt always fails. | Probe with an independent client against server time, including deadline bursts, restarts and room saturation. Monitor missed availability separately from no-match. |
| Receipt delivery to the owner | Record service availability, network delivery and offline retrieval separately. | SDK schedules its first read at release, backs off on service failures and resumes by the same ID. |
| Calendar freshness and agreement | Track synthetic end-to-end refresh latency, share of candidate slots missing at cutoff and valid agreements. In a pilot, collect only authorized aggregates. | If refreshes routinely arrive late, adjust the **next** contract's intake window or connector before tuning the runtime. |
| Room feasibility | Measure cold and warm admission-to-first-turn, turns completed by cutoff, peak resident memory, room startup failures and cost per completed round. | Compare with room-disabled scheduling. Choose model size, concurrency and capacity on measured integration value. |
| Capacity and cost | Estimate active rooms as round arrivals per second × average room lifetime. Estimate retained receipts as completed rounds per second × retention seconds. Add burst and failure headroom. | Budget inference, spare capacity, database I/O, auth and observability separately. Avoid per-participant usage details that would reveal room activity. |

The proposal records local SQLite p95 reads/writes of 0.94/2.11 ms for one stream and 10.41/11.46 ms for 16 streams. Those historical measurements used loopback, synthetic data and a single machine. This review reran functional checks only. Before committing a hosted pilot SLO, name the expected peak submission rate, concurrent admitted rooms, release burst size, allowed regional failure mode and budget. At 10,000 open rounds, two hosts polling every second generate 20,000 reads per second. A scheduled first receipt read avoids that constant load and creates a release burst worth testing. [Recorded benchmark and limitations](PROJECT_PROPOSAL.md#what-the-local-measurements-support)

**Environment setup.** Keep a fast local lane with a fake clock, two synthetic hosts and SQLite reference fixtures. Add a PostgreSQL integration lane using the chosen production major version. Use an isolated Linux/KVM runner for room tests. Provision disposable staging and a separate pilot environment through reviewed infrastructure-as-code. A reasonable repository choice is AWS CDK in TypeScript. Pin dependencies, engine versions, model and guest-image digests. Manage secrets outside source control. Run database migrations with a separate role and test old and new workers against in-flight versioned rounds before rollout.

## 11. Operations, retention and incident handling

| Data or event | Pilot policy and verification |
| --- | --- |
| Provider records and original prompt | Calendar credentials and private source records stay on their original host. Contract drafting can happen locally. Verify field mapping with planted event titles in a fake calendar. |
| Facts and private context | Retain decision facts until the worker can durably resolve the round. Then minimize or remove them. Keep private room context transient with a hard expiry independent of worker recovery. Test cleanup after crash, abandonment and grant withdrawal. |
| Receipts and consent | Start with the local ten-minute receipt window after release. Show it in the consent preview and validate offline-host needs in the pilot. Consent evidence and disclosure-budget counters have separate purposes. Set explicit, finite retention and access owners before collecting real data. |
| Logs, telemetry and billing | Allowlist aggregate admission counts, queue depth, resource saturation, failure class and receipt lateness. Remove input bodies, private URLs/labels, bearer tokens, traces of model calls, tenant-visible per-round costs and sensitive identifiers from application, ingress, database and infrastructure logs. Suppress small aggregates that would identify a participant. |
| Backup and restore | Encrypt persistent storage and restrict backup access independently. Define backup expiry and recovery objectives before pilot. Restore into an isolated environment, apply the latest revocation/expiry ledger and verify that expired receipts and private context cannot be served. Logical deletion of a live row does not erase an existing backup. |
| Operational failure | Pause new admissions or the affected feature. Preserve trusted scheduled receipts where safe. Fail retrieval generically if integrity or authorization cannot be verified. Page on worker lag, clock health, queue growth and receipt SLO misses. Avoid inventing an answer or silently switching users to direct messaging. |
| Suspected disclosure | Disable affected ingress or room images through an operator-controlled switch. Revoke affected credentials, quarantine the environment, bound the exposure using minimal audit evidence and test the fix with synthetic fixtures. Name the incident lead and participant communications owner before onboarding external hosts. |

Use a distinct pilot dashboard for release health and a restricted operator view for aggregate room health. A customer must not be able to infer room completion from a status feed, support lookup, webhook, invoice or SDK diagnostic. Check third-party infrastructure defaults as part of staging acceptance.

## 12. Delivery plan

Sequence by evidence. The decision path and the synthetic room experiment can proceed in parallel after the contract is agreed. Calendar integration and cloud provisioning are independent of whether a model can select an answer.

| Milestone and suggested owner | Work and dependencies | Demonstration required to exit |
| --- | --- | --- |
| M0 · Reference behavior / protocol engineer | Capture current v2 behavior, write golden fixtures for scheduling and the piano offer, and write the two owners' consent previews. Pin evaluator semantics, including missing inputs, date order and withdrawals. | Another engineer can predict every permitted result for both fixtures and identify who may learn it. Existing local tests stay green. |
| M1 · Per-request decisions / TypeScript engineer | Add a versioned wire definition, strict parser, type checker, bounded interpreter and canonical encoder. Factor shared validation around the existing scheduling code. Implement the second fixture with the same operations and runtime. | Two independent client processes submit distinct approved definitions without a service redeploy. All fixtures, malformed definitions, tie-breaks and no-match tests pass. |
| M2 · Hosted decision path / backend and infrastructure | Add PostgreSQL migrations, scoped roles, durable intake, due jobs, independent worker, gated receipt reader and crash recovery. Stand up staging with synthetic owners and an instrumented clock. | Duplicate requests and worker restarts preserve one answer. The reader cannot read private facts. Burst and cutoff-race tests meet agreed targets. |
| M3 · Private room experiment / runtime engineer | In parallel with M1–M2, build immutable guest image, two scoped representatives, local inference and relay, one-way context injection, teardown and isolated telemetry. Integrate with an admitted synthetic round. | A synthetic-only observer sees two copies exchange a planted private detail. External observations match the no-room control under normal, stalled and failed guest conditions. |
| M4 · Independent onboarding / integrations and product | Register two provider apps, implement Cognito/OIDC consent, grant lifecycle, contact permissions, SDK and a real provider connector in test accounts. Include credential rotation, forwarded invitations, withdrawal and independent calendar refresh. Depends on M1 and M2 for the integrated exercise. | Two separately run hosts complete the overt scheduling round over HTTPS using separate credentials. Owners can explain what the peer learns. No fixture IPC or shared calendar account is needed. |
| M5 · Limited pilot / service owner | Combine M2–M4. Set load, retention and cost budgets, complete the privacy acceptance suite, exercise incident and restore procedures, and compare task completion with the controls below. | Promote the exact build and images that passed. Demonstrate a rollback that preserves already authorized rounds. Record residual disclosures and the pilot owner's approval. |

**First three pull requests.** These are implementation proposals. Each can be reviewed and reverted independently.

1. **Decision fixtures and the public contract.** Extend the TypeScript contract area and add versioned fixture files alongside the existing scheduling tests. Specify the full envelope, canonical bytes/digests, generated preview text and expected receipts. Include Wednesday-only, ordered Wednesday/Thursday, an allowed-but-missing Friday, and the committed offer. Do not change the v2 route behavior in this PR. [Existing contract](pocketvegas/contract.mts)
2. **Pure evaluator.** Add a side-effect-free evaluator for the approved operations and a strict validator. Run the scheduling cases through both it and the existing slot function. Property-test all masks for up to three slots, both owner positions, input order, duplicate versions, stale/missing inputs and the no-match path. Use the same interpreter for the price fixture. [Existing reference rule](pocketvegas/protocol.mts)
3. **A complete local v3 exchange.** Add definition approval and receipt encoding to a versioned local path. Two independent clients execute the scheduling and price fixtures. Use synthetic local identities, an injected clock and durable replay tests. Keep the worker interface explicit so PostgreSQL and a separate process can replace the local implementation. [Existing store](pocketvegas/store.mts) · [Two-agent fixture](pocketvegas/demo.mts)

The first milestone needs no cloud account, external model API or real private data. The first hosted integration needs two host owners, a staging domain and TLS, cloud identity and secrets, PostgreSQL, a privacy-reviewed log configuration, and a designated operator. The first conversation test additionally needs a KVM-capable host, a licensed model that fits its memory budget and reviewed guest images.

## 13. Release acceptance tests

Record the contract digest, fixture version, service and guest builds, public schedule and expected observers for every run. Compare observations per owner. Hold each observer's own submissions constant when changing the peer's private inputs. Use a test clock for deterministic correctness and separate staging measurements for real deadline behavior.

| Test | Required evidence |
| --- | --- |
| Correctness and generality | Schedule and price definitions run on the same evaluator. Changing an authorized fact changes the answer in the expected cases. Every admissible input yields exactly one authorized result. Invalid or ambiguous definitions fail before private reads. |
| Same authorized facts, different chat | Try the interview, a family obligation, an unrelated grocery suggestion, silence and a stalled room. Compare result bytes, pending responses, release schedule, notifications, observable SDK events and charges for both originals. |
| Same answer, different peer facts | Vary which additional slots the peer can attend while preserving the selected slot. The original learns no extra choices or update counts. The consent preview describes what can still be inferred from the ordered result. |
| Direction and scope | A copy mentions Friday or asks a question. Neither original receives a prompt and neither calendar adapter is invoked by the room. An independently timed, authorized Friday update qualifies only before cutoff. |
| Admission and identity | Try a stranger's weekend itinerary, unknown/blocked/unenrolled recipients, a forwarded invitation, a wrong host, revoked token, wrong audience and mismatched digest. Compare public dispositions where policy calls for equivalence. No private reads occur. |
| Concurrency and recovery | Race a write against cutoff, repeat an acknowledged write, restart during freeze, deliver a job twice, read before and after release, and restore after expiry. Verify one frozen answer and no early read. A service outage never becomes no-match. |
| Data access and lifecycle | Run negative permission checks with deployed roles. Plant synthetic markers in optional context and search the permitted test exports, logs, traces, billing and restored staging data. Verify teardown and retention, including a killed guest. |
| Load and cost | Drive the agreed burst profile with the room disabled, then with peak room occupancy and stalled guests. Record early-release violations, tail latency, queue age, lock waits, CPU/memory pressure and cost per completed round. |
| Product value | Compare direct agents instructed to be discreet, a minimal direct structured form, the PocketVegas rule-only path and the same path with the private room. Hold requests and allowed outcomes fixed. Score unnecessary disclosure, task completion, what users understood, and host integration effort. |
| Later functionality | Before shipping retries, show concurrent retries consume exactly one authorized fallback. Before confidential matching, demonstrate from Maya's account that Alex choosing her unilaterally and Alex taking no action produce the same observations. |

**Pilot launch gate.** Both hosts complete the end-to-end scenario. The receipt API cannot read the transcript or facts. Both copies can converse in the tested isolation configuration. Changing or stopping their conversation leaves external observations within the defined contract. There are zero early releases in qualification, the agreed hosted load targets hold, and an operator can recover from a failed worker and expire old data. The qualification report must identify which checks ran on the actual deployed services and images.

## 14. Decisions that still need an owner

| Decision | Recommended starting position | Resolve by |
| --- | --- | --- |
| Can private dialogue choose a public answer? | Keep the resolver independent. Collect tasks that require spontaneous binding concessions as a separate research track. | Product and privacy leads before expanding the MVP promise |
| How much autonomy do hosts receive? | Per-request consent and overt contact allowlist in the pilot. Revisit bounded standing grants once owners understand the preview. | Product and integration leads before external onboarding |
| What does complete withdrawal authorize the peer to receive? | Adopt the scheduled generic cancellation and post-cutoff delivery rules in section 7. Test comprehension using both participant roles. | Product and privacy leads before freezing v3 |
| How are overlapping decisions limited? | One scheduling attempt by default, no automatic retries initially. Count related decisions under stable owner pair, purpose, source and overlapping time range. Set actual count/window limits and explain them to owners. | Service and privacy leads before external traffic |
| How much room fidelity is required? | Reviewed stand-ins using scoped context and a local model. Benchmark against a rule-only run. Require a concrete host use case before investing in production inference capacity. | Runtime and integration leads at M3 exit |
| What load, retention and recovery objectives are affordable? | Start with a single-region pilot and ten-minute receipt window. Choose peak load, acceptable downtime/data loss, retention by data class, and a spending ceiling with the two host partners. | Service owner before provisioning the pilot |
| What evidence supports public product claims? | Document the evidence from the local service and the hosted release. Refresh the presentation with hosted results before a pilot announcement. | Product owner before external presentation |

Continue to use the [product proposal](PROJECT_PROPOSAL.md) for the product rationale, the [architecture](ARCHITECTURE.md) for the privacy model, and the [README](README.md) to run today's software. This specification is the engineering handoff for the next build.
