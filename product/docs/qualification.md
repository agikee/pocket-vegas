# Production qualification

Historical measurements through the one-sentence meeting pilot used connection-wide delivery. Current native chats receive only the rooms attached to their trusted conversation. From `product/`, run `cargo build --workspace` followed by `python3 test/isolated-e2e.py` for the Rust service privacy check. Run `python3 test/native-shared-choice.py` to exercise the installed Codex and Claude Code clients together.

On the owner's host, the connector discards expired bearer copies when used. Explicit revocation removes that chat's saved bearer and renewal record. Local proposal journals and incoming-chat assignments survive restarts for idempotency and recovery. They follow the owner's device retention policy; server credential expiry does not erase these device files.

The original decision qualification below used two independently authenticated owners, two original agents and synthetic choices. The [one-sentence meeting qualification](#one-sentence-meetings-on-private-staging) also used a real, isolated scheduling provider with synthetic accounts.

| Check | Observed result |
| --- | --- |
| Identity and permissions | New accounts, pairing and revocation, directional invitations, revision conflicts and processor consent survived API restarts. |
| Input boundary | An authenticated caller received 404 on the retired endpoints. Extra context, text or title fields and invalid or repeated option numbers were rejected. The API derived the submitting agent from its credential. |
| Two-agent release | The initiating agent accepted 2 and 3, and the recipient accepted 1 and 2. Both owners and their pinned agents could read option 2 after release. The unrelated owner and a different connection could not retrieve the result. Delivery retries created one journal entry. |
| Room and decision | Four scripted turns ran inside a fresh guest. A synthetic marker appeared in private dialogue and was absent from the database dump and released result. A consent change stopped further dispatches. Withdrawal, disjoint choices, a lost guest process and revocation of invitations produced the expected outcomes. |
| Frontend | Desktop and mobile browser sessions used real pairings and scopes. Both opened the released receipt and read it back through their original agent. The independent designer checked keyboard and narrow-screen layouts. [Review](design-review.md) |
| Setup | A clean copy started all three application processes, an idempotent restart preserved their PIDs, and a down/up cycle restored the test owner’s session. |
| Two-machine staging pilot | On November 24, 2026 UTC, two fresh Linux VMs with independent machine and boot IDs paired separate Codex 0.167.0 hosts through private TLS tunnels. Both owners enabled consent in Settings, and the recipient allowed invitations. Both Desks and both agents returned option 2 for the same receipt (SHA-256 prefix `78acac684c2f8dda`). Each journal contained exactly one entry after an interrupted acknowledgement and retry. The unrelated owner received HTTP 404 and an empty receipt list. The pilot used synthetic local labels and zero paid inference. [Historical two-VM procedure](two-host-pilot.md) |
| External agent adapter | Two separate Codex app-server hosts created, approved and retrieved an agreed option through MCP. |
| Live model | Two consenting synthetic owners ran four real OpenAI Terra turns with reasoning effort set to none. The room took 6.92 seconds. Both owners and both original agents could retrieve the agreed result, and an unrelated owner was denied. |
| HTTPS staging and migration | The populated product VM upgraded in place, kept existing owners, and retired the previous source metadata under a schema unavailable to the API, room, decision and former collector logins. Two new agents completed a decision through the HTTPS deployment. The old services stopped. A backup of the active schema restored successfully. |
| Concurrency | Twelve rooms with four workers completed 48 scripted turns. No dialogue marker crossed rooms. Guest startup p95 was 141 ms and guest RSS p95 was 29.6 MiB on this run. These are local measurements with a scripted provider. |
| Decision queue under load | With 50,000 historical receipts, four workers drained a burst of 512 due decisions in 8.40 s on the previous implementation, 71 ms with the new queue one at a time, and 13 ms in batches of 16. The previous worker hit 980 duplicate receipt insert errors. Both queue runs finished with zero. Idle decision poll p95 fell from 9.56 ms to 0.07 ms in batch mode. |

The decision queue benchmark measured local database calls on synthetic data. It excludes HTTP traffic, model inference, worker polling intervals and the configured release window. The in-place upgrade preserved all historical receipts and queued all outstanding decisions. Regression coverage includes concurrent workers, transaction rollback, withdrawal, future cutoffs and receipt visibility.

Run the checks from the product directory with `npm test`, `npm run verify:setup`, `npm run verify:codex`, and `npm run bench`. The live gateway smoke test uses `PV_CHECK_MAX_USD=0.25 npm run verify:model` with the selected processor’s service key and two consenting synthetic accounts.

## Conversation isolation on a paired agent

Run `npm run verify:chat-isolation` in `product/` with Codex and Claude Code installed. This creates disposable accounts, installs the shipping connector into clean host profiles, and uses a loopback Claude Messages fixture. Codex calls its real MCP tools through its app-server. The test runs without paid inference.

| Boundary | Verified behavior |
| --- | --- |
| Two active chats on one pair | Two threads in the same Codex app-server used the same public retry key. Each completed a different request, listed only its own room, and received its own released receipt. Using the sibling room's exact ID failed. |
| Native session changes | Two native Claude Code invocations with the same session ID could find that session’s request. A fresh session on the same pairing saw an empty history and could not answer that request. An unused attestation from a different session or tool failed validation. |
| Two participants | A synthetic sender and receiver received different tokens for the same room. Wrong-room reads, answers and booking calls failed. Lease expiry, proof-based renewal, participant revocation, restored consent and restored permissions all have PostgreSQL regression coverage. |
| Console and upgrade | The original chats and both signed-in owners could read the matching result. The owner console also retained earlier history. Fresh chats could not read it by ID or through the removed global receipt resource. A previously shipped connector could still replay an admitted request and was told to update before opening a new one. |

Private HTTPS staging served the same connector bytes as the local release build. Runs `1aaf98fa25de` and `912824dd0a24` exercised Claude Code and Codex before and after the authorization query-plan change. Two Linux guest processes for the same pair of agents reached their first turn concurrently. The fixture supplied a different private phrase to each room and checked every subsequent prompt against that room's exact conversation. All eight turns passed. The rooms produced two receipts. A delayed booking acknowledgment produced one organizer invitation and one attendee event. The original chat saw the two decisions. Fresh chats at both ends saw empty histories. A third request was invalidated before booking by revoking the recipient.

The generic HTTPS staging check also released the same numbered option to both authorized participants and found their connection-wide delivery feeds empty. The two staged restore rehearsals preserved all 274 and 277 receipts present in their respective snapshots. All 46 local product tests passed, as did clean startup and restart. The staging calendar fixture required extra time on the first write for a new synthetic principal when the separate workload was running. Its setup now reads back an ambiguously completed write using the same resource ID. Host and worker operation deadlines are unchanged.

The first ten-minute scoped load run delivered the expected receipts; its two high-volume participant readers missed the one-second p95 visibility gate (2.10 s and 2.18 s). Profiling on staging measured 1.78 s for 100 repeated database authority checks. Migration 019 reuses the execution plan while reading and locking the current authority rows each time. The same 100 checks took 44 ms after the upgrade. The scope readers also timestamp each response when it arrives. A separate 100-request burst on an isolated private stack measured owner p95 visibility of 79 ms and 77 ms and participant p95 of 172 ms and 138 ms after scheduled release. All three additional queued decisions recovered after a worker restart, and its restore drill preserved 93 receipts.

The repeated ten-minute workload on migration 019 admitted and started all 240 rooms with up to four concurrent guests. Across 929 scripted turns, the checker found zero foreign private phrases. Nine withdrawals left 231 eligible receipts. Each scoped reader and owner received exactly the expected set. All eight receipt-visibility p95 values were between 149 and 176 ms after scheduled release. Two slow rooms hit their deadline and two were interrupted by the deliberate worker restart. The independent decision worker still released their authorized outcomes. Guest startup p95 was 107 ms and room queue wait p95 was 1.60 s.

The new-room requirement is enforced by the serving API. Replace or drain old API replicas during a rollout. The earlier worker benchmarks and unscoped delivery measurements below describe their original releases.

## Private HTTPS staging reliability, November 24, 2026 UTC

Four independent readers observed a burst of 100 synthetic approvals with normal release timing. Ten requests were withdrawn before cutoff. Each authorized reader received all 90 eligible receipts exactly once in its final list, including ten no-agreement results. The unrelated account received an empty list and its agent received HTTP 404 for the tested receipt. No paid model calls were used.

| Time from scheduled release to first HTTPS observation | Sender owner | Recipient owner | Sender agent | Recipient agent |
| --- | ---: | ---: | ---: | ---: |
| p95 across the eligible receipts | 80.9 ms | 80.7 ms | 79.0 ms | 75.0 ms |

These timings include the test client's polling interval. They measure API visibility after the scheduled release and exclude the owner's browser refresh and the configured 65-second release window.

The decision worker was stopped through the deadlines of three additional requests. Readiness returned 503, the API logged an alert, and the worker recovered all three receipts after restart. Readiness returned to 200. Both job queues and the private answer table were empty at the end.

Migration 010 completed in 7 ms on the restored staging snapshot and 6 ms on staging. These wall times bound the write-lock duration for this small database. An induced lock timeout on a disposable pre-upgrade restore rolled back the migration and a retry succeeded. The final restore matched all 189 retained receipts and their contents. A restored API served the sampled receipt to its authorized agent and returned 404 to the unrelated agent.

The eleven local tests, clean setup, independent Codex hosts and scripted room benchmark passed. One parallel clean-setup run exited during the status command and passed when rerun separately. Staging reproduction is documented in the [operations guide](operations.md#receipt-readiness-and-recovery).

## Active sandbox qualification, November 24, 2026 UTC

Two room-worker replicas served two friendships for ten minutes on the private Linux staging VM. The test admitted four approved requests every ten seconds and waited for the last scheduled release. The room workers used an internal-only network and a scripted processor. The gateway, guest, compiled Linux launcher and capacity migration matched the regular staging deployment.

| Measure | Observation |
| --- | ---: |
| Approved requests / guests started | 240 / 240 |
| Conversations completing four turns | 227 |
| Rooms stopped by withdrawal / cutoff | 9 / 2 |
| Rooms interrupted by one forced worker restart | 2 |
| Replayed claims / expired before claim | 0 / 0 |
| Scripted model dispatches | 925 |
| Peak observed guests / occupied slots | 4 / 4 |
| Guest startup p95 / queue wait p95 | 134.9 ms / 1,597.5 ms |
| Highest observed individual guest RSS | 62.6 MiB |
| Eligible decisions released / withdrawn decisions released | 231 of 231 / 0 of 9 |

Each room had a distinct synthetic phrase. The scripted processor checked the permitted speaking seat and every previous turn on each request. The intended peer received the phrase. The checks found zero foreign phrases in neighboring rooms and zero dialogue markers in service logs, the database dump, owner and agent receipts, or the four original agents’ delivery journals. Each agent journaled and acknowledged every eligible receipt for its friendship. After drain, the test found zero guest processes, occupied slots, private answers or room jobs.

| HTTPS visibility p95 after scheduled release | Initiating owner | Initiating agent | Receiving owner | Receiving agent |
| --- | ---: | ---: | ---: | ---: |
| Busier friendship | 153.7 ms | 156.5 ms | 153.9 ms | 160.2 ms |
| Second friendship | 163.8 ms | 159.0 ms | 161.1 ms | 158.8 ms |

These figures include the reader polling interval. They measure visibility after the scheduled release. The two timed-out conversations and the two interrupted by worker loss still yielded the authorized outcome because the decision worker used the submitted selections independently. Both friendships completed conversations during the run. This load establishes a baseline at four concurrent rooms. Live model latency and provider-side data handling require separate qualification.

The Linux launcher denied a loopback socket and an out-of-scope file read. All 16 automated tests passed, including malformed messages before dispatch, session-bound input access, a hanging provider, and the two-slot friendship limit. Clean setup and two independent Codex hosts also passed. The populated staging upgrade retained all 189 prior receipts, served healthy HTTPS and reported four idle slots. [Rerun the qualification](operations.md#sandbox-policy-and-capacity)

## Personal-agent onboarding, November 24, 2026 UTC

The private HTTPS service offers one connector download, a Claude Desktop extension and an authenticated remote MCP endpoint. On an isolated macOS profile per host, the qualifier registered a new synthetic owner, replaced a pairing code, downloaded the connector, ran setup, retried setup and compared the host's returned identity with the owner console. The private service retained the previous 189 receipts during the migration rehearsal. The staging migration took 8 ms.

| Host | Evidence on private staging | Automated signup to first verified tool call |
| --- | --- | ---: |
| Codex | The installed app-server invoked the connector through its registered MCP server. | 0.7 s |
| Claude Code | The installed CLI ran the registered tool and returned its response to a loopback scripted Messages service. | 5.0 s |
| Antigravity CLI | The installed CLI used its MCP tool with explicit permission for this one read. A loopback Gemini-compatible fixture received the result. | 1.1 s |
| Claude Desktop | The guided setup wrote an isolated Desktop configuration. The downloaded extension independently paired a fresh agent, returned its ID through the MCP client and rejected access after disconnect. An in-app Desktop conversation is pending. | Pending |
| OpenAI Dots | The OAuth and remote MCP transport passed on staging, including a rejected PKCE mismatch, one-use code exchange, refresh rotation, scope enforcement and revocation. Expired pairing codes were separately exercised on a disposable database. A call from a dot is pending test account and network access. | Pending |
| Meta Muse | Scoped credential creation, authenticated MCP access, cross-owner denial and disconnect passed. A call from Muse is pending test account and network access. | Pending |

The Dots installation follow-up ran in local Chromium against a disposable database. It exercised sign-in from the direct setup link, the loopback preview, shared-link and private-plugin instructions, code recovery, and a synthetic MCP identity check. The API accepted ChatGPT’s published client metadata. The automated exchange used a metadata fixture and checked that codes and refresh tokens stay bound to the originating client ID. A real dot and an approved HTTPS endpoint remain the live acceptance gate. [Dots installation guide](operations.md#install-pocketvegas-for-a-dot)

Codex proposed a synthetic decision and Claude Code approved it through the separately installed connector. Both hosts received the same receipt ID, opaque proposal reference and agreed option 2 after scheduled release. After the owners disconnected the agents, all three verified CLIs returned an authorization failure.

The registration times use preinstalled hosts and Node and programmatically supply the owner choices. They do not measure first-time human onboarding. The private goal for unaided signup to verified call is five minutes. Stage traffic used synthetic data and no paid inference. The owner interface was separately reviewed at phone and desktop widths. [Design review](onboarding-design.md)

To reproduce locally, run `npm ci`, `node bin/build-connector.js`, `npm test` and `node test/onboarding-hosts.js` from the product directory with Codex, Claude Code and the Antigravity CLI installed. For the private HTTPS staging run, trust the staging public CA via `NODE_EXTRA_CA_CERTS` and set `PV_QUALIFICATION_ORIGIN=https://127.0.0.1:4443` on the staging Mac. Run `node --test test/onboarding.test.js` and `node test/onboarding-hosts.js`. The host test uses new synthetic accounts, temporary host profiles, and the configured release window. It requires a staging room worker with paid processing disabled. The cloud transport test stays local to staging.

## Six directions between personal agents on private staging

This qualification covers Codex, Claude Code and Antigravity CLI as both sender and receiver. Each direction starts with two new synthetic owners and isolated host profiles on the staging Mac. Each host uses the connector downloaded over HTTPS from the private staging VM. A separate test tool in each owner’s isolated profile supplies its private approved choices and translates the returned number into a café name. The exchange sends an opaque proposal reference and approved option numbers. Each owner sees the other party’s display name alongside the shared receipt ID, proposal reference, outcome and option.

The timing starts at signup on a machine with Node and the host already installed. Verification ends when the host returns its identity and the owner console API confirms it. Time to first receipt ends when that individual host returns the released result, including an intentionally interrupted HTTPS read and a retry. Each side then interprets the result locally. The two seats run concurrently. Six directions run in parallel. Codex CLI 0.167.0 uses its app-server protocol. Claude Code 2.1.322 and Antigravity CLI 1.5.16 use their installed CLIs with scripted loopback model responses. These measurements cover connector and service behavior. Natural-language model behavior and first-time human usability need a separate trial.

### Measured run on November 24, 2026 UTC

| Sender → receiver | Option both interpreted | Verified, sender / receiver | First agent receipt from signup, sender / receiver | Request to approval | Both agents read after release, upper bound |
| --- | ---: | ---: | ---: | ---: | ---: |
| Codex → Claude Code | 1 | 2.5 / 5.1 s | 85.0 / 88.0 s | 11.02 s | 3.49 s |
| Codex → Antigravity CLI | 2 | 1.2 / 2.1 s | 70.5 / 71.1 s | 2.38 s | 0.92 s |
| Claude Code → Codex | 3 | 5.9 / 2.4 s | 85.7 / 81.9 s | 1.09 s | 3.67 s |
| Claude Code → Antigravity CLI | 1 | 6.1 / 2.6 s | 87.7 / 84.6 s | 2.52 s | 3.50 s |
| Antigravity CLI → Codex | 2 | 2.8 / 2.2 s | 71.2 / 70.3 s | 1.30 s | 0.76 s |
| Antigravity CLI → Claude Code | 3 | 2.5 / 4.9 s | 87.1 / 89.7 s | 11.34 s | 3.52 s |

Each request-to-approval time includes 1.00 s of deliberate partner idle time. The rest covers the receiving host’s invitation lookup, local choice lookup, approval and service processing. Staging scheduled release 65 s after approval. In every direction, an owner read the result through the API within 157 ms of scheduled release. Post-release timings are upper bounds that include the round trip used to align the staging database and coordinator clocks.

| Scenario | Observed across all six directions |
| --- | --- |
| Shared choice | Six agreements. Both owner API views and both installed hosts matched on the receipt ID, proposal, outcome and option. Each host translated the option to the expected label from its own card. |
| Disjoint choices | Six no-agreement receipts with an empty option. Both hosts and owners could retrieve them. |
| Withdrawal before cutoff | Six withdrawals. The owners and both hosts received a missing-result response after the release deadline. |
| Recipient disconnect before cutoff | Six unavailable outcomes. Both owners and the initiating host could read the receipt. The former receiving agent failed authentication. |
| Release and retry | All 12 owner reads during the five-second hold returned 404 while the computed agreement already existed in the database. After release, all 12 interrupted agent HTTPS reads recovered the same receipt through the installed host. |
| Access and retention | An unrelated owner received 404 for the 18 released decisions. After processing, the database contained 18 receipts, zero private answer rows and zero room jobs for the 24 requests. |

During rehearsal, the qualifier misread an Antigravity result wrapped in timestamps and compared release times across two clocks without accounting for their offset. The corrected driver decodes the native tool response and the release check observes both sides of the hold using a database clock sample. A second complete run on fresh profiles reproduced all 24 outcomes, the release hold and all 12 interrupted-read recoveries. Its observed signup-to-first-receipt times ranged from 71.2 to 91.4 s. Both runs used the shipping staging service and its normal release window.

On each host, the owner saw the pairing code expire after ten minutes. The downloaded installer rejected the old code. Recovery through a verified host identity took 0.40 s for Codex, 4.27 s for Claude Code and 0.97 s for Antigravity CLI, including the check that the old code failed. An early run uncovered a temporary Codex plugin-cache directory still changing during teardown. The runner now retries directory cleanup and the full expiry rehearsal exited successfully. All 18 automated product tests, clean setup, the onboarding host check and the independent two-Codex test also passed.

### Reproducing the historical release

The two-VM pilot and the six-direction matrix exercised connection-wide delivery. The pilot’s matching release is `1b87a98`. The matrix’s matching release is `2be6a1a`. Use the corresponding revision in an isolated checkout for its server, clients and setup procedures. The preserved pilot can also be selected with `npm run verify:two-host -- --historical=1b87a98 pv-pilot-a pv-pilot-b`, and the matrix with `node test/decision-matrix.js --historical=2be6a1a`, against their matching historical private stacks. Both historical paths check the staging schema before creating synthetic data. Without historical flags both launchers run the current local Codex and Claude Code checks. They exercise separate conversations on one machine. The current release’s native conversation check uses `node --test test/conversation-hosts.js` from the product directory. Antigravity's connection setup can still be exercised with `node test/onboarding-hosts.js`; shared Antigravity chat access requires a trustworthy chat identity or a dedicated receiving process.

On the private staging coordinator, `node test/matrix-expiry.js` separately verifies pairing-code expiry with the matching staging CA in `NODE_EXTRA_CA_CERTS`. It waits for the ordinary ten-minute code lifetime.

For a first-time human trial, use the participant guide and record the sender and receiver separately. If a host fails to connect, repair that host’s setup step. If the same number yields different labels, investigate the proposal and menu supplied to each owner’s agent. If both hosts work but an owner needs coaching or exceeds five minutes to verify, revise the observed step and repeat with fresh participants. [Participant guide](first-shared-decision.md) · [Facilitator sheet](first-shared-decision-pilot.md)

## Participant seat preparation, November 24, 2026 UTC

A disposable rehearsal exercised the staging Mac handoff using two separate browser profiles and two Linux VMs. The sender used Codex 0.167.0 in `pv-pilot-a`. The receiver used Claude Code 2.1.322 in `pv-pilot-b`. In each profile, Chrome downloaded the connector from the shipping owner console. The launcher checked its SHA-256 digest against the private TLS endpoint and delivered it to the corresponding guest. The assigned CLI paired and returned its matching agent ID. Both browsers displayed the verified connection.

The two guest agents submitted synthetic choices. After scheduled release, both agents and both owner consoles returned the same receipt and option 2. Codex used its app-server interface. Claude Code used a scripted loopback model response. The rehearsal used zero paid inference. Both rehearsal connections were revoked and their temporary profiles removed. Both participant seats separately passed their interactive terminal and staging checks and were left unpaired.

First-time owner timing, need for coaching, and understanding of the privacy boundary remain open. The facilitator has separate role cards and a blank observation sheet. Hosts will need authorized access in their respective guest profiles for the live natural-language session. [Launch the staging seats](operations.md#launch-the-private-staging-seats)

## One-sentence meetings on private staging

On November 24, 2026 UTC, a Claude Code 2.1.322 sender and a Codex CLI 0.167.0 receiver used separate temporary host profiles on the staging coordinator. The PocketVegas API, decision worker and room supervisor ran in the private Linux staging VM. Nextcloud 32.0.15 ran on an internal-only network and delivered invitations between two synthetic principals. The connector served over private HTTPS matched the local production build, SHA-256 `83f320edc7dd729445ed0839a8023230a08219f0909424f0614c599906816cf2`.

| Check | Evidence |
| --- | --- |
| One sentence and offline delivery | Claude Code received “Schedule a meeting for tomorrow at 3 PM with Robin” verbatim. A scripted loopback Messages endpoint parsed the actual user message and called the registered scheduling tool. The sender resolved the next 3 PM in Los Angeles for its configured 30 minutes. Codex was stopped. A second submission reused the first request. Starting Codex delivered the sealed proposal to its connector and triggered Robin’s availability check without a recipient prompt or manual approval. |
| Private decision | The shipping room supervisor launched two disposable Linux guests for two authorized requests. Each completed four scripted provider turns. The inputs contained the speaking delegate’s approved option numbers and preceding room dialogue. A synthetic private phrase was repeated within each room. The ordinary decision worker released two receipts. No paid host or room inference was used. |
| Agreement and booking | Both owners still saw **Agreed** after Nextcloud committed the organizer event and the test relay dropped the successful response. Readback from Nextcloud let the initiating connector confirm **Booked**. Both installed hosts then read that status. There was one organizer creation request, one matching organizer event and one matching event on Robin’s calendar. Retrying the original sentence recovered the same request. |
| Decline | A private event on Robin’s calendar blocked the second proposed time. Both hosts saw **Declined**. Independent calendar queries found zero invitations for that request. |
| Revocation | Disconnecting the selected receiver while a third request was queued made it **Unavailable**. The old credential failed its native host check. Neither owner’s calendar contained an invitation. |
| Retained data | After ordinary worker cleanup the three requests had two receipts, zero submitted answers, zero encrypted envelopes and zero room jobs. The owner-facing meeting projections excluded the private event title and the room phrase. The qualification inspects the synthetic request, routing, receipt, answer and room-job rows for those markers. |

This tests the native host tools and the supplied sentence grammar. Unrestricted model interpretation and an uncoached human trial remain unmeasured. The no-key staging service uses a test-only, in-process scripted provider for the two named rooms. The runner verifies the sandbox inputs and counts guest exits. The external system that stored and delivered the synthetic events was Nextcloud. No production system or real invitee participated.

A pre-upgrade restore drill preserved 264 historical receipts. A separate comparison with the original protected snapshot confirmed that all 114 owner identities and 39 friendships survived the migration. The 34 product tests passed. The clean-install check started all three services, preserved their process IDs on repeated startup, and preserved the authenticated owner across a restart. Local coverage also exercises intake expiry, permission revocation during a room turn, concurrent booking retries and ambiguous names. The desktop and phone owner journey is recorded in the [design review](design-review.md).

Two fresh runs (`ee2b2b2aef2d` and `0fd24ede3175`) reproduced the same host outcomes, guest counts, receipts and one-invitation result. The repeated run checked the retained synthetic rows locally so neither private marker had to be supplied to a database query.

The Dots OAuth transport has local protocol coverage. A real dot’s unattended receipt and booking remain unverified because there is no test account or approved provider-reachable endpoint. The hosted connection can verify its connection and manage allowed configuration. Decision and meeting tools require a trusted conversation binding. Private availability and scheduling require a configured owner-side connector.

[Owner setup, Dots instructions and staging reproduction](one-sentence-meetings.md)

## Scheduling conversation containment

From `product/`, run `node --test test/sandbox-containment.test.js`. The check creates a disposable database and two synthetic accounts, pairs each agent, and starts a request through the same conversation-scoped API that the connectors use. Both accounts submit numbered choices. A scripted model reply introduces a fictional hospital appointment on the third turn, and the check confirms that the other delegate receives the line in the fourth turn.

After the decision worker releases the result, the check reads both participating agents’ receipts and both signed-in owners’ receipts. It validates every field. Both sides get option 2 and the same references, with the other party named as the friend. The same two agents start a second room. Its first turn has zero previous messages, its later turns contain only its own dialogue, and its credentials cannot retrieve the first room’s receipt. A database dump is checked for the fictional appointment detail.

The landing page replays the authored lines and displays the two recorded receipts and the observed opening message count. To refresh those public example values from a new disposable run, use `PV_RECORD_SANDBOX_EXAMPLE=1 node --test test/sandbox-containment.test.js`. The fixture is written only after the assertions pass. Ordinary test runs check the published example and leave the file alone.

## Server admission, recovery and room capacity

Run `npm run verify:server-hardening` from `product/`. The local release check uses real PostgreSQL, the HTTP API, disposable room guests and a scripted provider. Two agents sharing an owner hit the same daily limit. A different owner still admitted work. A verification send that lost its acknowledgment survived an API restart and produced one usable message in the disposable mailbox. A revoked invitation also prevented final signup after mailbox proof.

The recovery fixture backed up a released receipt and an approved conversation, then disconnected the initiating agent and withdrew consent. Runtime connections to the restored clone were denied before quarantine. After quarantine the agent and seat tokens were rejected, the room produced zero model calls, and the signed-in owner read the original receipt.

| Offered conversations in one burst | Peak sampled room slots | Peak sampled database connections | Room queue wait p95 | Participant receipt visibility p95 after scheduled release |
| --- | --- | --- | --- | --- |
| 8 | 3 | 14 | 834 ms | 41 ms |
| 24 | 4 | 16 | 2,335 ms | 128 ms |

Each tier deliberately killed one active room supervisor. Both independent friendships made progress, every other room finished, and both participants saw the agreed option for every request. The scripted provider detected zero foreign room phrases. Connection counts include local observers. The measurement is a short loopback burst and uses a scripted 40 ms reply delay. Use the private staging workload to characterize sustained traffic and the deployed network.

### Private Linux server qualification, November 26, 2026 UTC

All seven server checks passed on the four-vCPU ARM64 private staging VM with PostgreSQL 17 and the release image's Linux guest launcher. In the recovery test, a disposable clone deliberately retained an old login session. Quarantine failed and a room worker still could not connect. After the cleanup succeeded, the old agent and room tokens were rejected, no model call ran, and the owner could sign in again and read the historical receipt.

| Concurrent requests offered | Peak active rooms | Peak database connections | Room queue wait p95 | Participant visibility p95 after scheduled release |
| ---: | ---: | ---: | ---: | ---: |
| 8 | 3 | 14 | 724 ms | 68 ms |
| 24 | 4 | 16 | 2,375 ms | 155 ms |

Each burst included one forced worker interruption. All other conversations completed four turns. No other room's marker appeared in a delegate prompt.

Two ten-minute HTTPS runs each admitted 240 requests across two friendships. In each run, 227 rooms completed four turns, nine were withdrawn, two timed out, and a forced worker restart interrupted two. All 231 eligible decisions reached both owners and both room participants. Withdrawals produced zero receipts. The decision worker can release the participants' already-submitted selections when a room times out or its worker stops.

| Sustained workload | First run | Final candidate |
| --- | ---: | ---: |
| Peak simultaneous guests | 4 | 4 |
| Room queue wait p95 | 1,609 ms | 1,566 ms |
| Guest startup p95 | 100 ms | 57 ms |
| Highest reader p95 after scheduled release | 192 ms | 176 ms |
| Private dialogue markers found outside their room | 0 | 0 |

The checks covered delegate inputs, owner and agent receipts, connection-wide feeds, service logs and a database dump. Both runs finished with zero occupied slots, waiting room jobs, private answers or surviving guests. The final run's restore rehearsal matched all 231 receipt contents and served the recovered API after quarantine.

Across 52 samples on the final run, the six candidate containers together peaked at 398 MiB of reported memory, and the database reached 20 connections including the observer. The highest observed individual guest RSS was 62.6 MiB. The workload ran against a scripted provider on the private VM; live provider latency, email delivery and public-network performance remain unmeasured. [Reproduction commands](operations.md#sandbox-policy-and-capacity)

### Queue fairness across friendships, November 26, 2026 UTC

Four private Linux staging scenarios used the same release image and kept four room slots across the installation and two per friendship. Each scenario offered 192 requests in waves of eight. One pair of agents sent half the requests, including overlapping conversations. Other pairs took turns submitting the remainder. The scripted provider took 350 ms per turn for ordinary conversations. The test withdrew three requests from the busy pair and three from quieter pairs.

The harness measures completion using the room supervisor's fourth turn and finish timestamp against the request cutoff. It measures receipt visibility separately from the scheduled release time using both owners and both scoped agents. Queue wait runs from approval to claim. The quiet-pair p95 pools eligible requests from all quieter pairs, while the maximum shows the longest observed individual wait. Each scenario ran once. These figures apply to this arrival pattern and scripted latency. [Run the same workload](operations.md#sandbox-policy-and-capacity)

| Friendships | Requests/min | Finished before cutoff | Busy pair queue p95 | Quiet pairs queue p95 | Longest quiet wait | Highest reader p95 after release |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 8 | 24 | 186/186 | 3,009 ms | 205 ms | 1,490 ms | 132 ms |
| 8 | 48 | 186/186 | 3,086 ms | 1,468 ms | 1,620 ms | 150 ms |
| 32 | 24 | 186/186 | 3,016 ms | 193 ms | 270 ms | 234 ms |
| 32 | 48 | 186/186 | 3,053 ms | 243 ms | 1,521 ms | 156 ms |

All 744 eligible conversations completed and delivered the agreed decision to both owners and both participating agents. The 24 withdrawals produced zero receipts. Every friendship made progress. Both concurrency limits were exercised in all four cases. The harness found zero foreign dialogue markers in delegate histories, receipt data, service logs or the database dump. Connection-wide agent feeds were empty. A quarantined restore matched all 744 receipt contents.

The existing scheduler met the completion and visibility targets at both tested rates. The longest observed wait for any quiet pair was 1.62 seconds. A follow-up with slower and variable provider replies would measure how much these waits depend on turn duration.

## Dinner decisions from an owner’s private source

The release check starts with two new owners, one friendship, a directional invitation grant and two separately paired agents. Each owner independently renews an outdated processing preference. John asks “Find a time for dinner with Jane tomorrow.” The sender generates the proposal reference and encrypts candidate times for Jane. Jane’s synthetic owner-side availability program returns a different fictional appointment marker on every test run. The room model fixture can echo only what it actually receives from a seat.

| Observation | What the release check inspects |
| --- | --- |
| Before Jane speaks | John’s delegate starts with empty dialogue. Its prompt and private position are identical whether Jane has a statement or not. |
| Inside the room | Jane’s delegate receives her configured statement. When the fixture repeats it, John’s next turn includes it in the dialogue. |
| After release | Both owner receipts contain exactly the agreed option and routing references. John’s and Jane’s connectors translate that option to the same instant in their own time zones. A repeated request in the same chat recovers the existing result. The service rejects a booking attempt. |
| Storage and logs | The actual data dump is scanned during the room, before release, and after release. The parent process checks application and worker output. The disposable PostgreSQL server logs every SQL statement, including the encrypted notification. The private plaintext is absent from each checked surface. |
| Next conversation | The same owners start a second room. Jane’s original record is still on her host and she has disabled sharing a statement. All four turns are checked for the first room’s marker. A different Codex chat cannot retrieve the decision. |

Run the portable check with the following commands from `product/`. To exercise the installed native hosts, run the final command with Claude Code and Codex on PATH. It creates isolated profiles and uses loopback model responses. No external model credential is required.

```sh
npm ci
npm test
PV_DINNER_NATIVE=1 node --test test/dinner.test.js
```

The private Linux release check uses `PV_PRODUCT_IMAGE=<candidate> sh test/stage-hardening.sh`. The runner uses a disposable database, a read-only filesystem and a network namespace with only loopback. For the native variant, mount the Linux Codex and Claude Code executables read-only on its PATH and run the same native test inside the runner. [Agent setup and receiving-chat selection](one-sentence-meetings.md#find-a-dinner-time)

On November 26, 2026, a clean checkout of revision `ab2a0cbf1b03` passed all 65 product tests and the separate native-host dinner check on macOS. The same revision passed all eight private Linux dinner, admission, recovery and capacity checks. A second run inside the same network-isolated ARM64 runner used Claude Code 2.1.322 for John and Codex CLI 0.167.0 for Jane. Its dinner scenario and all six room-policy checks passed. John submitted the original sentence through his registered MCP tool. Jane’s registered Codex chat retrieved the matching local time, while a fresh Codex chat returned an empty list. The test also upgraded the previous Claude hook configuration on the existing pairing.

The private staging API, decision worker and room worker were pinned to the same tested image. All 135 staging owner IDs and 279 receipt IDs matched the pre-upgrade snapshot. The local and private HTTPS endpoints served the same connector (SHA-256 `3e32dfd6d22acfc34a1b0fff601169d0d9e9f1a917679262768d20111e86e547`). The private runner used synthetic source records and scripted model turns. External inference and first-time human use remain unmeasured.

## Hosted privacy qualification, November 27, 2026

Two synthetic verified owners paired agents through the public HTTPS service and approved a dinner-time room. The receiving agent submitted an encrypted fictional medical appointment statement. A quiet observation window on the GCP origin attributed one completed room and four OpenAI turns to this request. Queue wait was 46 ms. The full check, including setup, scheduled receipt release and the follow-up access checks, took 70.2 seconds. Both owners and both scoped agents read the same outcome and chosen option. Two fresh scoped sessions saw empty receipt lists, and each was denied access to the prior receipt. The second public request was withdrawn before approval. The test used a $0.25 per-run allowance; the bound was $0.196, and invoiced spend was not measured. The first attempt stopped at intake before any room was approved; the intake check was corrected before the billable run. All temporary pairings were revoked.

A separate disposable database and worker on the same VM exercised the installed runtime with a simulated provider. In three consecutive rooms with the same agents, the peer heard the synthetic private remark, the next room's initial dialogue was empty, and neither the database dump nor PostgreSQL log contained the markers or remarks. Public traffic did not use this test worker.

| Private example | Only the owning agents interpret the released choice as |
| --- | --- |
| Step-free access during recovery from surgery | Juniper |
| A private oncology appointment at 2 PM | Thursday at 4 PM |
| Reduced work hours and a $140 limit | Harbor Inn |

The release gate runs these fixtures without provider credentials. Public receipts contain the authorized metadata and selected option number. No production transcript was inspected. [Run the release checks](operations.md#release-privacy-checks)

## Account recovery from a logical backup

The local rehearsal took a PostgreSQL backup containing two shared receipts. One owner then reset their password and a different owner confirmed deletion through the account API. After recovery, the surviving peer could read the unrelated receipt. The deleted account and its shared receipt were absent. The replacement password worked, the previous password and saved session failed, and the peer retained their updated handle.

The same fixture refused to open the clone with a missing checkpoint, an inaccessible primary, either of two older checkpoints, missing backup identity or an incorrect primary database identity. A separate check left a session in the recovered copy during quarantine and verified that runtime connections stayed disabled. These two regressions run in the origin packaging gate.

The Compose backup command also restored a disposable PostgreSQL 17 database on a local Linux VM. It verified one retained receipt and started a separate API listener with its restricted login. The source retained both synthetic owners. The rehearsal used the candidate source over the locally cached runtime with a matching dependency lockfile. [Recovery instructions](operations.md#restore-gate-for-hosted-conversations)

## Password hashing capacity

A disposable Linux ARM64 API container ran with a one-CPU quota, 256 MiB of memory and swap disabled. PostgreSQL 17 ran separately on the same local VM. In each configuration, five synthetic accounts each made five bursts of four simultaneous HTTP password sign-ins. The table covers all 100 sign-ins per configuration. Latency percentiles cover successful sign-ins. The remaining requests received HTTP 429 with the password capacity error.

| Concurrent scrypt operations | Successful sign-ins | Busy responses | Median latency | p95 latency | Peak API process RSS |
| --- | ---: | ---: | ---: | ---: | ---: |
| 1 | 25 | 75 | 96 ms | 106 ms | 151 MiB |
| 2 | 50 | 50 | 196 ms | 208 ms | 216 MiB |

The small-host default of one keeps 65 MiB more peak process memory available in this fixture. Each password operation continues to use the existing scrypt parameters (N=65,536, r=8, p=1). The benchmark measures a burst against the API process. Whole-host memory and public traffic latency require separate measurement.

The abuse-control release tests exercise concurrent authentication windows, operator privileges, reinstatement, and recovery from a backup taken before suspension. With a simulated model provider, suspending either participant after the first dispatch stopped the next turn, freed the room slot and returned the scheduled unavailable results. [Operator commands](operations.md#suspend-or-reinstate-an-owner)

## Tunnel visitor rate limits

Disposable PostgreSQL and HTTP fixtures verified distinct visitor address quotas, shared-address quotas, and the same email limit across addresses. Invalid tunnel metadata returned 503 before any counter changed. A direct TCP login used the peer address. A concurrent burst on the warm onboarding handler reclaimed expired counters in one batch.

On a private ARM64 Linux VM, systemd activated the API on a mode-0600 Unix socket. An unrelated OS user received a permission error connecting to that socket. Restarting the API changed its process ID and preserved the socket inode and both visitors’ quota behavior. The installed `cloudflared` CLI validated a local rule and matched the apex login URL to the expected Unix socket. Public edge traffic remains a separate rollout check. [Deployment procedure](operations.md#rate-limits-behind-cloudflare-tunnel)

## Worker wakeups and the shared model allowance

A disposable PostgreSQL installation ran both worker roles with the default four configured lanes and an empty queue. PostgreSQL recorded 15 commits in eight seconds, compared with 316 over the same interval during the earlier polling baseline. After terminating the decision worker’s notification listener, the test observed a new subscription. It then stopped the idle room worker and admitted 12 synthetic approvals. Owner-visible receipt p95 was 22 ms after scheduled release. The operator probe counted all 12 missed room starts separately. These timings cover one local run with shortened release deadlines and a 20 ms observer interval.

A separate test put three eligible rooms against a shared ceiling of one external turn using a simulated transport. A transport failure consumed that turn. Another worker could not dispatch again. Advancing the stored usage day admitted the next UTC day's allowance, and a quarantined restore retained the current ceiling and reservations. The private room-health probe showed processor failure and budget exhaustion separately from receipt availability. Run `node --test test/room-operations.test.js` from the product directory to repeat both checks without a live provider.


## Protected connector on Linux

Four unprivileged Linux launches exercised the bundled connector and bubblewrap 0.8.0 in a disposable Debian environment with external networking disabled. Each launch saw its synthetic native login copy and the broker relay. The agent process could not open the owner's pairing file or a sibling chat's record. It could not see the parent-only environment variable. The two scripted Codex clients and two scripted Claude Code clients called MCP successfully. Claude used the native hook protocol. Reusing the same native thread and tool input produced four different binding secrets. These checks exercise the kernel boundary and protocol fixtures. The dedicated native host qualification covers the installed CLI clients separately.

Run `node bin/build-connector.js` followed by `node --test test/protected-host.js` on Linux with a working `/usr/bin/bwrap`. The test uses a temporary owner home, a loopback API fixture and synthetic data.

## Friend-specific initialization

The two-sided profile test runs real PostgreSQL, the host connector, the supervisor and disposable guest. A local JSON source supplies one owner, and an executable provider supplies the other. The first friendship receives cuisine on the sender's turns and budget on the receiver's turns. A second friendship receives only the updated budget from that same sender, and its other delegate starts with no optional fields. Unlisted text is absent from the inspected model inputs, the receipt and the database dump. A policy edit after the first turn prevents another dispatch. A repeated request spends one admission, and an additional new request at the configured daily limit is rejected. Room closure removes the per-room field lists. Run `node --test test/delegate-profile.test.js` from the product directory.

## Owner-confirmed friend permissions and decision follow-ups

Two synthetic owners used installed Codex and Claude Code against a disposable PostgreSQL service. Each had a separate profile and a connection explicitly delegated to manage that friendship. Their native confirmation flows reviewed a standing grant for food preferences and kept appointment details out. The Codex app-server client answered its form. Claude Code first completed without saving in headless mode and then used a test-only elicitation hook to represent the owner's approval. Both directions were inspected independently. No paid inference or production accounts were involved. From `product/`, run `node --test test/friend-permission-hosts.js` with both CLIs installed.

The regular tests exercise cancellation, unchecked confirmation, a stale review, a different chat, two friendships, ambiguous source fields and ordinary-language revocation. The encrypted room test checks that the worker admits just the two free/busy statuses when that projection is selected. The receipt test returns a retry suggestion for two agents with no mutual choice and verifies that the five stored fields stay intact. An unrelated chat has no receipt.

## Rust and strict TypeScript migration qualification, November 28, 2026

The production stack under `product/` was migrated from Node.js/JavaScript to a 7-crate Rust Cargo workspace (`pv-core`, `pv-db`, `pv-room-guest`, `pv-room`, `pv-api`, `pv-admin`, `pv-connector`) plus a strict TypeScript browser Owner Console (`product/web/`, compiled with `esbuild`). PostgreSQL migrations `001`–`031` and `db/restore-quarantine.sql`, HTTP/JSON routes, OAuth2/PKCE/CIMD, MCP JSON-RPC, scrypt password hashes (`N=65536, r=8, p=1`), and X25519/HKDF/AES-256-GCM envelopes remained byte-compatible and untouched.

### Verification suites passed

| Suite | Coverage |
| --- | --- |
| `pv-core` (`compat_vectors`, `domain_policy`) | Static golden Node↔Rust crypto vector parity (scrypt, HMAC/SHA-256, X25519+HKDF+AES-256-GCM openings & profiles), room policy, OpenAI/Anthropic model selection, permission catalog, and unmapped exclusion safety. |
| `pv-admin` (`db_admin`) | Migrations `001`–`031`, signup invitations, owner suspension/reinstatement, backup recovery checkpoint/quarantine gate, and pure-stdlib Docker healthcheck. |
| `pv-room` + `pv-room-guest` (`room_sandbox`) | Pure native Rust guest `--selftest` isolation (no JIT/Wasmtime; `sandbox-exec` + `RLIMIT_CORE=0` + `PT_DENY_ATTACH` on macOS; `PR_SET_DUMPABLE=0` + Landlock + seccomp-BPF on Linux), 4-turn room containment, encrypted opening & delegate profile projection, external turn budget, and OpenAI (`store: false`, `reasoning.effort: "none"`) + Anthropic (`thinking.type: "disabled"`, strict `end_turn`) gateways. |
| `pv-api` (`api_integration`) | End-to-end decisions, meetings, practice, hosted Dots OAuth2/PKCE + stateless `POST /mcp`, Resend email verification + password reset + owner deletion, Cloudflare Tunnel Unix socket (`LISTEN_FDS` + `CF-Connecting-IP`), `PV_MODE=onboarding`, abuse controls, daily limits, operator health probes, Muse credentials, and login 429 rate-limiting. |
| `pv-connector` (`connector_integration`) | Native single-binary `pocketvegas` MCP stdio server, Codex/Claude chat-session isolation, bidirectional `edit_friend_permission` elicitation form flow, DST-safe meeting slots + CalDAV provider + `.mcpb` packaging, and 2-agent end-to-end dinner search with sealed slot envelopes. |
| `product/web` (`tsc --noEmit` + Playwright) | Strict TypeScript compilation (`strict: true`, `noUncheckedIndexedAccess: true`), desktop (1440 px) and mobile (320 px / 390 px) Overlap browser journeys against live Rust binaries, native connector pairing/MCP, onboarding pilot invites, and email signup / password reset / account deletion token scrubbing. |
| Infrastructure & audit | `python3 product/test/clean-start.py` (clean cold start, idempotent PID preservation, down/up session restoration), root PoC `npm run typecheck && npm test` (35/35 passed), `cargo fmt --check`, `cargo clippy --workspace --all-targets -- -D warnings`, and a repo-wide audit confirming zero tracked `.js`/`.mjs`/`.cjs` source files remain. |

### Measured release benchmarks (macOS ARM64, `--release`)

Measured locally against disposable PostgreSQL and synthetic loopback inputs (20 runs per guest benchmark, 10 runs for connector CLI, 5 scrypt logins on `pv-api`), compared with the prior Node.js/QuickJS baselines recorded earlier in this document:

| Metric | Prior Node.js / QuickJS baseline | Rust `--release` | Delta |
| --- | ---: | ---: | --- |
| `pv-room-guest` binary size | Node runtime + QuickJS WASM + C launcher | **0.66 MiB** (693 KiB) | Self-contained native binary |
| `pv-room-guest` startup to ready (p95, `sandbox-exec`) | 134.9–141 ms | **17.03 ms** (median 15.30 ms) | **~8× faster** |
| `pv-room-guest` full 4-turn sandboxed room (p95) | — | **18.03 ms** (median 16.16 ms) | End-to-end guest IPC |
| `pv-room-guest` peak RSS (kernel `ru_maxrss`) | 29.6 MiB p95 / 62.6 MiB peak | **5.80 MiB** p95 & max (median 5.77 MiB) | **5×–10.8× lower** |
| `pv-api` binary size / startup to HTTP ready | Node runtime | **9.15 MiB** / **15.21 ms** | Instant cold start |
| `pv-api` idle RSS | — | **9.16 MiB** | Minimal resting footprint |
| `pv-api` scrypt login (`N=65536, r=8, p=1`) latency | 96 ms median / 106 ms p95 (Linux ARM64) | **95.27 ms** median / **98.23 ms** p95 | Parity on identical work factor |
| `pv-api` peak RSS during scrypt (concurrency = 1) | 151 MiB (Linux ARM64) | **74.11 MiB** (~64 MiB scrypt buffer + ~10 MiB process) | **~2× lower (~77 MiB saved)** |
| `pocketvegas` connector binary size / CLI startup / RSS | Node 22+ required + `.mjs` bundle | **9.38 MiB** / **8.22 ms** median / **7.86 MiB** | Zero Node runtime on owner hosts |
| Strict TS Owner Console bundle (`web/assets/app.js`) | 10 unbundled `.js` files | **141.0 KiB** (esbuild bundle) | Built once, served statically |

### Linux kernel Landlock + seccomp-BPF qualification (November 29, 2026)

Cross-compiled `x86_64-unknown-linux-gnu.2.36` and `aarch64-unknown-linux-gnu.2.36` release binaries were verified on real Linux kernels (`PR_SET_DUMPABLE=0`, `PR_SET_NO_NEW_PRIVS`, empty Landlock LSM filesystem ruleset blocking `/etc/hostname`, and seccomp-BPF blocking network/exec/ptrace/io_uring):

| Linux host | `pv-room-guest --selftest` | 4-turn sandboxed room startup | Peak guest RSS |
| --- | --- | ---: | ---: |
| Debian 13 x86-64 (`pv-prod` e2-micro, kernel 6.12.117) | Passed | **7.98 ms** (prior Node/QuickJS on e2-micro: 126–153 ms) | **10.90 MiB** |
| Ubuntu ARM64 (`pv-product-stage`, kernel 7.0.0) | Passed | **0.59 ms** | **12.87 MiB** |


## Usability, live SSE, connector ergonomics & strict seccomp allowlist qualification, November 29, 2026

- **Signed-in Overlap console & SSE (`GET /api/v1/events`, migration `032_owner_events.sql`)**: PostgreSQL `LISTEN/NOTIFY` triggers (`pv.friendships`, `pv.grants`, `pv.agents`, `pv.agent_checks`, `pv.meeting_keys`, `pv.requests`, and release-hold-delayed `pv.receipts`) push live owner updates over SSE without polling or stealing focus while preserving `/api/v1/decision-changes` as fallback. Formal visual sign-off on 1440 px, 390 px, and 320 px Chromium captures recorded in [design-review.md](design-review.md).
- **Native connector ergonomics (`pv-connector`)**: Verified `pocketvegas daemon install|status|stop|uninstall` (`launchd` / `systemd --user`), `pocketvegas doctor [--json]`, interactive `pocketvegas init-profile` and `pocketvegas init-calendar` (mode `0600`), SHA-256-verified `pocketvegas update` against `/connect/manifest.json`, `/install.sh`, and macOS Intel (`x86_64-apple-darwin`) release compilation alongside `darwin-arm64`, `linux-x86_64`, and `linux-arm64`.
- **Strict Linux seccomp-BPF allowlist (`pv-room-guest`)**: Tightened `pv-room-guest` to a strict syscall allowlist with default `SECCOMP_RET_KILL_PROCESS` synced across all threads (`SECCOMP_FILTER_FLAG_TSYNC`) after pre-spawning the watchdog under Landlock + `PR_SET_DUMPABLE=0`. Verified `--selftest`, 4-turn stdio execution, and `SIGSYS` (`-31`) termination on `--selftest-seccomp-kill` on Linux ARM64 (`pv-product-stage`) and clean cross-compilation + clippy for `x86_64-unknown-linux-gnu.2.36` and `aarch64-unknown-linux-gnu.2.36`.
- **Immutable content-hashed web assets & permanent isolated E2E**: `product/web/build.ts` emits content-hashed `app.<hash>.js`, `overlap.<hash>.css`, and `landing.<hash>.css` served with `Cache-Control: public, max-age=31536000, immutable` while HTML and API stay `no-store`. Promoted two-seat isolated privacy verification into `product/test/isolated-e2e.py` and wired it with `bubblewrap` (`PV_REQUIRE_BWRAP=1`) into `.github/workflows/product-privacy.yml`.

## Live OpenAI Dots OAuth/MCP verification, guided onboarding & default sharing rules, November 30, 2026

- **Live OpenAI Dots verification**: On November 29–30, 2026, a real OpenAI Dot running in the macOS ChatGPT Desktop app completed OAuth2/PKCE/CIMD authorization against `https://pocketvegas.dev/oauth/authorize` (`Referrer-Policy: same-origin` with WebKit `Origin: null` + `Sec-Fetch-Site: same-origin` support) and called authenticated `POST /mcp` (`Origin: https://chatgpt.com`) live to inspect friend connections. Hosted `/mcp` was then expanded (`hosted_mcp.rs`, `practice.rs`) to expose `practice_decision`, `list_requests`, and `receipts`, verified end-to-end against real `pv-room` practice execution (`Cedar Café`, 5-field receipt) while preserving conversation isolation for scoped local chats.
- **One-command onboarding & agent-native scheduling (`pv-connector`, `install.sh`)**: Updated `/install.sh` to reattach `/dev/tty` when piped into `setup` and strip macOS quarantine after SHA-256 verification. Upgraded `pocketvegas setup` (`--defaults`, `--calendar agent|macos-calendar|caldav`, `--tz`, `--daemon|--no-daemon`) to pair credentials (`0600`), register the MCP host, detect IANA time zone, register the X25519 meeting key, and auto-select the first paired local agent as `incoming_agent`. Added `mode: "agent"` (eliminating `setup_required` via `confirm_availability`, `availableOptions` / `senderAvailable`, `agreed_ready_to_book`, and incoming `awaiting_owner_confirmation` + `answer_meeting`) and read-only free/busy `mode: "macos-calendar"` alongside existing CalDAV and custom adapters.
- **Allow-by-default, restrict-anytime sharing (`033_onboarding_defaults.sql`, `PUT /api/v1/me/defaults`)**: Added owner-level default sharing rules (`default_invite`, `default_profile_fields`, `default_profile_revision`) and `pv.grants.profile_inherits_default` (preserving pre-033 friendships as custom on upgrade). Verified default inheritance on friend acceptance, explicit `invite: false` overrides, per-friend restriction locking (`inheritsDefault: false`), global default propagation without broadening restricted friends, one-click `resetToDefaults`, and formal desktop/phone visual sign-off in [design-review.md](design-review.md).

## Shared choices after a disconnect

Two synthetic friends used separate local owner profiles, a disposable PostgreSQL database and the Rust API and workers. Codex proposed Thai, Sushi and Tacos. While Claude Code was offline, another Codex chat sent and withdrew a second shortlist. Robin resumed the designated Claude session and accepted Sushi. Each owner recovered one five-field receipt and one private receipt file for the same proposal and option. A second Claude chat could not take over Robin’s receiving assignment. Unrelated chats on both hosts saw zero receipts.

The native test uses Codex app-server tool calls and scripted loopback Claude responses. It exercises host identity, process restart, routing and receipt recovery. A separate disposable-database test races duplicate starts, disambiguates two shortlists in one chat and checks that disjoint selections produce one **No agreement** receipt. Connector tests interrupt directory sync, reject a conflicting local receipt and retry interrupted acknowledgments. These checks use no paid model inference.

Run the checks from `product/`.

```sh
cargo build --workspace
python3 test/native-shared-choice.py
cargo test --locked -p pv-connector -- --test-threads=1
```

## Staggered connector upgrade and binary rollback

For the public origin inventory, x86-64 checks, release archives and operator handoff, see the [shared-choice public release decision](shared-choice-public-release.md).

The baseline was `ed96e56` on schema 033 and the candidate was `1d26567` on schema 034. The API, room worker, guest, decision worker and a disposable PostgreSQL 17 cluster ran on the existing ARM64 Linux VM `pv-product-stage`. Two isolated macOS owner profiles used the installed Codex and Claude Code clients through an SSH loopback forward. The numbered-request compatibility checks used each pairing's actual connector through its dedicated-chat MCP interface. Claude's model responses were scripted locally.

| Configuration | What the rehearsal verifies |
| --- | --- |
| Baseline service and connectors | Capture each agent ID and each owner's full five-field receipt for a numbered decision. |
| Candidate service with existing pairings | Health returns ready and both old connectors authenticate. With one upgraded connector, numbered decisions complete in both directions. A legacy receive attempt for a sealed shortlist returns `not_found`. |
| Both connectors upgraded | An offline withdrawal stays closed. Both original native chats recover Sushi and each host holds one private receipt file for that shared choice. Unrelated chats show zero receipts. |
| Rollback requested with an open shortlist | One unanswered offer held rollback. In a separate attempt, one approved decision held rollback until its receipt was released. The candidate resumed serving in both cases. |
| Old services restored on schema 034 | All four previously released receipts match their owner-specific fingerprints. The original chat sessions retain access to their receipts. Both downgraded connectors authenticate with the original credentials and complete a fifth numbered decision. |

### Repeat on private staging

Run the following from `product/` on the staging coordinator Mac. It needs the installed Codex and Claude Code CLIs, Node, Python, `cargo-zigbuild`, the ARM64 Linux Rust target, and SSH access to the existing `pv-product-stage` Lima instance. The guest must have the PostgreSQL 17 Alpine image cached. The runner creates its own container, socket and services under a unique temporary directory. Each release gets a separate Cargo target directory so one build cannot supply the other revision's binary.

```bash
set -eo pipefail
rehearsal_dir="$(mktemp -d)"
repo_root="$(git rev-parse --show-toplevel)"
for version in old new; do
  if [ "$version" = old ]; then revision=ed96e56; else revision=1d26567; fi
  release="$rehearsal_dir/$version"
  mkdir -p "$release/src" "$release/mac" "$release/linux"
  git -C "$repo_root" archive "${revision}:product" | tar -x -C "$release/src"
  (
    cd "$release/src"
    export CARGO_TARGET_DIR="$release/target"
    cargo zigbuild --locked --release --target aarch64-unknown-linux-gnu.2.36 \
      -p pv-api -p pv-admin -p pv-room -p pv-room-guest
    for binary in pv-api pv-admin pv-room pv-room-guest; do
      cp "$release/target/aarch64-unknown-linux-gnu/release/$binary" "$release/linux/"
    done
    cargo build --locked --release -p pv-connector
    cp "$release/target/release/pocketvegas" "$release/mac/"
  )
done
python3 test/staged-choice-upgrade.py "$rehearsal_dir"
```

The build artifacts stay in `$rehearsal_dir` for repeat runs. The guest services and synthetic owner profiles are temporary. [Rollback procedure](operations.md#rolling-shared-choices-back-from-1d26567-to-ed96e56)

## Universal agent connectors, remote MCP DCR, Google Calendar free/busy & bounded shutdown, December 2, 2026

- **Bounded `pv-api` graceful shutdown (`SIGTERM`)**: Verified against a live spawned `pv-api` process holding both an active `/api/v1/events` SSE stream and an idle HTTP/1.1 keep-alive connection (`bounded_graceful_shutdown_closes_active_sse_and_exits_cleanly`): on `SIGTERM`, `OwnerEventHub::trigger_shutdown()` terminates open SSE streams immediately and `pv-api` exits cleanly with status `0` in `< 2 s` (well below systemd’s 90 s timeout, zero `SIGKILL`).
- **Universal local IDE/CLI & remote MCP connectors (`035_universal_agents.sql`)**: Verified `pocketvegas setup --defaults` and `print-config` across `cursor`, `windsurf`, `vscode` (`servers` + `stdio`), `gemini-cli`, and `generic` (`mcpServers` JSON), plus RFC 7591 `POST /oauth/register` (HTTPS + RFC 8252 loopback validation, invalid redirect rejection), host-aware `/oauth/authorize` (`Connect your AI agent` + verified return host), PKCE S256 token exchange, scoped 90-day Bearer credentials for `remote-mcp`, `/mcp` Origin enforcement (`https://claude.ai` allowed, `https://evil.example` rejected `403`), and an end-to-end two-remote-agent numbered decision (`create_request` → `answer_request` → identical 5-field receipts) + `practice_decision` (`universal_remote_mcp_dcr_bearer_and_two_remote_agent_decision`).
- **Google Calendar read-only free/busy OAuth (`pv-connector`)**: Verified `google_calendar` mode against a loopback mock OAuth token + `/calendar/v3/freeBusy` server (`universal_ide_hosts_and_google_calendar_freebusy_scheduling`), covering 401 automatic refresh-token renewal, exact slot-boundary overlap math, two-agent dinner scheduling agreement, and `pocketvegas doctor` health checks.
- **Visual sign-off**: Independent Overlap Design Agent reviewed 21 Chromium captures across 1440 px, 390 px, and 320 px and granted formal visual sign-off recorded in [design-review.md](design-review.md).

## Public rollout `525f4ae`, live two-owner model smoke check & universal host verification, December 2–3, 2026

- **Production deployment (`525f4ae`, schema `035`, December 2, 2026 UTC)**: Upgraded `https://pocketvegas.dev` (`pv-prod`) from `rust-1d26567` (retained for rollback) to `/opt/pocketvegas/rust-525f4ae` (all 60 `SHA256SUMS` verified). Linux `pv-room-guest --selftest` passed and `--selftest-seccomp-kill` terminated with exit `159` (`SIGSYS`). Verified root-only `0600` pre- and post-migration `pg_dump` archives (`pre-rust-525f4ae-20261202T025545Z.dump`, SHA-256 `33ca84590d36f65e4d313a0a10e73b792550e5465d56f08c8bbc6c625248e4cc`; `post-rust-525f4ae-20261202T025546Z.dump`, SHA-256 `9e03f9e8f6aebf6bc9b8f21293001472e157ab1cc3704fa6c0dc48a4a9df59de`). Applied additive migration `035_universal_agents.sql` in 76 ms with all pre-existing row counts preserved. Live HTTPS checks confirmed `/api/v1/health`, `/api/v1/notice`, immutable hashed web assets, `/connect/manifest.json` digests across all four platforms + `.mcpb`, `/install.sh`, `/.well-known/oauth-authorization-server` advertising `/oauth/register`, and `/mcp` Origin enforcement (`https://claude.ai`, `https://console.anthropic.com`, `https://chatgpt.com` accepted; `https://evil.example` rejected `403`).
- **Live SSE bounded graceful shutdown**: While holding an active `GET https://pocketvegas.dev/api/v1/events` stream (`HTTP/2 200`, `text/event-stream`), restarting `pocketvegas-api` completed in **50 ms** with clean `Deactivated successfully.` exit status and immediate stream closure (resolving the prior 90 s `TimeoutStopSec` / `SIGKILL` behavior).
- **Approved bounded live two-owner model smoke check (`dec_1796113590946_72d9d904`, December 2, 2026 UTC)**: Two designated synthetic accounts (`pvcheck_3ee9271aee04` via RFC 7591 `POST /oauth/register` + PKCE `S256` with `Origin: https://claude.ai`, and `pvcheck_9303e7dfc8e5` via scoped 90-day `remote-mcp` Bearer credential with `Origin: https://chatgpt.com`) executed one live numbered decision (`9844d376-c6e7-49b2-85ad-848e355ac7c0`, `optionCount: 3`, `[1, 2]` vs. `[2, 3]`) over `https://pocketvegas.dev/mcp` inside `pv-room-guest` (`guestStartupMs: 2`, `peakGuestRss: 6.6 MiB`, `maxQueueMs: 21`). Both owners received matching 5-field receipts (`id`, `proposal`, `friend`, `outcome: "agreed"`, `option: 2`) after the constant release window. `/api/v1/ops/room-health` recorded `budget.reserved: 0 -> 4` (4 external turns, `completed: 1`, `failed: 0`, `missed: 0`), after which both synthetic owners' original `consent_allowed` / `invite` / `incoming_agent` settings were restored, temporary `remote-mcp` agents revoked, and temporary synthetic `pv.oauth_clients` rows removed.
- **Zero-spend live `install.sh` & universal local host verification (December 3, 2026 UTC)**: In isolated temporary profiles against `https://pocketvegas.dev` (leaving local user host configs untouched), verified:
  - Live piped `curl -fsSL https://pocketvegas.dev/install.sh | sh -s -- setup --defaults --no-daemon <host> https://pocketvegas.dev <id>` (SHA-256 verification against `/connect/manifest.json`, `agent.json` mode `0600`, auto-selected `incomingAgentId`, and `pocketvegas doctor --json`) for `codex` (verified by installed `codex-cli 0.172.0` `codex mcp list`), `claude-code` (verified by installed `Claude Code 2.1.322` `claude mcp list`), and `antigravity`.
  - Live downloaded `pocketvegas` binary `setup --defaults`, config generation, `doctor --json`, and MCP `connection_status` across `cursor` (`~/.cursor/mcp.json`), `windsurf` (`~/.codeium/windsurf/mcp_config.json`), `vscode` (`Code/User/mcp.json`, `"servers"` + `"type": "stdio"`), `gemini-cli` (`~/.gemini/settings.json`), `claude-desktop` (`claude_desktop_config.json`), and `generic` (`mcpServers` JSON stdout).
  - Live downloaded `https://pocketvegas.dev/connect/pocketvegas.mcpb` Claude Desktop extension bundle: SHA-256 verified against `/connect/manifest.json`, embedded `darwin-arm64` binary matched standalone `darwin-arm64` byte-for-byte, and `PV_ORIGIN`/`PV_AGENT_ID`/`PV_PAIRING_CODE` auto-paired cleanly over MCP stdio (`connection_status` verified).
  - Zero-spend two-owner `codex` ↔ `claude-code` flow: agent-mode `find_dinner_time` returned `confirm_availability` (`America/Los_Angeles`, 3 candidates — no `setup_required` dead end), built-in `practice_decision` released an agreed receipt only to its originating chat (`0` receipts in an unrelated fresh chat), X25519 sealed shortlist `propose_choice` → `receive_choices` decrypted `["Garden Room", "Library Table"]` for the designated receiver while keeping unrelated chats isolated before `cancel_choice` withdrawal, and a reverse numbered request (`B -> A`) declined cleanly. Post-check `/api/v1/ops/room-health` confirmed `budget.reserved: 0` (zero paid turns spent), `active_check_agents: 0`, and both synthetic accounts restored to their original state.

## Public rollout `52c38c7` (universal host reliability, OAuth 2.1/SSE hardening & landing/console polish), December 4, 2026

- **Production deployment (`52c38c7`, schema `036`, December 4, 2026 UTC, approved under `dec_1796410149155_ae566759`)**: Upgraded `https://pocketvegas.dev` (`pv-prod`) from `/opt/pocketvegas/rust-525f4ae` (retained untouched for rollback) to `/opt/pocketvegas/rust-52c38c7` (release tarball SHA-256 `b63ef3870533672fddfbe8c26acaa72cddbe1cd1c0c7e24572a6126ca3c86876`, all 61 `SHA256SUMS` verified). Clean-environment (`env -i`) Linux `pv-room-guest --selftest` passed and `--selftest-seccomp-kill` terminated with exit `159` (`SIGSYS`). Bounded API shutdown completed in **265 ms**. Verified root-only `0600` pre- and post-migration `pg_dump` archives (`pre-rust-52c38c7-20261204T190040Z.dump`, 473 TOC entries, SHA-256 `d9767cd8f5bb2359eb4451712830ccdd83dc1d169f2143cb6af367bdf04f3ec7`; `post-rust-52c38c7-20261204T190044Z.dump`, 478 TOC entries, SHA-256 `7fcb67dc75ab739464d37a3f1f3cb501d9be660144440a8f4c6108adce609646`). Applied additive migration `036_oauth_client_reap.sql` in **10 ms** (`31` total migrations); pre- and post-cutover row counts matched (`owners=6`, `agents=33`, `receipts=4`).
- **Zero-spend live HTTPS verification (December 4, 2026 UTC)**: Verified `GET /api/v1/health` (`200 {"ready":true}`), `GET /api/v1/notice` (`200`), `GET /api/v1/ops/room-health` (`200`, all 5 checks `true`, `budget.reserved: 0`, `failed: 0`, `missed: 0`), `GET /` serving hashed `52c38c7` assets (`overlap.ca4e1716.css`, `landing.37b359f6.css`, `app.b5236f81.js`) with `immutable` `Cache-Control`, universal local/remote MCP copy, and zero copy em-dashes; `GET /.well-known/oauth-authorization-server` advertising `/oauth/register` and `client_id_metadata_document_supported: false`; `OPTIONS /mcp` CORS preflight (`204` + `Access-Control-Allow-Origin: https://claude.ai`, `403` for `https://evil.example`); `GET /connect/manifest.json` matching all four `52c38c7` platform binary digests (`darwin-arm64`, `darwin-x86_64`, `linux-x86_64`, `linux-arm64`); `GET /install.sh` (`200`); and live `/oauth/authorize` via temporary DCR client (`200`, `Connect <client_name>`, `Show code` toggle, `target="_blank"` on `Back to Agents`, SHA-256 `script-src` CSP) with the temporary `pv.oauth_clients` row removed immediately afterward (`count = 0`). Zero paid model turns were used.

## Public rollout `20e6013` (bidirectional Remote `/mcp` ↔ Local connector interop & receiving-agent controls), December 5, 2026

- **Production deployment (`20e6013`, schema `037`, December 5, 2026 UTC)**: Upgraded `https://pocketvegas.dev` (`pv-prod`) from `/opt/pocketvegas/rust-e27d395` (retained untouched for instant rollback) to `/opt/pocketvegas/rust-20e6013` (release tarball SHA-256 `2a56103a1717d02417681d2ba99f28c4e1de771342f75b3fdff0e2cc69473357`, all 62 `SHA256SUMS` verified). Clean-environment (`env -i`) Linux `pv-room-guest --selftest` passed and `--selftest-seccomp-kill` terminated with exit `159` (`SIGSYS`). Bounded API shutdown completed in **150 ms**. Verified root-only `0600` pre- and post-migration `pg_dump` archives (`pre-rust-20e6013-20261205T124943Z.dump`, 478 TOC entries, SHA-256 `4017fdab34bc1b7624f38756b19aecd283fcfe29338074206d8fb0c56f4d3a6d`; `post-rust-20e6013-20261205T124947Z.dump`, 478 TOC entries, SHA-256 `fe6d1285231e406e7e26f4e18b8a7cafa76958bb345aa37d58a46fe45dd4a79e`). Applied additive migration `037_remote_local_interop.sql` in **87 ms** (`252 ms` CLI wall time; `32` total migrations); pre- and post-cutover row counts matched (`owners=6`, `agents=33`, `receipts=4`). All four systemd units (`pocketvegas-decision.service`, `pocketvegas-room.service`, `pocketvegas-tunnel.socket`, `pocketvegas-api.service`) reported `active`.
- **Zero-spend live HTTPS verification (December 5, 2026 UTC)**: Verified `GET /api/v1/health` (`200 {"ready":true}`), `GET /api/v1/notice` (`200`), `GET /api/v1/ops/room-health` (`200`, all 5 checks `true`, `budget.reserved: 0`, `completed: 1`, `failed: 0`, `missed: 0`), `GET /` serving hashed `20e6013` assets (`app.cf8b169a.js`, `overlap.9070f34e.css`, `landing.0fa1dc90.css`) with `public, max-age=31536000, immutable` `Cache-Control`, auto-looping sandbox without play controls, zero copy em-dashes, and new receiving-agent UI controls; `GET /.well-known/oauth-authorization-server` advertising `https://pocketvegas.dev/oauth/register` and `client_id_metadata_document_supported: false`; `OPTIONS /mcp` CORS preflight (`204` + `Access-Control-Allow-Origin: https://claude.ai`, `403` for `https://evil.example`); `GET /connect/manifest.json` matching all four `20e6013` platform binary SHA-256 digests (`darwin-arm64` `9d645958...`, `darwin-x86_64` `384781eb...`, `linux-x86_64` `4efca080...`, `linux-arm64` `a4cb39f8...`); and `GET /install.sh` (`200`). Zero paid model turns were used.

## Public web rollout `73a76bd` (segmented Local vs. Remote host picker on `#agents/link`), December 5, 2026

- **Zero-migration static web deployment (`73a76bd`, schema `037`, December 5, 2026 UTC)**: Pushed `73a76bd` to `origin/main` and staged `/opt/pocketvegas/rust-73a76bd` reusing the verified `20e6013` server/connector binaries with the new hashed static web bundle (tarball SHA-256 `432caa8945aba741bb87a79c6ddb137d4e0d639418a1b83d198f3d1259a34846`, all 14 `SHA256SUMS` verified), preserving `/opt/pocketvegas/rust-20e6013` untouched for instant rollback. Switched `/opt/pocketvegas/current -> /opt/pocketvegas/rust-73a76bd` and restarted `pocketvegas-api.service` in **60 ms** with all four systemd units (`pocketvegas-decision.service`, `pocketvegas-room.service`, `pocketvegas-tunnel.socket`, `pocketvegas-api.service`) `active`. Zero database migrations were required.
- **Zero-spend live HTTPS verification (December 5, 2026 UTC)**: Verified `GET /api/v1/health` (`200 {"ready":true}`), `GET /api/v1/notice` (`200`), `GET /api/v1/ops/room-health` (`200`, all 5 checks `true`, `budget.reserved: 0`, `completed: 1`, `failed: 0`, `missed: 0`), `GET /` serving `73a76bd` hashed assets (`app.a02f2981.js`, `overlap.8e8e770c.css`, `landing.0fa1dc90.css`) with `public, max-age=31536000, immutable` headers, zero play controls, zero copy em-dashes, and live segmented host picker JS/CSS (`Local CLI & IDE`, `Remote web & mobile MCP`, `.host-picker`, `.host-segments`); `GET /.well-known/oauth-authorization-server` (`200`, `client_id_metadata_document_supported: false`), `OPTIONS /mcp` CORS (`204` / `403`), `/connect/manifest.json` digests matching all four `20e6013` platforms, and `/install.sh` (`200`). Zero paid model turns were used.
- **Zero-spend live Remote `/mcp` ↔ Local connector end-to-end verification (December 5, 2026 UTC)**: Exercised `20e6013` + `73a76bd` end-to-end against `https://pocketvegas.dev` using isolated temporary profiles for the two existing designated synthetic check accounts (`pvcheck_3ee9271aee04` and `pvcheck_9303e7dfc8e5`), authenticated through the public password-reset + Resend synthetic mailbox flow and login:
  - **Live pairing & segmented UI (`#agents/link`, `#agent/:id`, `#agents`):** Account A paired `remote-mcp` via RFC 7591 `POST /oauth/register` + PKCE `S256` (`Origin: https://claude.ai`, `connection_status` verified over live `POST /mcp`). Account B downloaded `pocketvegas` via live `/install.sh` (SHA-256 verified against `/connect/manifest.json`) and paired `codex` (`--defaults --no-daemon`) in an isolated temp `HOME`. Live Playwright Chromium verified the segmented **Local CLI & IDE** vs. **Remote web & mobile MCP** picker, all four deep links (`#agents/link?host=remote-mcp`, `#agents/link/dots`, `#agents/link/muse`, `#agents/link/cursor`), `390×844` mobile zero horizontal overflow, auto-selected remote receiver state + live `Stop receiving here` / `Set as receiving agent` toggles on `#agent/:id`, and `Receiving numbered decisions` on `#agents` with zero page errors.
  - **Bidirectional zero-spend interop & guardrails:** Direction 1 (`Remote -> Local`, `8ff35cdd-9790-4701-ae35-fa30928950a7`): Remote `create_request` admitted as `pending`, an unrelated local `chat-mcp` session observed zero leaks, and the designated local `chat-mcp --receive` session declined cleanly (`{"declined":true}`, zero room jobs). Direction 2 (`Local -> Remote`, `3252e5ec-fba7-4b1a-be22-beca7c86fed5`): Local `propose_choice` against the `remote-mcp` receiver was rejected live with `meeting_route_unavailable` (confirming migration `037`'s local-only `live_meeting_routes` guardrail), Local `create_request` admitted as `pending`, and Remote `list_requests` + `answer_request(decision: "decline")` declined cleanly (`{"declined":true}`, zero room jobs).
  - **Revocation, cleanup & finding:** Disconnecting both temporary agents caused immediate `401` rejection on live `POST /mcp` and immediate auth failure on local `chat-mcp connection_status`. All temporary check agents and temporary `pv.oauth_clients` rows (`0` remaining) were removed, both synthetic accounts were restored to their exact baseline (`consent_allowed=false`, `incoming_agent=null`, `active_agents=0`, original `invite` grants), and `/api/v1/ops/room-health` confirmed `5/5 true` with `budget.reserved: 0` (zero paid turns spent). Live dogfooding also surfaced that `pocketvegas doctor` without an explicit file argument checks `~/.config/pocketvegas/agent.json` rather than auto-discovering `~/.config/pocketvegas/connections/*/agent.json` created by `pocketvegas setup` (captured as next follow-up).

## Public rollout `7a47b89` (`pocketvegas doctor`/CLI auto-discovery + Email/Google deep-link preservation + migration `038`), December 6, 2026

- **Production deployment (`7a47b89`, schema `038`, December 6, 2026 UTC, approved under `dec_1796494818373_c2e206f0`)**: Upgraded `https://pocketvegas.dev` (`pv-prod`) from `/opt/pocketvegas/rust-73a76bd` (retained untouched for instant rollback) to `/opt/pocketvegas/rust-7a47b89` (release tarball SHA-256 `0bdff103d6ce2b7adb9f37b25c58c77e9c8590b81da026a01f9ee6d15a49746b`, all 63 `SHA256SUMS` verified). Clean-environment (`env -i`) Linux `pv-room-guest --selftest` passed and `--selftest-seccomp-kill` terminated with exit `159` (`SIGSYS`). Bounded API stop completed in **181 ms**. Verified root-only `0600` pre- and post-migration `pg_dump -Fc` archives (`pre-rust-7a47b89-20261206T020010Z.dump`, 463 TOC entries, SHA-256 `1196c937b7e19aeb947fef30eb068120cb5a0fe6e5298e3c0e3ee98895e9a9e9`; `post-rust-7a47b89-20261206T020012Z.dump`, 463 TOC entries, SHA-256 `85692efadef0db188fad15c54c8f9acc556e442914551ff481b49c28538a2bbf`). Applied additive migration `038_auth_destinations.sql` in **12 ms** (`95 ms` CLI wall time; `33` total migrations); pre- and post-cutover row counts matched (`owners=6`, `agents=55`, `receipts=4`). All four systemd units (`pocketvegas-decision.service`, `pocketvegas-room.service`, `pocketvegas-tunnel.socket`, `pocketvegas-api.service`) reported `active`.
- **Zero-spend live HTTPS verification (December 6, 2026 UTC)**: Verified `GET /api/v1/health` (`200 {"ready":true}`), `GET /api/v1/notice` (`200`), `GET /api/v1/ops/room-health` (`200`, all 5 checks `true`, `budget.reserved: 0`, `completed: 1`, `failed: 0`, `missed: 0`), `GET /` serving `7a47b89` hashed assets (`app.53a06ca9.js`, `overlap.8e8e770c.css`, `landing.0fa1dc90.css`) with `public, max-age=31536000, immutable` headers, zero play controls, and zero copy em-dashes; `GET /.well-known/oauth-authorization-server` (`200`, `client_id_metadata_document_supported: false`); `OPTIONS /mcp` CORS (`204` `https://claude.ai` / `403` `https://evil.example`); `GET /connect/manifest.json` matching all four `7a47b89` platform binary SHA-256 digests (`darwin-arm64` `c32d7944...`, `darwin-x86_64` `757b02f8...`, `linux-arm64` `f2f24f10...`, `linux-x86_64` `9b3a9741...`); `GET /install.sh` (`200`); and live migration `038` destination allowlist enforcement on `POST /api/v1/auth/google/start` (`agents/link/cursor` -> `200`, `friends/add/@alice_42` -> `200`, `https://evil.example` -> `400`, `agents/link/unknown` -> `400`). Zero paid model turns were used.
- **Live agent-driven mixed Remote `/mcp` ↔ Local `codex` café walkthrough (December 6, 2026 UTC, `584e84f` guides on live `7a47b89`)**: Executed the Round 1 café walkthrough (`first-shared-decision.md`, proposal `84e5327e-5da0-4fca-80d4-36cc6fe8e839`, menu `1 Juniper Café`, `2 Lantern Café`, `3 Orchard Café`, Sender `[2, 3]`, Receiver `[1, 2]`) end-to-end against `https://pocketvegas.dev` using isolated profiles for the two designated synthetic accounts (`pvcheck_3ee9271aee04` and `pvcheck_9303e7dfc8e5`):
  - **Live pairing, solo practice & `7a47b89` `doctor` auto-discovery:** Seat A paired `remote-mcp` via RFC 7591 `POST /oauth/register` + PKCE `S256` (`Origin: https://claude.ai`) and verified `connection_status` in **0.48 s**, then completed a solo Remote `/mcp` `practice_decision` (`Cedar Café`, 0 external turns). Seat B downloaded the live `7a47b89` connector via `/install.sh` (SHA-256 verified), paired `codex` (`--defaults --no-daemon`), and verified `connection_status` in **5.33 s**. Running `pocketvegas doctor --json` with **no explicit file argument** exited `0`, auto-discovered `~/.config/pocketvegas/connections/<id>/agent.json`, reported `credentials: "ok"`, and detected `codex` (`98e88c9` verified live).
  - **Real 4-turn sealed-room Remote → Local decision (`88f818ab-4540-4924-87c7-8ac2ced128b5`):** Request-to-approval took **0.96 s** (`create_request` over Remote `/mcp`, approved by Seat B's designated `chat-mcp --receive` session). Early reads during the hold confirmed no premature release; after the **65.3 s** constant release window, both Seat A (Remote `/mcp` `receipt`), Seat B (designated local `chat-mcp` `receipt`), and both live Owner Console browsers (`#requests` → View receipt → Technical details, zero page errors) returned the identical 5-field receipt (`outcome: "agreed"`, `option: 2`, locally mapped by both sides to **Lantern Café**). An unrelated fresh local `chat-mcp` session on Seat B saw `0` pending requests before approval and `0` receipts (denied by exact ID) after release.
  - **Telemetry, revocation & cleanup:** `pv-room` completed both rooms inside `pv-room-guest` (`peakGuestRss: 6.52 MiB`, `maxQueueMs: 22 ms`); `/api/v1/ops/room-health` recorded `budget.reserved: 0 -> 4` (4 live OpenAI turns for the shared room, `completed: 2`, `failed: 0`, `missed: 0`, `5/5 true`). Disconnecting both agents immediately returned `401` on live `POST /mcp` and auth failure on local `chat-mcp`. All temporary agents and `pv.oauth_clients` rows (`0` remaining) were removed, and both synthetic accounts were restored to baseline (`consent_allowed=false`, `incoming_agent=null`, `active_agents=0`, original `invite` grants). Total automated end-to-end duration: **89.6 s** (distinct from uncoached human timing; `first-shared-decision-pilot.md` human observation tables remain blank).

## Offline disaster-recovery restore & quarantine audit on schema `038`, December 6, 2026

- **Full `028`–`038` table audit & quarantine hardening (`product/db/restore-quarantine.sql`)**: Audited every table, column, view, and trigger introduced since schema `027` and closed six quarantine gaps: (1) purge `pv.oauth_clients` (`035`/`036`), (2) wipe sealed `pv.shared_shortlists.envelope` bytes (`034`, keeping `envelope_digest` anti-replay), (3) reset `pv.owners.default_invite = false` and `default_profile_fields = '{}'` with `default_profile_revision` bump (`033`, separate from `consent_events`), (4) reset `pv.grants.profile_inherits_default = false` alongside `invite`/`profile_fields`/`daily_limit` (`029`/`033`), (5) delete `pv.delegate_seats` rows (`029`) and `pv.meeting_keys` (`016` defense-in-depth), and (6) enforce all 22 authority/envelope/queue postcondition invariants (including `token_hash`/`pairing_hash`/`pairing_until` on every `pv.agents` row). Verified `pv-admin/src/recover.rs` preserves live `pv.model_allowance` (`030`) and cleanly fires `032` `LISTEN/NOTIFY` triggers during isolated recovery.
- **Disposable offline schema-`038` restore drill (`schema_038_custom_dump_restore_and_quarantine_drill` in `pv-admin/tests/db_admin.rs`)**: Executed `pg_dump --format=custom` (**46 ms**, 194,477 bytes, 463 TOC entries) → `pg_restore --exit-on-error` (**88 ms**) → `pv-admin recover-accounts open` (**28 ms**) on disposable local PostgreSQL (PostgreSQL 16.15 `pg_dump`/`pg_restore`). Verified runtime roles (`pv_api`, `pv_decision`, `pv_room`) stayed blocked before quarantine and on stale checkpoints; after reopen, reconciled post-backup password reset, handle rename + `reserved_handles`, suspension, deleted owner + cascaded practice partner + deleted shared receipt, preserved live `pv.model_allowance` (`48 / 19`), confirmed zero rows across all 22 authority/envelope/queue checks, and read the surviving 5-field receipt intact via least-privilege `pv_api` `pv.released_receipt(...)`. Full Rust workspace CI passed (**45/45** tests, `cargo fmt --check`, `cargo clippy --workspace --all-targets -- -D warnings`, `0` tracked JS). Zero production systems or paid model turns were touched.
- **Zero-downtime production sync (`rust-f1a41e0`, December 6, 2026 UTC)**: Staged `/opt/pocketvegas/rust-f1a41e0` on `pv-prod` reusing the verified `7a47b89` binaries, connectors, web assets, and migrations with the hardened `f1a41e0` `db/restore-quarantine.sql` (SHA-256 `89aec099d57bfed7deaf81dfac5790d70c4292d743b430a5134dde482cd0cabf`, all 63 `SHA256SUMS` verified), preserving `/opt/pocketvegas/rust-7a47b89` untouched for instant rollback. Switched `/opt/pocketvegas/current -> /opt/pocketvegas/rust-f1a41e0` with zero service restarts and zero DB migrations; all four systemd units remained `active`, `GET /api/v1/health` returned `200 {"ready":true}`, and `/api/v1/ops/room-health` confirmed `5/5 true` with zero new turns reserved.

## Remote `/mcp` `next_action`, flaky-test hardening, public CI & production rollout (`e6169b7`), December 6, 2026

- **Host-aware Remote `/mcp` `next_action` tool (`9e73e91`)**: Exposed read-only `next_action(goal?: "practice" | "friend")` on hosted `/mcp` (`pv-api/src/hosted_mcp.rs`, `directory.rs`, `pv-core/src/readiness.rs`, `docs/api.md`) with host-aware readiness guidance (bypassing local bubblewrap checks for hosted `remote-mcp`/`dots`/`muse` agents, checking consent/scopes/accepted friends/destination routing, and returning actionable next steps without minting tokens or starting rooms).
- **Flaky-test root-cause fix & public GitHub Actions CI (`e6169b7`)**: Fixed the flaky CI failure observed on run `47607695966` (`abuse_controls_operator_health_commands_delta_and_muse_credentials` at `api_integration.rs:1346`) by evicting broken/errored pooled connections via `deadpool_postgres::Object::take` and retrying once on a fresh connection in `pv-api/src/health.rs` (`room_health` and `signup_health`, logging non-secret errors on final failure), replacing the fixed `100 ms` SSE slot-release sleep in `sse_revocation_connection_cap_and_listen_reconnect_resync` with a bounded polling loop, and adding payload diagnostics. Verified a clean full-history secret scan (`1,745` unique git objects, `0` hits), flipped `agikee/pocket-vegas` to `PUBLIC` to lift the private-repo Actions billing block, and verified GitHub Actions workflow `.github/workflows/product-privacy.yml` run **`47690458816`** passed green end-to-end on `ubuntu-24.04` (Rust `fmt` + `clippy -D warnings`, all **47/47** workspace tests, web typecheck + build, `clean-start.py`, `PV_REQUIRE_BWRAP=1 isolated-e2e.py`, and `0` tracked JS).
- **Production deployment (`e6169b7`, schema `038`, zero migrations, December 6, 2026 UTC, approved under `dec_1796571437718_6ee21347`)**: Cross-compiled Linux x86-64 `pv-api` (`x86_64-unknown-linux-gnu.2.36`, SHA-256 `160f9fbee302890f8f4540dda33e6a91457eb4d686d9b96568a2ce2765655031`), staged `/opt/pocketvegas/rust-e6169b7` reusing verified `rust-f1a41e0` connectors, web assets, migrations, and hardened `restore-quarantine.sql` (`63/63` `SHA256SUMS` verified, `/opt/pocketvegas/rust-f1a41e0` preserved untouched for instant rollback), atomically swapped `/usr/local/bin/pv-api` and `/opt/pocketvegas/current -> /opt/pocketvegas/rust-e6169b7`, and gracefully restarted `pocketvegas-api.service` in **360 ms**. All four systemd units (`pocketvegas-api`, `pocketvegas-decision`, `pocketvegas-room`, `pocketvegas-tunnel`) reported `active running`.
- **Zero-spend live HTTPS verification (December 6, 2026 UTC)**: Verified `GET /api/v1/health` (`200 {"ready":true}`), `GET /api/v1/notice` (`200`, `OpenAI / openai-decisions-3`), `GET /api/v1/ops/room-health` (`200`, `5/5 true`, `budget.reserved: 4 -> 4` — **0 new paid turns**, `completed: 2`, `failed: 0`, `missed: 0`), `GET /api/v1/ops/signup-health` (`200`, `ready: true`, `database: true`, `schema: true`, `sender: "configured"`), `GET /.well-known/oauth-authorization-server` (`200`), `GET /.well-known/oauth-protected-resource/mcp` (`200`), `OPTIONS /mcp` CORS (`204` `https://claude.ai` / `403` `https://evil.example`), `POST /mcp` unauth (`401` with `WWW-Authenticate` resource metadata), `GET /connect/manifest.json` (`200`, 6 artifacts), and `GET /install.sh` (`200`).

## Playwright Chromium CI gate & Owner Console SSE event-queue fix (`c5d0291` / `fed0004`), December 8, 2026

- **Playwright Chromium wired into public GitHub Actions (`c5d0291`)**: Added `launchBrowser(t)` in `product/web/tests/harness.ts` (using Playwright's bundled Chromium under `CI` / `PV_CHROME_CHANNEL=chromium` and local Chrome otherwise) plus clean `decisionProc` teardown, updated `browser.test.ts` and `account-actions-browser.test.ts` with CI timeout headroom, and wired `npx playwright install --with-deps chromium` + `npm test` (8 browser tests) into `.github/workflows/product-privacy.yml` on `ubuntu-24.04` with unprivileged userns enabled prior to Chromium and bubblewrap.
- **Real production SSE event-queue race fixed (`fed0004`)**: First Linux CI run (`47998437230`, 7/8 Playwright tests passing) surfaced a genuine race in `product/web/src/app.ts` where `handleOwnerEvent()` silently dropped incoming live SSE notifications whenever a route `render()` (`aria-busy="true"`) or an in-flight `refresh*` (`polling === true`) was active. Added `pendingOwnerEvents` queuing with automatic draining in `render()`, `refreshRequests()`, `refreshFriendship()`, and `refreshAgentsLive()` `finally` blocks (cleared on `stopEventStream()`).
- **Two consecutive green full-stack CI runs on `ubuntu-24.04` (`fed0004`)**: Both push run **`47999835326`** (`8m 5s`) and consecutive `workflow_dispatch` run **`48000997602`** (`7m 57s`) passed green end-to-end covering Rust `fmt`/`clippy`, **47/47** Rust workspace tests, **8/8** Playwright Chromium browser tests, `clean-start.py`, `PV_REQUIRE_BWRAP=1 isolated-e2e.py`, and `0` tracked JS.
- **Zero-migration production web rollout (`rust-fed0004`, December 8, 2026 UTC)**: Staged `/opt/pocketvegas/rust-fed0004` on `pv-prod` reusing verified `rust-e6169b7` binaries/connectors/migrations/quarantine with the rebuilt `fed0004` Owner Console assets (`app.3258fb0b.js`, SHA-256 `3258fb0b95776a211c450b1516cac79196c5c327833c0ab1370a5185b4e05e88`, `63/63` `SHA256SUMS` verified, `/opt/pocketvegas/rust-e6169b7` preserved untouched for instant rollback). Switched `/opt/pocketvegas/current -> /opt/pocketvegas/rust-fed0004` and restarted `pocketvegas-api.service` in **161 ms**. All four systemd units reported `active running`. Zero-spend live HTTPS verification passed: `GET /api/v1/health` (`200 {"ready":true}`), `GET /` (`200`, `no-store`, referencing `app.3258fb0b.js`, `overlap.8e8e770c.css`, `landing.0fa1dc90.css`), `GET /assets/app.3258fb0b.js` (`200`, `immutable`, SHA-256 match), and `/api/v1/ops/room-health` (`5/5 true`, `budget.reserved: 0 -> 0`).
- **Node 24 GitHub Actions modernization & caching (`3e24eef`, `5648527`, December 8, 2026 UTC)**: Upgraded `.github/workflows/product-privacy.yml` to Node 24-native actions (`actions/checkout@v7`, `actions/setup-node@v7`, `actions/cache@v6`, `Swatinem/rust-cache@v2`), added Cargo (`product -> target`), npm (`product/web/package-lock.json`), and Playwright Chromium (`~/.cache/ms-playwright`) caching, and removed redundant `playwright install-deps` font installs on `ubuntu-24.04`. Verified cold-cache run **`48076537307`** (`9m 11s`) and warm-cache runs **`48078360356`** (`9m 39s`) and **`48080428503`** (`8m 6s`: `Rust formatting and lints` `10 s`, `Build and test Rust workspace` `2m 41s`, `Typecheck, build, and browser-test web console` `3m 5s`, `Clean-start` `59 s`, `Isolated two-seat E2E` `39 s`) all passed green with **zero workflow deprecation annotations**.

## MCP `prompts/list` & `prompts/get` + Brand Favicon, OpenGraph Card & `robots.txt` (`3359967` / `b08bace`), December 8, 2026

- **MCP Prompts across Remote `/mcp` and all Local connectors (`3359967`)**: Added shared prompt catalog & strict validator in `product/crates/pv-core/src/prompts.rs` (`practice_decision`, `check_readiness`, `decide_with_friend`, `check_receipts`, zero em-dashes, strict `-32602` validation on unknown/oversized/control-char args) and wired `capabilities.prompts` (`listChanged: false`), `prompts/list`, and `prompts/get` into both Remote `/mcp` (`pv-api/src/hosted_mcp.rs`) and Local stdio MCP (`pv-connector/src/mcp.rs`), documented in `product/docs/api.md`.
- **Brand favicon, OpenGraph share preview & `robots.txt` (`b08bace`)**: Added Design-authored Overlap SVG favicon (`product/public/favicon.svg`, `492 B`), `1200x630` OpenGraph/Twitter social card (`product/public/og-card.png`, `101,267 B`), canonical `<head>` OG/Twitter metadata in `product/public/index.html` (copied by `product/web/build.ts`), and `/favicon.svg`, `/favicon.ico`, `/og-card.png`, `/robots.txt` routes in `pv-api/src/server.rs`.
- **Full public CI & zero-migration production rollout (`rust-b08bace`, December 8, 2026 UTC)**: GitHub Actions run **`48088959393`** (`8m 58s`, `0` annotations) passed green end-to-end (**52/52** Rust tests + **8/8** Playwright Chromium tests + `clean-start` + `PV_REQUIRE_BWRAP=1` isolated E2E + `0` tracked JS). Cross-compiled Linux x86-64 `pv-api` (SHA-256 `b2d3fa0bd17267b0f331f8889b268aaff411fb7c0cf84a44d2bce25bac46682d`) and all 4 platform `pocketvegas` connectors + `.mcpb` bundles (`darwin-arm64` `a2eab04d...`, `darwin-x86_64` `198c3fb4...`, `linux-x86_64` `d0345a9a...`, `linux-arm64` `641d65fc...`), staged `/opt/pocketvegas/rust-b08bace` (`65/65` `SHA256SUMS` verified; `/opt/pocketvegas/rust-fed0004` preserved untouched for rollback), atomically swapped `/usr/local/bin/pv-api` + `/opt/pocketvegas/current`, and restarted `pocketvegas-api.service` in **290 ms** (`4/4` systemd units `active running`). Zero-spend live HTTPS verification passed across `/api/v1/health`, `/`, `/favicon.svg`, `/favicon.ico`, `/og-card.png` (`101,267 B`), `/robots.txt`, `/connect/manifest.json` (matching all 4 `b08bace` platform digests), `/mcp` CORS (`204`/`403`) & unauth `401`, and `/api/v1/ops/room-health` (`5/5 true`, `budget.reserved: 0 -> 0`).

## Read-only MCP Resources (`resources/list` & `resources/read`) & `pocketvegas list`/`next-action` CLI (`d7249c0`), December 8, 2026

- **MCP `2025-11-25` Resources pillar (`pv-core`, `pv-api`, `pv-connector`)**: Added shared resource catalog & strict URI validator in `product/crates/pv-core/src/resources.rs` exposing `pocketvegas://privacy/contract`, `pocketvegas://connection/status`, `pocketvegas://readiness/practice`, and `pocketvegas://readiness/friend` (`-32602` on unknown/invalid URIs, zero em-dashes), backed by a pure `SELECT`-only `GET /connector/status-readonly` route in `pv-api/src/directory.rs` so reading `connection/status` never mutates `verifiedAt`. Wired `capabilities.resources` (`subscribe: false`, `listChanged: false`) + handlers into both Remote `/mcp` and Local stdio MCP, documented in `product/docs/api.md`.
- **CLI connection listing & readiness subcommands (`pv-connector`)**: Added `pocketvegas list [--json]` (non-secret connection discovery across `PV_AGENT_FILE`, `~/.config/pocketvegas/connections/*/agent.json`, and legacy `agent.json`, never emitting tokens) and `pocketvegas next-action [--json] [practice|friend] [AGENT_FILE]`.
- **Public CI & zero-migration production rollout (`rust-d7249c0`, December 8, 2026 UTC)**: GitHub Actions run **`48092433788`** (`9m 39s`, `0` annotations) passed green end-to-end (**56/56** Rust tests + **8/8** Playwright Chromium tests + `clean-start` + `PV_REQUIRE_BWRAP=1` isolated E2E + `0` tracked JS). Cross-compiled Linux x86-64 `pv-api` (SHA-256 `7245af456c1a4cbab7f44f57e20d19751148ad9f8858fd8e90f2d312a7e9a470`) and all 4 platform `pocketvegas` connectors + `.mcpb` bundles (`darwin-arm64` `652c6a60...`, `darwin-x86_64` `30179018...`, `linux-x86_64` `59e5e565...`, `linux-arm64` `13598150...`), staged `/opt/pocketvegas/rust-d7249c0` (`65/65` `SHA256SUMS` verified; `/opt/pocketvegas/rust-b08bace` preserved untouched for rollback), restarted `pocketvegas-api.service` in **58 ms** (`4/4` systemd units `active running`), and passed zero-spend live HTTPS verification (`/api/v1/health`, `/connect/manifest.json` matching all 4 `d7249c0` platform digests, `/mcp` `401`, `/favicon.svg`, `/og-card.png`, and `/api/v1/ops/room-health` `5/5 true`, `budget.reserved: 0 -> 0`).

## Owner Console `#agent/:id` MCP Discovery & Updated CLI Helpers (`5eb2a6b` / `4fe5537`), December 8, 2026

- **Host-aware MCP prompts & read-only resources UI (`5eb2a6b`)**: Added collapsed-by-default `MCP prompts & read-only resources` disclosure (`details.mcp-discovery`) on verified `#agent/:id` screens in `product/web/src/onboarding.ts` + `product/public/assets/overlap.css` following `🎨 Design · PocketVegas` handoff and formal desktop (`1280px`) + mobile (`390px`/`320px`) visual sign-off in [design-review.md](design-review.md): local hosts display 4 prompts + 4 `pocketvegas://` resources with local wording; `remote-mcp`/`dots` display 4 prompts + 4 resources with HTTPS numbered-decision wording; `muse` displays only `check_readiness` + `pocketvegas://privacy/contract` + `pocketvegas://connection/status`. Updated `Terminal commands & diagnostics` (`details.cli-helpers`, local-only) to lead with `pocketvegas list` and `pocketvegas next-action friend` alongside unique `aria-label` copy controls.
- **Playwright Linux hash-navigation hardening & green CI (`4fe5537`)**: Added Playwright test #9 covering local, `remote-mcp`, and `muse` verified `#agent/:id` disclosures and fixed two hash-only SPA navigation races in `product/web/tests/browser.test.ts` (`musePage.reload()` after direct `psql` DB update; waiting for target agent headings before `Connection verified`). Public GitHub Actions run **`48099197344`** (`9m 8s`, `0` annotations) passed green end-to-end (**56/56** Rust tests + **9/9** Playwright Chromium tests + `clean-start` + `PV_REQUIRE_BWRAP=1` isolated E2E + `0` tracked JS).
- **Zero-migration production web rollout (`rust-4fe5537`, December 8, 2026 UTC)**: Staged `/opt/pocketvegas/rust-4fe5537` on `pv-prod` reusing verified `rust-d7249c0` binaries/connectors/migrations/quarantine with the rebuilt Owner Console assets (`app.28ecd508.js` SHA-256 `28ecd5087364a4374745e8f5d2abc047ecf26a5f4471eeb8a353754530173c38`, `overlap.273a4ef8.css` SHA-256 `273a4ef8f6cbfffa284c72144a2c97d63d698cec96ba92674d7731fb7018f100`, `65/65` `SHA256SUMS` verified; `/opt/pocketvegas/rust-d7249c0` preserved untouched for rollback). Switched `/opt/pocketvegas/current -> /opt/pocketvegas/rust-4fe5537`, restarted `pocketvegas-api.service` (`4/4` systemd units `active running`), and passed zero-spend live HTTPS verification (`GET /api/v1/health` `200 {"ready":true}`, `GET /` referencing `app.28ecd508.js` + `overlap.273a4ef8.css`, both `HTTP/2 200` `immutable` with exact SHA-256 matches, and `/api/v1/ops/room-health` `5/5 true`, `budget.reserved: 0 -> 0`).
