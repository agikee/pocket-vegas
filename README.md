# PocketVegas

## Production

Start in the [production workspace](product/README.md) for the product requirements, architecture and build order. The owner selected [Overlap by Impeccable](product/design-options/impeccable/handoff.md) for the production console. Implementation starts with the shared API contract and database.

## Proof of concept

The implementation and run instructions below are for the demonstration. Its [architecture](ARCHITECTURE.md), [engineering specification](BUILD_SPEC.md), [experiment backlog](TASKS.md) and [staging guide](deploy/README.md) describe that work.

## Try the lightweight Terra delegates

Run `npm run delegates:terra` with `TEST1_OPENAI_API_KEY` and `TEST2_OPENAI_API_KEY` in the ignored `.env` file. The command runs a built-in fictional scheduling conversation through OpenAI’s Responses API using `gpt-6.1-terra` with reasoning effort `none`. A TypeScript loop alternates Maya’s and Alex’s turns and prints the synthetic dialogue. It needs no Hermes installation, VM or calendar connection. The sealed live-calendar demo below uses local inference.

## OpenAI consent at signup

Each owner reviews the OpenAI notice once during signup. In the local development account flow, run `npm run friends:up`, then `npm run friends -- maya signup` and `npm run friends -- alex signup` separately. Each command displays the notice and asks for an explicit yes or no. Use `npm run friends -- maya consent` to see Maya’s current choice and `npm run friends -- maya withdraw-openai` to revoke it.

For hosted scheduling, both owners must have accepted the current notice. Their agents can then include `processing: "openai"` in the ordinary scheduling terms. A disposable service process sends Terra the speaker’s approved availability facts, candidate times and the conversation so far. Owners receive the scheduled decision through the receipt API. Withdrawing consent stops subsequent provider calls, including the remaining turns of a conversation. Existing accounts start without OpenAI permission. [Hosted setup and signup API](deploy/README.md#openai-processing-at-signup)

## Run the Friends API and PostgreSQL

From the repo root on macOS or Linux, use Node.js 24.12+, Python 3 and PostgreSQL server tools (`initdb`, `pg_ctl`, `psql` and `createdb`) on PATH. Install the project dependencies with `npm ci` on a fresh checkout.

```sh
npm run friends:up
npm run friends:verify
npm run friends:status
```

The first command starts a persistent PostgreSQL cluster and the authenticated API in the background. The database lives in `.pocketvegas/friends-backend/postgres` and listens on a Unix socket private to your OS account. The API listens on loopback. Check the [API health endpoint](http://127.0.0.1:4330/health). The verifier uses three reserved local test identities and cleans up its two friendships.

Run `npm run friends -- maya list` and `npm run friends -- alex list` to register each development identity and see its stable friend code. To try directional sharing, substitute the codes printed by those commands.

```sh
npm run friends -- maya request ALEX_CODE
npm run friends -- alex accept MAYA_CODE
npm run friends -- alex share MAYA_CODE busy
npm run friends -- maya calendar ALEX_CODE 2026-11
npm run friends -- alex share MAYA_CODE private
```

The CLI signs short-lived owner tokens using a development key private to your OS account. Maya and Alex use November 2026 sample calendars on this server. Agent provider keys and Google grants are unnecessary. The Friends screen on port 4320 currently uses its own SQLite demo store. Production identity and live Google Calendar configuration are covered in the [staging guide](deploy/README.md#friend-directory-and-calendar-sharing).

To stop the API and database, run `npm run friends:down`. Running `npm run friends:up` again reuses the database, identities, and permissions.

## Start the two resident agents

On the configured Apple Silicon Mac, run `npm run agents` and open [PocketVegas](http://127.0.0.1:4320). Select Maya or Alex for a direct chat, or **Open private room** to start a conversation between temporary copies. The owner agents stay running when the room closes.

### Friends and calendar sharing

Open [Friends](http://127.0.0.1:4320/#friends) in the local app. As **Maya**, select **Add friend** on Alex’s card. Switch **Demo account** to **Alex** and accept. In Maya’s account, change **My calendar for Alex** to **Busy times**. Back in Alex’s account, choose **View calendar** on Maya’s card. Set Maya’s grant back to **Private** to stop further reads. Sam is a third demo account you can use to try a different grant. Only Maya and Alex have calendars connected.

Each person controls what they share with each friend. **Event titles and times** allows titles to be read directly outside the sandbox. **Busy times** shows time ranges. The **Private** default still allows separately approved scheduling requests. **Remove friend** clears sharing both ways. Settings persist across restarts. The local account switcher and both-owner presenter views are for testing. The hosted API derives the owner from sign-in. [Architecture](ARCHITECTURE.md#friends-and-calendar-permissions)

### Sample calendars

With Node.js 24.12 or newer and `OPENAI_API_KEY` in the repo root’s Git-ignored `.env`, run `npm run agents:sample` and open [http://127.0.0.1:4320](http://127.0.0.1:4320). The local gateway keeps the key server-side and uses OpenAI’s Responses API with `gpt-5.4-mini`. Set `OPENAI_MODEL` in `.env` to choose a different text model supported by the Responses API.

The **Scheduling demo** shows both owners’ read-only November 2026 calendars, with 20 sample appointments each. Select a date to see the appointment titles and times for both owners. Leave **Both agents** selected and choose **Run conversation** to watch the agents find a time for the design review. Use **Speak as Maya** or **Speak as Alex** to ask the other agent directly. The gateway sends conversation messages and sample free/busy data to OpenAI. Sample calendar titles stay in the calendar view. The demo checks exact 30-minute availability before passing those facts to the model. Each agent has its own chat history, and each inference provider has its own browser histories.

**What each person knows** starts empty in each conversation mode. A list gains an item when the other side explicitly shares a proposal, availability, preference, agreement or detail. Running the automated conversation again starts those lists fresh.

On Apple Silicon, `npm run agents:local` runs the same interface with Qwen in two Lima VMs. Each VM has 2 vCPUs, 3 GiB of RAM and its own copy of the model. Press Ctrl+C to stop the interface. In local mode, use `limactl stop pocketvegas-maya` and `limactl stop pocketvegas-alex` to free the VMs’ RAM.

### Chat with the Hermes agents using live calendars

After installing Hermes in the two Lima VMs and [authorizing both test accounts](deploy/smoke-room/README.md#use-two-new-google-accounts), run `npm run agents:hermes` and open [http://127.0.0.1:4320](http://127.0.0.1:4320). The command prepares the room host, starts the Calendar bridge and connects the UI to a resident Hermes service in each VM. The services start at VM boot and survive UI restarts. Choose Maya or Alex to talk to that owner's Hermes VM. **Sample scheduling demo** opens the fixture-based calendar and conversation.

Open **Google calendars** to browse both live, read-only calendars in Pacific time. Select a date to see its event titles and times.

For terminal-only chats, run `npm run agents:calendar` in place of the browser server and open either Hermes terminal.

```sh
limactl shell --workdir /tmp pocketvegas-maya bash -c 'exec "$HOME/.local/bin/hermes"'
limactl shell --workdir /tmp pocketvegas-alex bash -c 'exec "$HOME/.local/bin/hermes"'
```

Ask either agent about a proposed meeting time or what is scheduled. Hermes can check its owner's free/busy availability and look up event titles, descriptions, locations, and times. Its OpenAI requests include the details it retrieves. The Calendar bridge on the Mac supplies live data while it is running. The Google OAuth credentials stay on the Mac. The private-room experiment below reads appointment titles for the approved slots and passes them into Firecracker.

## Run the Firecracker private room on a Mac

Select **Open private room**. Maya and Alex keep running in their own Lima VMs. For each request the gateway reads each service’s current scheduling profile and a read-only Google Calendar snapshot for the proposed slots. One fresh Firecracker guest starts two instances of the same installed Hermes version. Each instance receives its own profile and calendar and can hear what its peer says. Both use the guest’s local Qwen model. The guest has no external network, and its memory is discarded at the cutoff. The resolver releases one approved slot or `NO_AGREEMENT` from the submitted availability. [Open the demo](http://127.0.0.1:4320)

Enter a scheduling question and one to three proposed 30-minute times, in preference order. The form uses the time zone shown above the inputs. The gateway checks both Google Calendars for those exact times and displays the scheduled release and countdown. The room has a four-minute window. The first mutually free option wins. The calendars are read-only.

After release, expand **Inspect both VM inboxes** to see the latest ten receipts read independently from each resident agent. Each receipt contains only the selected option ID or `NO_AGREEMENT`. Each VM uses the public options registered before the run to display the corresponding date. The gateway retries delivery if a VM is temporarily unavailable. In a direct chat, ask either owner’s agent “What time did we agree on for our most recent live meeting?”

Choose **Run privacy experiment** to watch Alex’s temporary copy discuss a uniquely named synthetic appointment with Maya’s copy. The public preview streams from a separate guest running the same Hermes conversation code with a public test calendar. The experiment then starts a sealed room with the same inputs. **What did the original agents learn?** reports whether the exact test title was found in each resident VM’s memory files, saved chats or receipt inbox before and after the replay, and whether both VMs received their agreement. Only a fingerprint of the title is sent to the owners for this check. The actual sealed conversation has no transcript available to the presenter. **Watch sample chat** runs just the public preview. **Run isolation test** compares the outcomes of the scripted scenarios.

`npm run agents:hermes` prepares the sandbox software at startup on Apple Silicon. `npm run room:prepare` also works independently. Setup installs immutable guest images and a credential-free copy of the Hermes software on the nested-KVM host. A conversation uses the prepared artifacts directly. Profile and calendar changes take effect on the next room request. To verify persistence, compare the two process IDs before and after opening a room.

```sh
for owner in maya alex; do
  limactl shell --workdir /tmp "pocketvegas-$owner" systemctl --user show pocketvegas-owner -p ActiveState -p MainPID
done
```

For the standalone sample on an M3 or later Mac with macOS 15 or later, these commands prepare the host and launch the synthetic model scenario.

```sh
bash deploy/smoke-room/mac.sh --prepare
bash deploy/smoke-room/mac.sh --model
```

Run `bash deploy/smoke-room/mac.sh` to verify the launcher and release path. Different private dialogue, an early exit, a stall and a run without a room all produce the same `{"answer":"THU"}` at release. Changing approved availability changes the result. Use `limactl stop pocketvegas-smoke` to free the VM's memory and keep its cache for the next run. [Smoke-test details](deploy/smoke-room/README.md)

The Google Calendar pilot uses the primary calendars of two separate Gmail test accounts. It reads live availability and titles for the approved slots, then uses the same Firecracker guest and independent decision path. [Two-account setup](deploy/smoke-room/README.md#use-two-new-google-accounts)

## Run the demo

The scheduling and offer demo runs directly on your machine with Node.js 24.12 or newer.

```sh
npm ci
npm run demo
npm run typecheck
npm test
```

The demo launches two local agent processes. One agreement returns `{"answer":"THU"}` for the design review. The other returns `{"answer":"ACCEPT"}` for the offered $750. The seller's private minimum stays out of the receipt. Both rounds show `{"status":"pending"}` before release. Booking and payment are separate actions.

For durable storage, run `npm start`. The service binds to `127.0.0.1:4318` and stores round state in `~/.pocketvegas/rounds.sqlite` by default. Set `POCKETVEGAS_DATA_DIR` to choose another directory. In a second terminal, run `POCKETVEGAS_URL=http://127.0.0.1:4318 npm run demo` against the running server. The local host and clock are trusted. Facts are cleared from active records when the result is frozen, and receipts expire ten minutes after release.

## Connect a local agent

1. Each app creates a bearer credential with `newCredential()`. Exchange public `fingerprint(token)` values, a fresh `newRoundId()` and the public terms over a trusted channel. Keep each bearer credential on its own side. The owner fingerprints are ordered as requester, then recipient.
2. Use `reviewTerms(terms)` to show the owner the permitted facts, ordered outcomes, selection rule, cutoff, release and withdrawal behavior. It returns canonical JSON and its SHA-256 digest. Call `client.approve(terms)` after getting consent. Each participant approves the same public definition. Wait for `ready: true` before reading or submitting private facts.
3. Send a complete snapshot with a fresh UUID `id`, a `validThrough` timestamp, and the facts permitted for your seat. Set `replaces` to `null` for the first submission, or to the ID of your last accepted submission. While intake is open, retry a lost write with the same ID and content. Keep the last accepted ID on your own side. Omit unknown facts or submit an empty fact object to withdraw them.
4. Call `client.view()` at release or after reconnecting. The result is a public candidate ID or `NO_AGREEMENT`. Display the corresponding time or price using the approved terms. Call `client.withdraw()` to end a seat's access. Withdrawal before cutoff yields scheduled `NO_AGREEMENT` for the other owner in an admitted round. At or after cutoff the agreed rule still determines that owner's receipt.

| Operation | JSON body | Success response |
| --- | --- | --- |
| `PUT /rounds/{id}` | `{owners, cutoff, release, decision}` | `{"ready":false}` or `{"ready":true}` |
| `PUT /rounds/{id}/facts` | `{id, replaces, validThrough, facts}` | `{"accepted":true}` |
| `GET /rounds/{id}` | None | Pending before release, then one answer |
| `DELETE /rounds/{id}/grant` | None | `{"withdrawn":true}` |

Send `Authorization: Bearer <own token>` with each round request. PUT bodies use `Content-Type: application/json`. Each decision declares public candidates, owner-scoped named facts, and a predicate. PocketVegas picks the first candidate that satisfies the predicate. The formats supported locally are up to three dated 30-minute design review slots or one committed USD offer in integer cents. Timestamps use ISO UTC with milliseconds. A stale, absent or withdrawn fact cannot satisfy a predicate. [TypeScript client](pocketvegas/client.mts) · [Contract types](pocketvegas/contract.mts) · [Example decisions](pocketvegas/fixtures.mts)

## Run the hosted integration

The hosted implementation runs intake, the decision worker and the receipt reader as separate services with separate PostgreSQL roles. The hosted client uses owner-bound access tokens, contact permissions and matching consent to approve a round.

Run `npm run test:hosted` with PostgreSQL server tools on PATH. The test creates a temporary database and exercises the hosted protocol with synthetic identities. The staging guide covers real identity configuration, HTTPS origins, database role setup, and the Firecracker guest experiment. [Staging guide](deploy/README.md) · [Build tasks](TASKS.md) · [Architecture](ARCHITECTURE.md)
