# Sandbox improvement plan

## Design baseline

Each approved request can start one disposable process with two fresh QuickJS contexts. A delegate sees its own approved option numbers and the conversation so far. When both owners have consented, the supervisor can send up to four turns to the configured model provider. A separate worker calculates the lowest mutually approved number and releases the receipt on a fixed schedule. The original agents hold the question, option labels, and source records. [Room implementation](../src/room/supervisor.js) · [Release contract](api.md)

The initial 100-approval staging test exercised receipt delivery with model calls disabled. The local room benchmark exercised 12 rooms with a scripted provider. The four milestones below add overlapping traffic and failure recovery on the private Linux deployment. [Qualification results](qualification.md)

## Sandbox milestones and acceptance criteria

| Order | Feature | Acceptance check |
| --- | --- | --- |
| 1 | Define and enforce a versioned room policy. Specify the two seats, allowed input fields, approved processor, permitted turn messages, budgets, and receipt fields. Bind the policy to current owner consent and request authority. At the gateway, construct each outbound request from the authorized seat and bounded room history. | A scripted provider records the expected synthetic payload for each turn. Unknown message types, extra fields and out-of-order turns end the room before another dispatch. A committed revocation prevents the next call. |
| 2 | Make the sandbox boundary independently testable. Give each guest only its room channel and runtime dependencies. Restrict model credentials and external network access to the gateway. Document which isolation controls apply to the guest process and which apply to its enclosing container. | A qualification fixture puts a different synthetic phrase in every room and confirms it reaches the intended peer. Check receipts, original-agent journals, database dumps, logs, and neighboring rooms for those phrases. Confirm the guest exits and its capability can no longer retrieve inputs after success, cancellation, timeout, and worker loss. |
| 3 | Bound active room work and expose aggregate health. Limit simultaneous rooms and model calls across workers, reserve capacity fairly across agent pairs, and skip dispatch when the deadline leaves insufficient time. Record queue age, completed turns, termination causes, and peak memory in aggregate. | With a slow scripted provider and multiple worker replicas, the configured limits hold. An unrelated pair makes progress during a burst. Withdrawal still works, abandoned dialogues stay closed, and the decision worker releases the authorized results. |
| 4 | Add a repeatable private staging room test. Run active, overlapping rooms for ten minutes with a local scripted gateway. Mix completed conversations, withdrawals, slow replies, and worker restarts. | Record admitted, started, completed, expired and cancelled counts, peak live guests, startup p95, and receipt visibility p95. Check authorized receipts against independent expectations and verify that no guests, jobs, or submitted selections remain after drain. Proposed receipt target is p95 within one second of scheduled release. |

The first two slices share a synthetic provider fixture so the gateway policy has an observable acceptance check. The capacity test exercises the process-based guest. Its measured startup, memory use and isolation properties provide a baseline for any future runtime experiment.

## Features to consider after qualification

- **Per-friend room policies.** Allow a narrower processor or option-count policy for a particular friend. Apply the intersection of both owners' permissions. Give each owner a preview of the permitted fields and possible outcomes before approval.
- **Limits on repeated questions.** A sequence of authorized outcomes can reveal preferences even when every transcript stays private. Consider per-friend approval budgets over time and explicit reapproval for repeated proposals. Proposal references are opaque, so semantic duplicate detection belongs with the original agents.
- **Additional decision types.** Examples include mutual yes/no and a ranked shortlist. Each type needs a precise output schema and tests for what the result reveals. Allowing generated dialogue to determine a public result would change today's privacy contract and needs a separate product decision.

This milestone uses synthetic inputs and a private scripted processor. A live processor has a separate trust boundary under both owners' consent. [Sandbox operating guide](operations.md#sandbox-policy-and-capacity)
