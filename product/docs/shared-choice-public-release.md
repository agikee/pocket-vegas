# Public release decision for shared choices

This runbook covers a single upgrade of `pocketvegas.dev` from `ed96e56` to `1d26567`. The live inspection took place on December 1, 2026 UTC.

**Production is running `1d26567` on schema 034.** Jeff approved deployment on December 1. The API started on the new version at 08:31:33 UTC. The old API reached systemd’s 90-second stop timeout and required SIGKILL. Work queues were empty, and every pre-existing owner and receipt matched across cutover. A bounded graceful shutdown is the recommended follow-up.

## Public verification

- Migration 034 took 68 ms. The 28 previous migration hashes remained intact. The live API, both workers and the installed guest matched the release manifest. Public HTTPS readiness and all five authenticated room checks passed.
- All ten public connector downloads matched the candidate archive. The six manifest entries and the public homepage also matched.
- Two designated synthetic owners paired Codex and Claude Code against the old release before cutover. Both agents authenticated afterward, retained their pairing credentials through the connector upgrade and exchanged numbered requests in both directions. The receiving agents declined those requests. A named offer reached its designated chat, could be withdrawn and stayed hidden from an unrelated chat.
- The built-in practice partner released an agreed receipt to the originating chat. A fresh chat saw zero receipts. The test pairings were then revoked and the synthetic accounts’ original consent and invitation settings restored. The external-turn counter stayed at zero. A paid two-owner agreement remains a separate acceptance check.
- Both root-only production backups decoded fully and matched the primary’s installation lineage, database OID and cluster ID. The pre-upgrade archive was `pre-rust-1d26567-20261201T083131Z.dump` (SHA-256 `3a3ed969c1afe6088870c52a88c01a447f59798a0bfd469fcbe9636a1b615a23`). The post-upgrade archive was `post-rust-1d26567-20261201T083531Z.dump` (SHA-256 `205547d7e8e19336681c186fc1214e59c05e85087f4304d0606c0327e1451531`). The origin retains the old release directory, the verified rollback archive and its drain query under the paths in this runbook.

## What the rehearsal proved

On existing private hardware, QEMU ran the same Debian x86-64 kernel binary as production (SHA-256 `ed8f0dbdbefe3994093937f5ee934818ae902b88cb0b6bc423811c10d55b87b0`) and the same PostgreSQL 17.12 package. The CPU was emulated. The run used two synthetic owners, installed Codex and Claude Code clients and scripted model responses. This qualifies compatibility and chat isolation. It supplies no public traffic or inference benchmark.

| Release checkpoint | Result |
| --- | --- |
| Actual production binaries on 033 | Both original pairings completed a numbered decision. Both packaged guest versions also passed the Linux sandbox self-test. |
| Upgrade to 034, one connector upgraded | Numbered decisions completed in both directions. The older receiver could not claim a sealed shortlist. One pending offer held rollback. |
| Both connectors upgraded | Both original chats recovered the same choice. Unrelated chats saw zero receipts. An approved offer also held rollback until its receipt was released. |
| Restore actual old binaries and keep 034 | Both original pairing credentials were byte-identical. All four receipts matched their earlier fingerprints for both owners. Original chats retained their receipt and unrelated chats remained empty. The two agents completed a fifth numbered decision. |

A second private launch from the exact candidate archive served ready health, the homepage, all 11 published web assets, all ten connector downloads and six valid manifest entries. The ARM64 regression also passed. The candidate passed Rust formatting, Clippy, all 28 Rust tests, web typechecking and all four browser tests on a full rerun. An initial browser run read the old sharing label after the success announcement and before the view finished re-rendering. The release test now waits for the displayed label and still verifies that the Budget checkbox resets. That focused check passed.

## Pre-deployment baseline

The live API and both worker processes matched the SHA-256 digests in the retained `/opt/pocketvegas/rust-ed96e56` release. The installed guest and migration executable also matched. The host runs Debian 13 x86-64, kernel `6.12.117+deb13-cloud-amd64`, with PostgreSQL 17.12. All 28 applied migration hashes matched both Git and the installed files through schema 033. Version numbers have gaps.

Public HTTPS readiness returned 200. The landing page and all ten connector downloads matched the retained release byte for byte. Those downloads cover four platform executables, four platform MCP bundles and the two default downloads. The six entries in the public manifest also matched their published lengths and digests. The room worker, live processor, queue, completions and turn budget all reported ready.

The 04:00 UTC scheduled backup (`2026-12-01.dump`, 365,955 bytes, root-owned mode 0600) decoded all 446 table-of-contents entries. Its installation lineage, database OID and cluster identifier matched the primary. Its SHA-256 was `5e010cdd8352d1fe5fea96a2ce58021fc7f1bef78295c577df6f60687d0a19c5`. This was an archive read and identity check. An actual database restore was outside the release-readiness exercise.

## Release and rollback artifacts

The release coordinator holds the following archives in `product/.local/public-readiness-20261201/`. Both include the API, both worker roles' shared executable, guest, migration operator, native connectors, MCP bundles, compiled web assets and SQL files. Each contains a `SHA256SUMS` manifest for its files.

| Archive | SHA-256 | Origin |
| --- | --- | --- |
| `release-1d26567-linux-amd64.tgz` | `09e9c60a89109d05130e0c7eac44a9d7d722da4b7a5b01cd671458693b1f44cb` | Built from `1d265672c20aa3a811d565de1a10ddef41c013ab`. Contains 59 manifest entries. |
| `rollback-ed96e56-linux-amd64.tgz` | `23735385c2c8d328516cc3637cd9c8767e8ff344c710628e3cf2e9454e8dbc3d` | Copied the actual installed release files and verified all 58 manifest entries. Source revision `ed96e563e3c91939e56feed815ebf27f8eb62b50`. |

The separate operator rollback query comes from `9964563:product/bin/rollback-pending-shortlists.sql` (SHA-256 `a54cbaccb255a8431edb2a531fb900673aa3e47efc45876068b863e3dc0232e7`). Keep it with the archives.

The only new migration is `034_shared_shortlists.sql`, SHA-256 `90e5d36ef485218669270bb6c7454bf34b24f03a36cec5fe09bf4ed5a17dc309`. The release uses the Linux x86-64 connector for the default executable and the macOS ARM64 connector for the default MCP bundle, following the current origin's convention. Each platform-specific bundle was unpacked and its embedded executable compared against the matching standalone connector.

## Procedure for an approved release

1. Recheck public and worker readiness, the running executable digests, the current release link and the applied migration hashes. Hold if the live baseline has changed. Verify the two archive digests against the table above, unpack to separate release directories and run `sha256sum -c SHA256SUMS` inside each. Keep the working origin configuration and prior release directory available.
2. Stage the candidate beside `/opt/pocketvegas/rust-ed96e56`. Close API admission, including `pocketvegas-tunnel.socket` if enabled, and stop the API. Allow running rooms to finish, then stop both workers. Take a fresh protected pre-upgrade backup and verify it decodes and belongs to this primary. Preserve the existing archives.
3. Run the candidate's `bin/pv-admin migrate` with the existing protected admin connection and `PV_PRODUCT_ROOT` set to the candidate directory. Confirm all 28 baseline hashes still match and exactly one entry was added for 034. Hold on an error or unexpected delta.
4. With admission closed, atomically install `pv-api`, `pv-room`, `pv-room-guest` and `pv-admin` at their current paths in `/usr/local/bin`, and atomically switch `/opt/pocketvegas/current` to the candidate. The API reads both `web/` and `connect/` beneath that link. Start the decision and room workers, restore the API and its existing socket configuration, then check the running binaries against the candidate manifest.
5. Verify public `/api/v1/health`, the operator room checks, the public homepage and the checksums of every `/connect/` download. Use designated synthetic owner accounts for a numbered decision in each direction before upgrading both connectors. Check the original agent IDs, a named shared choice, matching owner receipts and zero receipts in unrelated chats. Upgrade each connector at its registered path so its existing pairing and chat records survive. Verify a protected post-upgrade backup. Live provider activity requires its own spend authorization.
6. For rollback, close all API admission again and keep the candidate workers available. On schema 034, run the [drain query](../bin/rollback-pending-shortlists.sql) under the administrator connection. A positive count or failed query holds rollback. Resume the candidate so owners can finish, withdraw or wait for expiry, then freeze and retry. On a successful zero, stop the workers, restore the verified old binaries and release link, keep schema 034, and repeat the health, pairing, receipt and chat-isolation checks. The rollback procedure does not require a database restore. [Operator procedure](operations.md#rolling-shared-choices-back-from-1d26567-to-ed96e56)

## Repeat the compatibility check privately

Use a disposable Debian amd64 environment on the staging coordinator. Give it a private SSH alias `pv-amd64-fixture`, a non-root test login, Python 3 and the PostgreSQL 17 binaries under `/usr/lib/postgresql/17/bin`. The fixture setup places `/run/pg-fixture-ready` after installing PostgreSQL. The harness creates a uniquely named cluster, listens only on its private Unix socket, and removes its services, database and temporary owner profiles when the run finishes. The two native agent clients run on the coordinator with synthetic accounts and scripted model responses.

From `product/`, point the test at the files from the two verified releases. The coordinator in this run used the downloaded production macOS ARM64 connector for the baseline and the candidate's packaged macOS ARM64 connector for the upgrade.

```sh
python3 test/staged-choice-upgrade.py .local/public-readiness-20261201 \
  --amd64-fixture-ssh-config /path/to/private-fixture-ssh-config
```

The artifact directory supplies `old/linux/` and `new/linux/` with the four server executables, and `old/mac/pocketvegas` and `new/mac/pocketvegas` with the two connector versions. The test reads migration files from the corresponding pinned Git revisions. The existing ARM64 staging route uses the same test without the fixture option. [Private staging procedure](qualification.md#repeat-on-private-staging)
