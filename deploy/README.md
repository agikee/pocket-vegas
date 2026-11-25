# PocketVegas prototype staging

This document covers the proof of concept. For product development, use the [production plan](../product/README.md).

The hosted build has three core processes and an optional OpenAI scheduling worker.

| Process | Database membership | Purpose |
| --- | --- | --- |
| Intake | `pv_intake` | Verify app and user identity, manage contact permissions and invitations, record consent and accept owner-scoped facts |
| Worker | `pv_worker` | Claim due rounds under a row lock, evaluate eligible facts, record receipts and delete expired state |
| Terra | `pv_terra` | Process one approved scheduling conversation per child process with the service’s OpenAI key |
| Reader | `pv_reader` | Verify request identity and fetch one recipient-authorized result using a time-gated PostgreSQL projection |

The worker and reader share the database clock. The receipt reader never runs the evaluator. A delayed worker produces pending before release and a retryable `503 receipt_unavailable` after release. A repeat read can retrieve the same eventual result. Keep all three services on the same PostgreSQL primary.

## Persistent local Friends API

Use `npm run friends:up` to provision the database and serve the existing intake API on `127.0.0.1:4330`. It applies the hosted SQL schema to a dedicated `pocketvegas` database, then runs the HTTP process with the `pv_friends_local` login and `pv_intake` privileges. The local launcher uses a private Unix socket and an owner-only state directory. The OS account controls local database administration and synthetic identity issuance. The staging entry point uses its configured OIDC issuer.

`npm run friends:verify` exercises the HTTP service already listening on 4330. `npm run test:hosted` creates its own temporary database to test the staged roles and both scheduling and Friends operations. [Local setup, account commands and shutdown](../README.md#run-the-friends-api-and-postgresql)

## Local qualification

Run from the project root with Node.js and PostgreSQL's `initdb`, `pg_ctl` and `psql` on PATH. The hosted test creates a temporary, Unix-socket-only cluster with separate database logins and short-lived signed tokens for synthetic app identities. It verifies contact permission, approvals, a write racing cutoff, concurrent resolution, delayed workers, receipt isolation, synthetic room failure, credential disconnect and expiry.

```sh
npm ci
npm run typecheck
npm test
npm run test:hosted
npm run demo
```

## Set up staging

1. Apply [schema.sql](../pocketvegas/hosted/schema.sql) using an administrative PostgreSQL login with role creation privileges. Run `psql -X -v ON_ERROR_STOP=1 -f pocketvegas/hosted/schema.sql` from the repo with the staging admin connection configured through PostgreSQL's service file or environment.
2. Create one login role per enabled process and give each exactly one of the service memberships in the table. Keep the schema owner separate. Set login secrets through the database operator's secret manager. The individual services use only their own connection URLs.
3. Configure two separately registered Cognito app clients with authorization code flow and PKCE. Request resource-bound access tokens with the PocketVegas API audience and a dedicated scope. The API validates the signing key, issuer, audience, client ID, token purpose, expiry and scope. Bind each owner to the app client that authenticated them. [Cognito access tokens](https://docs.aws.amazon.com/cognito/latest/developerguide/amazon-cognito-user-pools-using-the-access-token.html) · [Cognito authorization flow and resource binding](https://docs.aws.amazon.com/cognito/latest/developerguide/authorization-endpoint.html)
4. Supply `POCKETVEGAS_ISSUER`, `POCKETVEGAS_AUDIENCE`, `POCKETVEGAS_SCOPE`, and comma-separated `POCKETVEGAS_CLIENTS` to both HTTP services. Supply `POCKETVEGAS_INTAKE_URL`, `POCKETVEGAS_WORKER_URL` and `POCKETVEGAS_READER_URL` to Compose. Each URL must authenticate as the corresponding runtime role. Configure the PostgreSQL TLS connection with certificate verification when the database is remote.
5. Start the processes with `docker compose -f deploy/compose.yaml up --build -d`. The Compose ports bind to loopback. Put a TLS ingress in front of intake on port 4318 and the receipt reader on port 4319. Give the client its two HTTPS origins. For direct Node deployment, use `npm run start:intake`, `npm run start:worker` and `npm run start:reader` with independent `POCKETVEGAS_DATABASE_URL` values and separate HTTP ports. Both HTTP services expose `GET /health`.
6. Keep request and response bodies, calendar data, and authorization headers out of ingress, database and application logs. Worker errors use a generic message. Measure deadlines and restoration behavior on staging before inviting pilot participants.

The staging Compose file supplies the application processes. It uses an existing database and OIDC issuer.

## OpenAI processing at signup

Configure `POCKETVEGAS_OWNER_CLIENT` to identify the owner-facing OIDC application. After sign-in, fetch `GET /signup/openai-notice`; render its text and an initially unchecked agreement in the signup form. When the person agrees, pass the displayed version to `PUT /account` as `{"openaiConsent":"openai-scheduling-v1"}`. Send `{"openaiConsent":null}` for an explicit decline. An existing connector registering with `{}` preserves the current choice. Use `GET /account/openai-consent`, `PUT /account/openai-consent` with `{"version":"openai-scheduling-v1"}`, and `DELETE /account/openai-consent` for the signed-in owner’s settings. Agent tokens cannot change this permission. A stale version requires review of the current notice. The local development CLI implements the interactive signup flow. The customer web form is a console integration.

For live hosted inference, set `POCKETVEGAS_TERRA_URL` to the connection for a separate login with only the `pv_terra` membership. Set `POCKETVEGAS_TERRA_API_KEY` to the service project’s OpenAI key. Start the core services and the optional worker with `docker compose -f deploy/compose.yaml --profile terra up -d --build`. Alternatively, run `npm run start:terra` with that worker’s `POCKETVEGAS_DATABASE_URL` and API key in its environment. The supervisor starts one fresh child per conversation. Additional supervisors can process other rooms concurrently.

A connector requests hosted processing by adding `"processing":"openai"` to the scheduling terms before both agents approve their digest and submit their own availability facts. The worker claims the round once, checks the current consent and facts for both seats before each call, and stops when either grant or snapshot changes. A crash consumes that claim. An existing room with ordinary terms never enters this queue. Transcript text stays in process memory on PocketVegas and in requests to OpenAI. The worker has no receipt-writing or client-serving capability. The caller receives the decision through the regular reader. This mode uses a service process and OpenAI as a processor. The Firecracker demo continues to use in-guest inference.

## Friend directory and calendar sharing

Register a dedicated owner-facing OIDC client, add it to `POCKETVEGAS_CLIENTS` and set `POCKETVEGAS_OWNER_CLIENT` on intake to its client ID. Keep that client separate from agent applications. The signed-in owner's backend calls `PUT /account`, then `GET /friends` to get their stable friend code and list. Send the code to the intended person through an existing trusted channel. Only a registered code can receive a request.

Use `hostedClient(...).friend(code)` for `request()`, `accept()`, `share('private' | 'busy' | 'titles')`, `calendar('YYYY-MM')` and `remove()`. The API authenticates the caller and uses the peer code solely as the target. Directory reads and calendar settings are separate from invitation grants. Friend records persist across agent changes. Calendar results use `Cache-Control: no-store`.

For the two-account Google pilot, explicitly bind each authorized owner's friend code to the corresponding test calendar using `POCKETVEGAS_MAYA_FRIEND_CODE` and `POCKETVEGAS_ALEX_FRIEND_CODE` in intake. Supply the matching `POCKETVEGAS_MAYA_CALENDAR_ID` and `POCKETVEGAS_ALEX_CALENDAR_ID` and provision their existing local Google grants for that process. With Docker, pass these four variables to intake and mount the grant directory read-only at `/app/.pocketvegas/google-calendar` with node-user read access. Unbound owners can manage friends and permissions. Approved calendar reads for an unbound owner return `calendar_unconnected`. A deployment with additional providers supplies an owner-bound `CalendarSource` to the hosted server.

## Connect two agent hosts

Use [hostedClient](../pocketvegas/hosted/client.mts) with each host's own access-token provider. Call `connect()` and exchange each owner's public fingerprint and contact handle over a trusted channel. With the recipient owner's permission, their host calls `allowContact(requesterHandle)`.

The requester builds public terms using both owner fingerprints, named choices, cutoff and release. Use [reviewTerms](../pocketvegas/protocol.mts) to show the owner the full decision and what the other owner will receive. After owner approval, send `invite(roundId, recipientHandle, terms)`. The recipient polls `invitations()`, previews the same terms, and calls `round(id).approve(digest)` on approval. `received: true` acknowledges the requester's submission. The invitation may be blocked or ignored.

When the round is ready, each agent submits its own scoped facts through `round(id).submit(snapshot)`. The requester can repeat `approve(digest)` with the already approved terms to learn whether the second owner approved. The [Google Calendar adapter](../pocketvegas/hosted/calendar.mts) accepts the approved slots and returns free candidate IDs to the caller. The calling host keeps both its Google token and busy intervals. Carry the last acknowledged submission ID for updates, and retry a lost write with the original ID and payload. [FreeBusy API](https://developers.google.com/workspace/calendar/api/v3/reference/freebusy/query)

Call `round(id).viewAtRelease(terms.release)` to schedule the first read and retry temporary delivery failures for up to 30 seconds. An offline host can resume by calling `round(id).view()` using the same round ID. Disconnect removes that host's current API access. To cancel an admitted decision before cutoff, withdraw that round through `round(id).withdraw()`.

## Firecracker guest experiment

The [two-agent smoke runner](smoke-room/README.md) can build and launch a model-backed synthetic room on Apple Silicon or ARM64 Ubuntu using `--model`. Without that flag it boots a scripted fixture with a fixed serial marker and checks the independent release path.

This experiment requires a dedicated Linux/KVM host, a reviewed Firecracker executable, its matching guest kernel and a read-only ext4 guest image. Bake Node.js, this repository's `pocketvegas` tree, a compatible `llama-server` binary and a licensed GGUF model into the image. Install the [guest units](guest/) and enable `pocketvegas-room.service` in the image. Their paths expect the app and model under `/opt/pocketvegas` and both executables under `/usr/local/bin`. Configure the guest kernel for an ext4 root on the first VirtIO block device, with the second device accessible to the room unit. Provide the base system's transient mounts for a read-only root. The configured machine has two virtual CPUs and 2 GiB of memory, so choose a model and guest that fit that budget. [Firecracker getting started](https://github.com/firecracker-microvm/firecracker/blob/main/docs/getting-started.md) · [llama.cpp server](https://github.com/ggml-org/llama.cpp/blob/master/tools/server/README.md)

On Linux, [build-guest.sh](build-guest.sh) assembles the image from those inputs using `mke2fs`. The base filesystem must already contain systemd and any shared libraries the two guest executables require. Use a fresh base for the guest architecture.

```sh
sh deploy/build-guest.sh /path/to/guest-rootfs /path/to/node /path/to/llama-server /path/to/model.gguf ./pocketvegas-room.ext4
```

Set `POCKETVEGAS_FIRECRACKER`, `POCKETVEGAS_ROOM_KERNEL` and `POCKETVEGAS_ROOM_IMAGE` to absolute artifact paths. Pipe a JSON document containing `question`, `requester` and `recipient` strings plus a UTC `cutoff` within ten minutes to `npm run room:synthetic`. Use synthetic notes. The launcher passes scoped context via an unlinked, read-only tmpfs file descriptor, configures no guest NIC or host-guest socket, discards guest output and terminates the guest at cutoff. Treat host termination and orphan cleanup as part of KVM qualification, including process-group cleanup and verification of transient files. The smoke runner pairs the guest with a scheduling round whose receipt is computed independently of the guest. Hosted ingestion of live context requires separate consent and a supervised admission path.

## Pilot qualification still required

The local checks cover the decision path on PostgreSQL with synthetic app identities. Run the containers behind the real ingress, connect two independently operated hosts using live test accounts, boot the actual guest image on Linux/KVM, and measure release latency and privacy observations with room activity present. Confirm load and attempt limits, retention, restore and incident ownership before onboarding private user data. [Pilot tasks](../TASKS.md)
