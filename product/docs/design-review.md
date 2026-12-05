# Overlap design review

On November 23, 2026 the independent designer reviewed the production console with two separately paired synthetic owners, a fresh PostgreSQL database, a disposable private room, a scripted model response and the real decision worker. The owner’s agent keeps the proposal and the meaning of each numbered option. The [Overlap handoff](../design/handoff.md) records the owner journeys.

| Journey | Observed in Chromium |
| --- | --- |
| Released result | Mira's agent accepted options 1 and 3. Jo's agent accepted 2 and 3. Both Desks showed **Option 3 agreed**. Opening either receipt showed the same proposal reference and receipt ID, and identified the other person. |
| Pending request | Mira saw **Sent for approval** and a withdrawal action. Jo saw the same proposal reference and option count, guidance to answer in her own agent, and a working decline action. After declining, her open-requests list was empty. |
| Directional permissions | Mira enabled **Allow Jo Penn to send me requests**, saved, and reloaded. Her change persisted. Jo's independently controlled permission retained its previous value. Mira could then turn her grant off. |
| Settings and agent controls | Settings exposed the processor decision and its saved effective time. The agent panel offered structured controls and directed the owner to their own agent for a private question. After a design correction, a connection scoped to friends, requests and receipts offered receipt lookup, friend listing and invitation inspection. |
| Keyboard and layout | Enter opened the desktop receipt with focus on Close. Escape returned focus to its trigger. At 320 CSS pixels the receipt dialog, Requests, Settings, Friends and Agents fit their viewport. Both identifiers wrapped inside the dialog. The receipt remained legible at 1440 pixels and agent controls at 390 pixels. |

This review used synthetic option numbers and a scripted model response. Live processor and deployment checks belong in the [qualification record](qualification.md). Earlier screenshots in this directory document the superseded visual study.

## Meeting coordination on November 24, 2026

The browser regression used two independent Chromium sessions with a local API, PostgreSQL and the decision worker. Aster used a 1280-pixel desktop viewport. Robin used a 320-pixel phone viewport.

| Owner journey | Result |
| --- | --- |
| Claim an identity | Aster signed up with an assigned handle and claimed `@aster` in Settings. Robin tried the same handle using different capitalization. The form focused the conflicted field, preserved the other signup values and accepted `@robin` on retry. |
| Add a friend | A partial handle returned no match. Pressing Enter with `@ROBIN` showed the name and handle. Sending required a second action. Robin accepted with the initially unchecked invitation permission enabled. Aster could then invite Robin. Robin still needed Aster's permission to send in the opposite direction. |
| Choose a receiver | Robin's request-and-receipt connection appeared in the receiving-agent selector. A linked receipt-only connection and linked Dots and Muse connections were absent. The form explained how to use the owner's private availability source and keep the connector running. The hosted fixtures completed local credential flows without contacting either provider. Saving survived reload. Clearing the selection removed the routing preference. |
| Follow a meeting | Both Requests views updated from **Pending** to **Awaiting result**, **Agreed** and **Booked**. The focused withdrawal action survived the first update. The original generic receipt, its option number and its proposal reference stayed out of this view. Both Desks showed **Booked**. |
| Layout | Reviewed phone captures of invitation acceptance, receiving-agent selection and booking, and a desktop capture of the released agreement. All four surfaces fit their viewport. |

This browser check sends synthetic host responses, including the sending agent's booking confirmation. It exercises the console's interpretation of that response. The local check creates no external invitation. Run it from `product/` with `node --test test/meeting-console.test.js`. Set `PV_CONSOLE_CAPTURE_DIR` to an existing directory to save screenshots. The [configuration handoff](meeting-console-design.md) describes the owner flow.

## Chat access and owner history

Two isolated local Chromium sessions paired one connection each. The receiving owner selected their connection in **Agents** and opened **Receive in a dedicated chat** on the matching incoming proposal. The request ID shown there attached the chosen invitation to a new local MCP process. The original sender and receiver chats both read the released five-field receipt. The two owner consoles showed the same result on desktop and phone, and the sender recovered it after signing back in following an API restart.

A fresh chat on each existing pairing listed zero receipts. Reading a known receipt ID failed. The previous owner-wide MCP resource was unavailable. This check used dedicated local chat processes and a synthetic room response. Run it from `product/` with `node --test test/browser.test.js`.

## Owner console polish · November 25, 2026

The dedicated design agent approved the implemented signup, Desk, Agents, Friends, Requests and Settings screens after reviewing the running app in Chromium with disposable PostgreSQL databases and synthetic owners.

- On a 390 × 844 phone viewport, the full signup button was visible before scrolling, including when an invitation code was required. Both processing choices were initially unselected. Correcting an invitation or handle retained the other field values.
- The two owners saw matching proposal references and released outcomes for agreement, no agreement and unavailable. The Desk directs each owner back to the chat that handled the request. Both clipboard copy and manual selection include the proposal reference. A new release preserved keyboard focus on Copy prompt.
- Accepting a friendship with the invitation permission unchecked left both directions off. Changing one direction and reloading preserved the other owner’s choice.
- Verification distinguished pairing from the first authenticated identity check. The receiving-agent action appeared only for eligible local connections with both request and receipt permissions.
- The designer checked 320, 390, 768 and 1280 CSS pixels, long names and handles, keyboard use and a 200% equivalent reflow with reduced motion. The sampled screens fit horizontally. At 320 pixels, invitation signup requires vertical scrolling.

Run `npm test` from `product/` for the automated browser and service checks. The design review used local connections and synthetic agent responses. Public hosting, live provider accounts and native screen readers were outside its scope.

## Signup agreement and editable handles

Signup places a single required, initially unchecked agreement above **Create account**. The Terms of Service and Privacy Notice links open the relevant sections of a separate public policy page. An owner can sign up directly or read either document and return to the form. The terms explain the authorization for OpenAI processing. Settings shows the accepted versions and the current processing preference separately.

The design uses PyPI’s required agreement checkbox with links after the account fields and GitHub’s placement of terms and privacy links by the signup action. [PyPI registration](https://pypi.org/account/register/) · [GitHub signup](https://github.com/signup)

The owner can change their public handle in Settings. A previous handle stays reserved, and both friendships and agent connections follow the account.

The designer verified direct signup on desktop and on an invitation-only phone viewport. Opening a policy link left the checkbox alone. Returning restored the fields and keyboard focus. A newer policy version cleared the previous check and required agreement again.

## Google sign-in

When credentials are configured, **Continue with Google** appears above the email form on signup and sign-in. The designer reviewed the returning-owner, new-owner, password-link and invitation-only screens at 1280, 390 and 320 pixels using synthetic identities. The review included switching Google accounts in another tab. The new account gets a fresh handle field and an unchecked agreement. Opening and returning from a policy page preserves the draft for the same sign-in attempt.

## Email verification

The email signup review used a local API, disposable accounts and simulated email delivery at 1280, 390 and 320 pixels. It covered receiving the link in a second browser, requesting another link after the cooldown, refreshing the inbox instructions, and opening a signup link while another owner is signed in. Visiting the link leaves the account uncreated until the recipient sets a password, chooses a handle and accepts the terms. The policy round trip retained the profile draft and returned keyboard focus to the form.

## Signed-out homepage

The scheduling example follows John and Jane as their personal agents find a time to meet. Two matte clay sheets identify John’s agent and a split periwinkle disc identifies Jane’s. Each mark follows its delegate into the conversation, appears beside its owner’s receipt and returns in the fresh room. The availability table uses the human owners’ names. Each agent interprets the option number on its receipt as Tuesday at 3 PM. Visitors can jump directly to the interactive example with a keyboard.

The designer reviewed the running app at widths of 1280, 390 and 320 CSS pixels. The full installation offers account creation and sign-in. The invitation-only build explains its limits beside the invitation action. The review also verified direct policy links, continuation into Dots setup, and the returning owner's route to Desk.

### Landing page comparison

| What a visitor needs to know | What changed on PocketVegas | Reference |
| --- | --- | --- |
| What happens after signup? | The signup action explains the first three steps. Connect your agent, add a friend by handle, and ask in your usual agent chat. The compatibility section identifies the agents tested for private requests. | [Cal.com explains setup using three concrete actions](https://cal.com/) |
| Can I see the product before deciding? | Visitors can inspect the fictional conversation and the two receipts by following the example from the main signup action. | [Tella shows its product in action](https://www.tella.com/) |
| Where does this link take me? | “See inside the sandbox” takes the visitor directly to the conversation and moves keyboard focus to its view selector. | [W3C guidance on link purpose in context](https://www.w3.org/WAI/WCAG22/Understanding/link-purpose-in-context.html) |

For a first-time visitor check, ask where they would type a request and whether Jane’s agent could retrieve the private remark afterward. Count unaided answers separately. This tests the onboarding and privacy messages independently.

Stripe’s homepage gives its headline room to breathe, then shows its products through examples such as a usage meter and a payment risk assessment. PocketVegas uses that approach for its own example. Two personal agents flank the sandbox above their delegates’ conversation. When playback starts, both delegates enter. Subsequent replies appear inside the sandbox. The next section leads with the agreed time. **Inspect both receipts** takes visitors directly to the records behind that result, including when they follow a shared `#home/receipts` link. [Stripe homepage](https://stripe.com/)

### Animated sandbox conversation

Visitors can play a four-turn conversation, step through it, or switch between **Inside the room**, **Both receipts**, and **Next room**. The entire exchange is readable at rest. The third reply deliberately introduces a fictional hospital appointment. Visitors can inspect what each connected agent received. Both receipts agree on option 2, and each names the other participant. A new room with the same two agents shows its starting message count.

The walkthrough replays a local qualification run with two disposable accounts and a scripted model provider. The dialogue displayed is the public script. The two receipts and the new room’s opening history count come from the running product. Playback runs locally in the browser. The regular signed-in receipt also explains what happens to room dialogue. [Repeat the verification](qualification.md#scheduling-conversation-containment)

### Dark theme

The landing page and owner console share a graphite canvas. Copper identifies John’s delegate and violet identifies Jane’s. The private remark carries an amber border and the label “Accidental overshare.” Mint highlights the agreed time, which also has a checkmark and an “Agreed” label in the table.

The designer checked all three sandbox views, signup, sign-in and the privacy notice at widths of 1280, 390 and 320 pixels. The checks included keyboard focus and reduced motion. Sampled text had at least 8.06:1 contrast on those screens. A separate check using a newly registered owner covered Desk, Agents, Friends, Requests and Settings at 1280 and 390 pixels. Sampled text on those screens had at least 7.30:1 contrast.

For exhausted invitations and owner-wide limits, the design agent supplied inline messages that identify the affected action and how to recover. The signup screen preserves the existing invitation input and keyboard focus. If an invitation is revoked after an email arrives, final signup returns the owner to the invitation entry screen.

## Dinner decisions and renewed processing consent

On November 26, the designer inspected the production Settings and Requests views at 1440 × 900 and 390 × 844 with synthetic owner responses. A stale preference prompted a new choice, with neither required radio selected. Saving an explicit approval then displayed the active preference. John’s outgoing row and Jane’s incoming row both showed **Time agreed** and directed the owner to their agent for the local time. Both widths fit without horizontal scrolling. The agent qualification separately checked authorization, the two actual receipts and each host’s local-time answer.

## Self-service account recovery and deletion

The signed-out sign-in form links to **Forgot password?**. The request acknowledgment works for an unknown address as well as a password account. A reset link opens a new-password form and submitting that form changes the password. The email token lives in tab memory after PocketVegas removes it from the address bar. Refreshing the form directs the owner back to their email.

**Settings → Your account → Delete account** sends a review link. The signed-in confirmation names the account, explains that shared requests and receipts disappear for both participants in PocketVegas, and offers **Keep my account** before **Permanently delete account**. Someone opening the email while signed out can authenticate in a separate tab and return, including after a Google redirect. A different account can switch identities without consuming the link.

The design review inspected the rendered reset and deletion states at 320 and 1280 CSS pixels in Ego Lite using synthetic data. At phone width the confirmation controls stack, the email wraps, and both choices fit the viewport. The browser regression passed keyboard submission, short-password validation, stale-link rejection, wrong-account protection, sign-in on a separate tab, cancellation and deletion. It used two synthetic verified owners, a disposable database and an in-memory email transport. Run it from `product/` with `node --test test/account-actions-browser.test.js`.

## First decision and per-friend delegate settings

On November 28, the designer inspected the current app in Ego Lite with a disposable PostgreSQL database and two synthetic owners. Desk and Requests both named the owner's verified Codex connection and offered the same dinner practice prompt. The prompt described the fictional partner and the real receipt. Selecting Meta Muse in the connection form offered the friend and invitation-management permissions supported by that host.

The friend editor distinguished permission to send a request from the data the owner's delegate may receive when a new room starts. On a fresh friendship the field preview contained only approved option numbers. The displayed daily request limit was 256. At 1280 CSS pixels the designer selected the opening statement with Space, entered a custom field and used Tab and Enter to add it. Focus returned to the field input and the preview showed both selections. Submitting via the daily limit control and Save preserved focus on Save. The page fit at 390 pixels and stacked the controls on the phone.

A separate repeat of the two-browser regression used 1280 × 860 and 320 × 740 viewports. It verified that incoming invitations and acceptance appeared while each owner kept their lookup text and focus. One owner allowed two field names and lowered the daily limit to three. The other owner's list stayed empty. A concurrent edit produced a reload action, preserved the unsaved limit and then loaded the current saved value. Both owners subsequently saw the same synthetic meeting progress through agreement and booking. Screenshots of the agreement and phone editor fit the viewport. The test passed without a browser page error.

The visual review used a signed-in synthetic connection. The native practice conversation, model dispatch and credential isolation have separate qualification checks. Repeat the browser regression with `node --test test/meeting-console.test.js` from the product directory.

## Changing permissions in chat and following up on a decision

The designer signed in to a disposable owner account in Ego Lite and inspected a Codex connection with permission to edit the delegate profile for Robin Flynn. In Agents, the friendship selector and the separate checkbox for changing delegate details fit a 320-pixel viewport. The Friends page named the connected agent and gave a sentence using Robin's handle. Selected fields appeared as “Dietary preferences” and “Free/busy availability.” The advanced field-name entry stayed available under a disclosure. The first phone pass caught an overflowing long handle and the internal name of the free/busy category. A repeat at 320 and 1280 CSS pixels verified the corrected labels and no horizontal overflow.

Two synthetic decisions released real receipts in the same local installation. Requests distinguished an agreed option from a decision with no shared choice. The no-agreement dialog showed the result, the friend, and “Would you like to try different options?” before its technical details. The reference and receipt IDs remained available by opening that disclosure with Enter. Escape returned focus to the same **View receipt** button. The dialog fit both viewport widths. The browser review used no live account or model. `node --test --test-concurrency=1 test/friend-permission.test.js test/meeting-console.test.js` independently exercised the permission and browser flows with synthetic owners.

## Signed-out homepage refresh · November 29, 2026

The independent designer reviewed the updated signed-out homepage against the live Rust `pv-api` and strict TypeScript bundle in Chromium at 1440 × 900 and 320 CSS pixel viewports. The hero thesis, interactive four-turn `<pv-sandbox-example>` walkthrough, and worked `Tuesday at 3 PM.` example stayed intact while the setup summary and editorial chapters were expanded to cover the built-in synthetic practice room, per-friend daily limits and delegate fields, plain-language permission confirmation in chat, the single-binary native Rust `pocketvegas` connector (including Linux `bubblewrap` protected chats and the Claude Desktop `.mcpb` extension), and the `pv-room-guest` Linux kernel isolation and `ZeroizeOnDrop` boundaries alongside explicit processor-consent disclosures. The first review pass caught a desktop hairline above the Privacy Notice link truncated at `64ch` and a split inline-code border when `pv-room-guest` wrapped at 320 pixels; both were corrected in `landing.css` and verified on a second capture pass with zero horizontal overflow and passing Playwright landing, walkthrough, and onboarding-mode checks (`product/web/tests/browser.test.ts`).

## Signed-in console usability & live SSE polish · November 29, 2026

The independent designer reviewed all five signed-in views (`Desk`, `Friends` / friend detail, `Agents`, `Requests`, and `Settings`) against the live Rust `pv-api` (including SSE `/api/v1/events`) and strict TypeScript bundle in Chromium at 1440 × 900, 390 × 844, and 320 CSS pixel viewports. Exercised states covered the collapsible 3-step Desk first-run checklist (`0 of 3` → `2 of 3` in `.desk-aside` after a practice receipt → automatic disappearance once all three steps complete), shareable `#friends/add/@handle` invite deep links with read-only lookup and `"Copied ✓"` feedback, the 2-column per-friend delegate permission matrix with tactile opt-in field toggles and live `Room boundary` preview (including truthful external-processor disclosure), OS-aware native connector downloads with collapsed terminal installer/daemon/doctor hints, live 1-second request release countdowns transitioning via SSE to released receipts without stealing focus, and Settings processing status badges. The first visual pass caught `.desk-aside > * + *` overriding `.setup-checklist` top border/padding, an inline `.text-button` distorting line height in `profileEditor` plus tight helper spacing beneath the focused daily-limit input, double hairlines between adjacent `.request-details` disclosures, and tight horizontal padding on checked Settings radio labels; all four were corrected and verified on a second capture pass alongside `requests-390.png` with zero horizontal overflow and all four Playwright suites passing.

A follow-up dogfooding fix on `#agents/link` and `#agent/:id` was also verified at 1440 × 900 and 390 × 844 across zero-friend (`codex` and `dots`) and with-friend states: per-friend permission delegation (`Manage permissions for one friend` and `Limits for sharing changes`) is omitted until the owner has an accepted friend—replaced by a quiet note pointing to **Agents → Manage**—stays hidden while unchecked once friends exist, and pre-selects only non-mutating core actions on initial linking so new owners can pair in one step without hitting a dead-end validation error.

## Simplified 3-step onboarding, default sharing rules & host-aware Desk · November 30, 2026

The independent designer reviewed the simplified local agent onboarding, allow-by-default sharing controls, Settings default rules, and host-aware Desk checklist in Chromium at 1440 × 900, 390 × 844, and 320 CSS pixel viewports against the live Rust `pv-api` and strict TypeScript bundle. Exercised states covered the 3-step pairing modal with the single `install.sh` Terminal command, app-specific restart steps (`Codex` and `Claude Desktop`), `Am I connected to PocketVegas?` confirmation prompt, and collapsed `Manual download & advanced options` fallback; the verified `#agent/:id` Readiness status bar (`MCP verified`, availability, incoming-request routing, and isolation chips); pre-checked incoming friend invitations with default-rules guidance; `#friend/:id` switching between `Using default rules` (with the five default delegate fields pre-populated) and `Custom restrictions` with `Reset to default rules` stacking full-width on narrow phones; the Settings `Default sharing rules` panel; removal of the stale OpenAI Dots caveat; and Desk Step 2 adapting gracefully for Meta Muse while supporting practice rooms on Codex, Claude Code, Claude Desktop, Antigravity, and OpenAI Dots. All four Playwright suites passed with zero page errors and zero horizontal overflow; the minor bottom-border polish on `.default-rules .request-details` above `.form-foot` was folded in before final build verification.

## Following up on a shared choice in the original chat

The designer exercised the shared-choice handoff with separate synthetic Alice and Robin accounts on a disposable local installation. Robin designated a Claude Code chat for Alice’s questions. Alice's Codex chat offered Thai, Sushi, and Tacos in that order. A second Codex chat offered Bookshop and Museum, then cancelled while Robin’s client was closed. When Robin resumed the original chat, only the dinner options appeared. A separate Claude chat tried to receive Alice’s offers and saw an empty result. [Chat design handoff](../design/handoff.md#a-shared-choice-in-chat)

Robin answered that Sushi worked and included a private reason in the local test prompt. Only the accepted label went into the tool call. After release, each original chat reported Sushi. Alice’s result contained no reason, and repeated reads yielded one matching receipt file per host. Unrelated chats on both hosts had zero receipts. The check used the installed Codex CLI and Claude Code with registered MCP connections. Codex invoked its tools through the app-server protocol. Claude’s model responses were scripted on loopback, so this verifies chat routing, recovery, and the data returned to the agent. Interpretation of unprompted human phrasing remains a separate user test. [Repeat the native check](../test/native-shared-choice.py)

## Universal agent connectors, remote MCP & Google Calendar free/busy · December 2, 2026

The independent designer reviewed the expanded agent linking, pairing, availability setup, and OAuth authorization screens in Chromium at 1440 × 900, 390 × 844, and 320 CSS pixel viewports against the live Rust `pv-api` and strict TypeScript bundle. Exercised states covered the grouped `<optgroup>` host picker on `#agents/link` (`Local desktop & IDE agents` including Cursor, Windsurf, VS Code / Copilot, Gemini CLI, and `Any local MCP agent`, plus `Cloud & remote MCP agents` led by `Any remote MCP agent`), the 3-step pairing dialogs for `Cursor` (with collapsed `Standard MCP config JSON`), `generic` (inline `mcpServers` JSON with horizontal code scroll), and `remote-mcp` (`MCP server URL`, OAuth 2.1 pairing code, and revocable 90-day Bearer token option), the verified `#agent/:id` `Calendar & availability setup` disclosure featuring read-only **Google Calendar free/busy** (`pocketvegas init-google-calendar`) alongside macOS Calendar, CalDAV, and agent-managed modes, and the host-aware standalone `/oauth/authorize` page displaying `Connect your AI agent`, client name (`Claude Web`), and verified return host (`claude.ai`). All four Playwright suites passed with zero page errors and zero horizontal overflow across all three viewport widths.

## Landing hero overhaul, console typography & mobile ergonomics · December 4, 2026

The dedicated design agent implemented and visually verified Slice 2 (`pocket-vegas-landing-console-polish-20261204`) alongside Slice 1’s `/oauth/authorize` UX updates in Chromium at 1440 × 900, 390 × 844, and 320 × 680 CSS pixel viewports against the live Rust `pv-api`, decision worker, native `pocketvegas` connector, and strict TypeScript Owner Console bundle (`ops/design-review/slice2/`).

- **Landing page (`index.html`, `landing.css`):** Replaced the 50/50 split hero with a centered, full-width display headline bleeding to `y = 0` beneath a borderless header, a balanced 22-word `#landing-setup` lede, and a single `Create account` CTA rising above a flattened single-surface `<pv-sandbox-example>` workbench (preserving the violet `.sandbox-receipt` + `overlap.webp` halftone art and `#example-start` / `#example-receipts-tab` keyboard targets). Raised all above-the-fold and table micro-text to `>= 13px`, updated `#first-decision` and `#agent-compatibility` for all nine local hosts, local read-only free/busy calendars (macOS Calendar, Google Calendar OAuth, CalDAV, agent mode), and universal Remote MCP (`/mcp`, OAuth 2.1 + PKCE + DCR, or revocable 90-day Bearer tokens), and removed all em-dashes from customer copy.
- **Owner Console craft (`overlap.css`, `views.ts`, `onboarding.ts`, `readiness.ts`, `requests.ts`, `app.ts`):** Preserved the single initially-unchecked required Terms & Privacy checkbox on `#signup` while keeping `.entry-aside` visible as a compact inline privacy note below the form on `<= 720px` phones. Consolidated duplicated `overlap.css` override blocks into a single canonical 4-step body typography scale (`22px / 16px / 14px / 13px`, zero `< 13px` text), stripped bordered box chrome from `.readiness-chip`, `.state-label`, and `.auth-option` while keeping test selectors intact, fixed `remoteMcpPairSteps()` so only Step 1 starts active (advancing to Step 2 when copying the MCP server URL), updated stale host copy across Desk/Readiness/Requests, and removed all eight console em-dashes.
- **Mobile ergonomics & `/oauth/authorize` verification:** Removed the dead `540px` rule that hid `Settings`, verified `>= 44px` tap targets on mobile `.nav a`, `.command-label .text-button`, and `dialog .close`, and verified `>= 16px` inputs on signup and pairing dialogs (preventing iOS Safari auto-zoom). Visually inspected `oauth-authorize-generic-{1440,390,320}.png` confirming the prominent `Connect Claude Web` heading, `Show code` toggle, `claude.ai` return notice, device-privacy reminder, and new-tab `Back to Agents` link.
- **Visual inspection pass:** Direct PNG review caught four polish items that were fixed and re-verified before sign-off: balanced the 2-line hero lede (`text-wrap: balance`), removed opacity fade-in from `dialog[open]` so pairing modals never ghost over background content, added rotated disclosure chevrons to flex-aligned `.request-details` / `.account-removal` summaries, and scoped mobile `.access i { display: none; }` strictly to `.friend-table` so `Requests to <friend>` keeps its status dot on phones. All five automated suites in `product/web/tests/` (`npm --prefix web run typecheck`, `build`, and `test`) passed with zero page errors and zero horizontal overflow.

### Auto-playing landing sandbox loop · December 4, 2026

Removed the bottom `.sandbox-controls` play/step bar and unused `#i-play` / `#i-pause` SVG symbols from [index.html](../public/index.html) and [landing.css](../public/assets/landing.css), and updated [sandbox-example.ts](../web/src/sandbox-example.ts) to auto-play the walkthrough infinitely on mount (`Inside the room` turns 1–4 -> `Both receipts` -> `Next room` -> `Inside the room`) with calm reading beats and subtle `opacity` stage transitions. Auto-advancing pauses on pointer hover, keyboard focus inside the sandbox, open receipt `<details>`, or hidden tabs (`visibilitychange`), cleans up all timers and listeners on disconnect, never steals keyboard focus, and renders all four dialogue lines at rest without auto-switching under `prefers-reduced-motion: reduce`. The three top tabs (`#example-start`, `#example-receipts-tab`, `Next room`) remain interactive and preserve identical panel height across all three views (`0` layout shift). Verified with `npm --prefix web run typecheck`, `build`, and `test` (5/5 suites passing) plus direct visual inspection of desktop (`1440 × 900`, `Inside the room` and auto-transitioned `Both receipts`) and mobile (`390 × 844`) captures in `ops/design-review/auto-loop/`.

## Remote-to-local receiving-agent routing · December 5, 2026

The dedicated design agent implemented and visually verified Slice 2 of `pocket-vegas-remote-local-interop-20261205` against the live Rust `pv-api` (migration `037`, `PUT /api/v1/me/incoming-agent`) and strict TypeScript Owner Console bundle in Chromium at `1440 × 900` and `390 × 844` CSS pixel viewports (`ops/design-review/remote-local-routing/`).

- **Eligibility & capability clarity:** Extended `HostCapabilities` (`readiness.ts`) and `canReceiveRequests()` (`onboarding.ts`) so linked `remote-mcp` and `dots` agents with `requests` + `receipts` scopes are eligible incoming receivers alongside all nine local connectors while Meta Muse remains excluded. Updated `chatAccessNote()`, `readinessBar()`, `ownerNextAction()`, `requestCard()`, and `incoming_agent_unavailable` copy to distinguish remote numbered friend decisions over HTTPS from local connectors (which also support shared shortlists and local calendar free/busy meetings), with zero em-dashes.
- **`#agents` & `#agent/:id` controls:** Added an unboxed `.state-label.on` active-receiver indicator on `#agents` rows (`Receiving numbered decisions` / `Receiving requests`), dynamic local-vs-remote `#receiving-help` text beneath the `#agents` selector, unboxed `Receiving requests` + `Numbered decisions over HTTPS` status items in `readinessBar()` for verified remote receivers, and direct `Set as receiving agent` / `Stop receiving here` forms (`>= 44px` tap targets) inside `.connection-routing` on `#agent/:id`.
- **Visual inspection pass:** Direct PNG review caught the `remote-mcp` `<select>` option label clipping slightly inside the sidebar and phone dropdown; shortened `remote-mcp` option text to `<name> (remote MCP)` and re-verified on `1440 × 900` and `390 × 844`. All six automated suites in `product/web/tests/` (`npm --prefix web run typecheck`, `build`, and `test`) passed with zero page errors, zero horizontal overflow, and zero `< 13px` text.
