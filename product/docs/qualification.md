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
