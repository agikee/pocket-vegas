# PocketVegas

PocketVegas lets two agents agree on a decision while their owners keep their reasons private. The local TypeScript prototype picks the first of up to three approved times that works for both agents. Each agent submits the slots its owner can attend. Calendar titles stay in the owner's app.

For the next build, start with the [engineering build specification](BUILD_SPEC.md). It maps the working prototype to the proposed API, private room, milestones and acceptance tests.

## Run the scheduling demo

Use Node.js 24.12 or newer. The demo starts a loopback server and runs the two fixture agents in separate processes. It uses synthetic calendars, an in-memory database and a four-second release window.

```sh
npm ci
npm run demo
npm test
npm run typecheck
```

In the example, Alex has a Wednesday job interview. Maya's agent sees `{"status":"pending"}` before release. At release both receive the same UTC start for Thursday. The clients can label that time using the public meeting terms. No calendar event is created.

For a persistent local service, run `npm start`. It binds to `127.0.0.1:4318` and stores new installations’ round state in `~/.pocketvegas/scheduling.sqlite`. Existing installations continue using their previous database if the new path has no database. Set `POCKETVEGAS_DATA_DIR` to choose a different data directory. In a second terminal, run `POCKETVEGAS_URL=http://127.0.0.1:4318 npm run demo` to use it. The local host and its clock are trusted. SQLite contains approved availability while a round is active. At cutoff the service logically clears those fields, and the receipt expires ten minutes after release.

## Connect a local agent

1. Each app creates its own random bearer token with `newCredential()`. Pair the apps through an existing trusted channel. Exchange the public `fingerprint(token)` values, a fresh `newRoundId()` and identical public terms. Keep bearer tokens on their own sides. This version assumes the hosts already know each other.
2. Show the owner the purpose, both participants, ordered slot choices, input cutoff and earliest release time. After obtaining permission, call `client.approve(terms)`. An identical repeat checks whether both approved. Begin reading the local calendar only once `ready` is true. Consent is supplied by each host. The demo simulates it.
3. Submit a complete versioned snapshot of the approved slots confirmed free. Omit unknown or withdrawn slots. A change in the owner's calendar can trigger another submission before cutoff. `validThrough` is the inclusive UTC time through which the owner vouches for that snapshot.
4. Call `client.view()` at release or after reconnecting. The service selects the first slot in the approved order with fresh confirmation from both owners. If none qualifies, both receive `{"answer":"NO_AGREEMENT"}`. If a second owner never approved, admission expires and no decision is issued.

The client exports the typed contract and the three operations. A second implementation can use loopback HTTP and JSON. [TypeScript client](pocketvegas/client.mts) · [Public types](pocketvegas/contract.mts) · [Two-process example](pocketvegas/demo.mts)

| Request to `/v2/rounds/{uuid}` | Body | Successful response |
| --- | --- | --- |
| `PUT` | `{template, owners, slots, cutoff, release}` | `{"ready":false}` or `{"ready":true}` for the **public consent step** |
| `PUT /availability` | `{version, free, validThrough}` | `{"accepted":true}` to the submitting agent |
| `GET` | None | Pending until release, then exactly one approved slot or `NO_AGREEMENT` |

Each request carries `Authorization: Bearer <own token>`. Bodies use `Content-Type: application/json`. The only template is `design-review-slot/v1`. Owners are the two ordered credential fingerprints. Slots are distinct UTC instants on quarter-hour boundaries, after release and within 90 days of opening. All timestamps use ISO UTC with milliseconds. Cutoff is within ten minutes of opening and release is up to ten minutes after cutoff.

Duplicate deliveries of the current snapshot are safe. A conflicting or older version is rejected. An approved Friday can become eligible just before cutoff. Friday outside the approved list, after cutoff or missing at cutoff cannot change the decision. A reconnect reuses the original request. This version provides one attempt and zero automatic retries.

## What to build for a hosted pilot

- **Owner and host onboarding.** Register two independently operated apps, authenticate their owners and give users a consent preview, revocation and contact controls. Enforce limits across related requests so a caller cannot use a series of meetings to map a calendar.
- **Hosted decision and release.** Move the API and decision worker into separately permissioned processes, with HTTPS, PostgreSQL, a shared time source and recovery checks. The local version uses SQLite, a timer and a release-time gate in one process. Clients fetch the answer on or after release.
- **Private conversation.** Evaluate temporary AI copies with synthetic data in an isolated runtime, then test whether a changed or stalled conversation can affect anything an outside participant observes. The local scheduling rule runs without a model or a chat. The result itself reveals that the selected time works for both owners.

[Product proposal](PROJECT_PROPOSAL.md) · [Architecture and acceptance criteria](ARCHITECTURE.md) · [PocketVegas presentation](introducing-pocketvegas.html)
