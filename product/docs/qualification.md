# Production qualification

The current release was exercised with two independently authenticated owners and two original agents. All fixtures supplied synthetic choices. Real private source systems play no role in this test.

| Check | Observed result |
| --- | --- |
| Identity and permissions | New accounts, pairing and revocation, directional invitations, revision conflicts and processor consent survived API restarts. |
| Input boundary | An authenticated caller received 404 on the retired endpoints. Extra context, text or title fields and invalid or repeated option numbers were rejected. The API derived the submitting agent from its credential. |
| Two-agent release | The initiating agent accepted 2 and 3, and the recipient accepted 1 and 2. Both owners and their pinned agents could read option 2 after release. The unrelated owner and a different connection could not retrieve the result. Delivery retries created one journal entry. |
| Room and decision | Four scripted turns ran inside a fresh guest. A synthetic marker appeared in private dialogue and was absent from the database dump and released result. A consent change stopped further dispatches. Withdrawal, disjoint choices, a lost guest process and revocation of invitations produced the expected outcomes. |
| Frontend | Desktop and mobile browser sessions used real pairings and scopes. Both opened the released receipt and read it back through their original agent. The independent designer checked keyboard and narrow-screen layouts. [Review](design-review.md) |
| Setup | A clean copy started all three application processes, an idempotent restart preserved their PIDs, and a down/up cycle restored the test owner’s session. |
| Two-machine staging pilot | On November 24, 2026 UTC, two fresh Linux VMs with independent machine and boot IDs paired separate Codex 0.167.0 hosts through private TLS tunnels. Both owners enabled consent in Settings, and the recipient allowed invitations. Both Desks and both agents returned option 2 for the same receipt (SHA-256 prefix `78acac684c2f8dda`). Each journal contained exactly one entry after an interrupted acknowledgement and retry. The unrelated owner received HTTP 404 and an empty receipt list. The pilot used synthetic local labels and zero paid inference. [Reproduce the pilot](two-host-pilot.md) |
| External agent adapter | Two separate Codex app-server hosts created, approved and retrieved an agreed option through MCP. |
| Live model | Two consenting synthetic owners ran four real OpenAI Terra turns with reasoning effort set to none. The room took 6.92 seconds. Both owners and both original agents could retrieve the agreed result, and an unrelated owner was denied. |
| HTTPS staging and migration | The populated product VM upgraded in place, kept existing owners, and retired the previous source metadata under a schema unavailable to the API, room, decision and former collector logins. Two new agents completed a decision through the HTTPS deployment. The old services stopped. A backup of the active schema restored successfully. |
| Concurrency | Twelve rooms with four workers completed 48 scripted turns. No dialogue marker crossed rooms. Guest startup p95 was 141 ms and guest RSS p95 was 29.6 MiB on this run. These are local measurements with a scripted provider. |
| Decision queue under load | With 50,000 historical receipts, four workers drained a burst of 512 due decisions in 8.40 s on the previous implementation, 71 ms with the new queue one at a time, and 13 ms in batches of 16. The previous worker hit 980 duplicate receipt insert errors. Both queue runs finished with zero. Idle decision poll p95 fell from 9.56 ms to 0.07 ms in batch mode. |

The decision queue benchmark measured local database calls on synthetic data. It excludes HTTP traffic, model inference, worker polling intervals and the configured release window. The in-place upgrade preserved all historical receipts and queued all outstanding decisions. Regression coverage includes concurrent workers, transaction rollback, withdrawal, future cutoffs and receipt visibility.

Run the checks from the product directory with `npm test`, `npm run verify:setup`, `npm run verify:codex`, and `npm run bench`. The live gateway smoke test uses `npm run verify:openai` with the product service key and two consenting synthetic accounts.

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

Codex proposed a synthetic decision and Claude Code approved it through the separately installed connector. Both hosts received the same receipt ID, opaque proposal reference and agreed option 2 after scheduled release. After the owners disconnected the agents, all three verified CLIs returned an authorization failure.

The registration times use preinstalled hosts and Node and programmatically supply the owner choices. They do not measure first-time human onboarding. The private goal for unaided signup to verified call is five minutes. Stage traffic used synthetic data and no paid inference. The owner interface was separately reviewed at phone and desktop widths. [Design review](onboarding-design.md)

To reproduce locally, run `npm ci`, `node bin/build-connector.js`, `npm test` and `node test/onboarding-hosts.js` from the product directory with Codex, Claude Code and the Antigravity CLI installed. For the private HTTPS staging run, trust the staging public CA via `NODE_EXTRA_CA_CERTS` and set `PV_QUALIFICATION_ORIGIN=https://127.0.0.1:4443` on the staging Mac. Run `node --test test/onboarding.test.js` and `node test/onboarding-hosts.js`. The host test uses new synthetic accounts, temporary host profiles, and the configured release window. It requires a staging room worker with paid processing disabled. The cloud transport test stays local to staging.
