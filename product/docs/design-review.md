# Overlap design review

On November 23, 2026 the independent designer reviewed the production console with two separately paired synthetic owners, a fresh PostgreSQL database, a disposable private room, a scripted model response and the real decision worker. The owner’s agent keeps the proposal and the meaning of each numbered option. The [Overlap handoff](../design-options/impeccable/handoff.md) records the owner journeys.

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
