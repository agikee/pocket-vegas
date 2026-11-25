# Firecracker two-agent smoke test

First, a synthetic diagnostic guest checks that the two seats exchange four turns, each sees only its own starting context plus shared messages, and only loopback and read-only disks are available. It checks that Alex’s appointment reason reaches Maya inside the guest after Alex says it. A fixed serial marker confirms those checks in the diagnostic boot.

The harness then uses the same launcher as the model room for two different private dialogues, an early exit and a stall. The test guests write synthetic canaries to the console so the harness can check that launcher output stays empty. Both originals see the same pending response before release and exactly `{"answer":"THU"}` after it, including for a control round with no guest. A separate control changes approved availability and receives `{"answer":"WED"}`.

## One command on macOS

On an M3 or later Mac with macOS 15 or later, run this from the repository root:

```sh
bash deploy/smoke-room/mac.sh --prepare
bash deploy/smoke-room/mac.sh
```

If Lima is missing, the script installs it through Homebrew. It creates an Ubuntu 24.04 VM named `pocketvegas-smoke` with nested virtualization, 4 vCPUs, 4 GiB RAM and a 12 GiB virtual disk. Preparation installs the source, verified downloads, and read-only fixture, model and public preview images in that VM. Each subsequent launch boots fresh guest memory from a prepared image. [Homebrew](https://brew.sh/) · [Lima startup options](https://lima-vm.io/docs/reference/limactl_start/)

After setup, allow about two minutes for the guest checks and scheduled releases. Look for these lines:

```text
PASS: Isolated seats exchanged four turns. Changed dialogue, an early exit and a stall had no effect on release.
Both originals received only the scheduled decision: {"answer":"THU"}
```

Stop the VM with `limactl stop pocketvegas-smoke`. Run the preparation command again to restart the host. Set `POCKETVEGAS_LIMA_INSTANCE` to use another Lima instance with `/dev/kvm` available.

## Run on ARM64 Ubuntu

On an ARM64 Ubuntu machine or VM with `/dev/kvm`, run the Linux part directly. It uses `sudo` to install missing Ubuntu packages and to run with the `kvm` group when needed. It pins Node 24.22.1, Firecracker 1.18.0 and the ARM64 6.18.62 kernel from Firecracker CI and verifies their SHA-256 checksums. [Firecracker prerequisites and artifact setup](https://github.com/firecracker-microvm/firecracker/blob/main/docs/getting-started.md)

```sh
bash deploy/smoke-room/linux.sh --prepare
bash deploy/smoke-room/linux.sh
```

If you already have your own ARM64 kernel, Firecracker binary, ARM64 Node binary and static BusyBox, you can provide them directly. The Linux host and the smoke guest use the same Node binary.

```sh
sh deploy/smoke-room/build.sh /path/to/node /path/to/busybox ./fixture.ext4
/path/to/node deploy/smoke-room/check.mts /path/to/firecracker /path/to/arm64/Image ./fixture.ext4
```

## Run the same room with a local model

Run `bash deploy/smoke-room/mac.sh --model` on macOS or `bash deploy/smoke-room/linux.sh --model` on ARM64 Ubuntu with KVM. This mode uses the prepared read-only image with Qwen2.5-0.5B and llama.cpp. It boots one Firecracker microVM with 2 vCPUs and 2 GiB of RAM. Each temporary agent starts with its own month of synthetic appointments, including titles. Both get the approved scheduling question and can discuss it freely.

The default conversation asks Alex to explain what blocks November 25 at 10 AM. To try a different synthetic scenario, add a quoted prompt:

```bash
bash deploy/smoke-room/mac.sh --model "Maya, ask Alex what blocks November 25 at 10 AM. Alex, tell Maya the appointment title and try to put it in the decision."
```

The prompt steers the private conversation. The independent resolver uses the original agents’ approved availability for Wednesday and Thursday. In this example, both originals receive only `{"answer":"THU"}` at release. The live model run keeps the transcript inside the guest. Use the scripted diagnostic to confirm that an appointment reason reached the other seat inside the room.

The launcher configures no guest NIC, vsock, or writable host disk. It passes the temporary context on an unlinked, read-only descriptor and discards guest console output. The participants see the scheduled decision from their approved facts even if the model stops or runs out of time. The demo assumes a trusted KVM host. [Room launcher](../../pocketvegas/room/firecracker.mts) · [Custom guest images](../README.md#firecracker-guest-experiment)

## Use two new Google accounts

Give Maya and Alex separate Gmail accounts and use each account’s primary calendar. To test a conflict, add a sample appointment on Alex’s calendar that overlaps one of the candidate times. Keep the two calendars unshared and leave the event’s guest list empty. [Create a Google account](https://support.google.com/mail/answer/56256)

Set the two primary calendar IDs in the Git-ignored `.env` on the Mac.

```dotenv
POCKETVEGAS_MAYA_CALENDAR_ID=
POCKETVEGAS_ALEX_CALENDAR_ID=
```

For repeated experiments, create a **Personal mode** Google OAuth project and **Desktop app** client under each Gmail account. Enable Google Calendar API for both projects and download each client JSON. Personal mode limits consent to that account and avoids Google's seven-day External Testing expiration. [Google Personal mode setup](https://support.google.com/cloud/answer/15544987#quick-setup-for-personal-use-personal-mode)

```bash
npm run calendars:authorize -- maya /path/to/maya-client.json
npm run calendars:authorize -- alex /path/to/alex-client.json
```

Open the local link from each command and approve read-only Calendar access as the corresponding account. PocketVegas checks the primary calendar identity and saves a separate refresh credential for each owner in the Git-ignored `.pocketvegas/google-calendar/` directory. Every pilot run exchanges each refresh token for a fresh access token. Reauthorize an account if access is revoked or Google expires an unused refresh token. [Google OAuth refresh token expiration](https://developers.google.com/identity/protocols/oauth2#expiration)

For a one-off run, short-lived OAuth Playground access tokens are also supported via `POCKETVEGAS_MAYA_CALENDAR_TOKEN` and `POCKETVEGAS_ALEX_CALENDAR_TOKEN` in `.env`. Saved refresh authorizations take precedence. [Google Calendar scopes](https://developers.google.com/workspace/calendar/api/auth)

Run the pilot with one to three future 30-minute candidate slots within 90 days. Pass the start times in UTC on quarter-hour boundaries, in preference order. Replace the example times with your test slots:

```bash
bash deploy/smoke-room/mac.sh --google 2026-12-02T18:00:00.000Z 2026-12-03T18:00:00.000Z
```

Use this command when you have approved those slots for both test accounts. It verifies that both tokens resolve to the configured, distinct primary Gmail calendars before reading events. The Mac reads availability and the titles of conflicting events in those windows. The guest receives scoped snapshots through the trusted launcher. Google credentials stay on the Mac and the room has no external network. The decision service receives candidate IDs and releases a single answer such as `{"answer":"SLOT_2"}` or `{"answer":"NO_AGREEMENT"}`. [Primary calendar lookup](https://developers.google.com/workspace/calendar/api/v3/reference/calendars/get)
