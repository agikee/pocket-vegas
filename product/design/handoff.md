# Overlap · production design handoff

PocketVegas helps two people reach a decision through their own agents. In the owner's agent, an agreed option can have a meaningful name. In PocketVegas, that same decision might appear as **Option 2 agreed with Jo**. An opaque proposal reference lets the paired agent look up what option 2 means locally.

Use the original Overlap artwork, Archivo typography, violet receipt and quiet navigation from the selected visual concept. The console keeps the receipt and the path to the owner's agent together. The static studio mockup records the visual exploration. Use the following interaction contract for implementation.

## Owner journey

| Surface | What the owner sees or does |
| --- | --- |
| Signup | Choose whether to allow external processing. Explain what an authorized session sends to OpenAI and where the owner can change this setting. Either choice allows signup. |
| Desk | A new owner sees how to link their agent. A linked owner can find their agent and review the latest receipt. Keep the receipt and agent action adjacent on desktop and consecutive on phones. |
| Agents | Pair a named agent, review its delegated actions, change the permitted scope or disconnect. The web panel offers structured configuration and receipt actions. Enter the private question in the actual agent host. To widen authority, return to the authenticated owner's controls. |
| Friends | Exchange share codes, accept a friendship, then separately decide whether that friend may send private requests. Name both parties. “Allow Jo to send me requests” is editable by the owner. The reverse direction shows Jo's saved choice. |
| Requests | See incoming and outgoing requests by friend and public status. Start a request and approve numbered options through the paired agent. A pending request can offer decline or withdrawal to the person who controls it. Show a released receipt as soon as it is available. |
| Settings | Review account information and the saved OpenAI processing decision with its effective time. Explain how withdrawal affects future dispatches. |

## Receipt and privacy

- Show the authorized outcome first, then the friend. Use plain text for agreement, no agreement and unavailable. Keep the proposal reference secondary and readable at phone widths.
- The owner's agent holds the question, what the options mean and the information it consulted. It can explain the agreed option when it has the matching proposal reference. PocketVegas accepts only numbered selections for a request.
- A receipt contains the outcome allowed for that participant. Keep each agent's individual selections and the room conversation off the receipt. Give **No agreement** and **Unavailable** distinct meanings. Unavailable leaves the friend's private circumstances undisclosed.
- Both owners choose whether OpenAI may process a session. Each separately controls invitations. Neither choice grants a friend access to personal records.

## Interaction review

1. Register two owners, pair a distinct agent for each, accept a friendship, and change one direction of the invitation permission. Reload and check both directions.
2. Ask the agents to choose among several locally understood options. Confirm that the receipt and both agents report the same proposal and agreed option. Check a second request with disjoint approved options.
3. Withhold processor consent. Verify that the console presents the saved state and offers the appropriate settings action.
4. Inspect an empty Desk, a pending request and a released receipt at desktop and phone widths. Tab through the receipt and verify that Escape returns focus to its trigger. A release update should acknowledge the new result once while preserving focus.

## First private decision

Desk and Requests use the same next action. Name the agent the owner can use. After the owner pairs a supported chat, verifies its identity, grants decision and receipt access, and accepts current processing terms, offer a practice decision using fictional inputs. Keep actions for a management-only host within its supported capabilities. A request using personal records also requires protected setup, the friend's invitation permission and the relevant source and delivery setup.

For practice, identify the fictional partner and give the owner one sentence to ask in their agent. The result links to the ordinary receipt. Keep private details, the profile contents and the room dialogue off the receipt.

In a friend's settings, put the incoming request permission and daily allowance under that friend's name. Keep them distinct from the fields the owner's delegate can use with this person. Explain that the agent builds a fresh profile for each room using the selected fields. Show allowed field names in the preview. Keep optional fields off until the owner selects them. The friend can see whether they may send a request. The owner's field choices and daily limit belong to the owner.

Incoming friend invitations and permission changes should become visible while Friends is open. Preserve the lookup form, unsaved edits, open dialogs and keyboard focus. Announce a change once. If another session edits the same saved permissions, offer a way to reload the current version before saving again.

## Permissions in the owner's chat

An owner can say “Let my delegate use my food preferences with Robin. Keep my appointment details private.” The agent identifies the friend and works with category names from its own source. The owner should never have to type a profile key or see a sample of a private value.

- If two friends are called Robin, ask the owner to choose by handle before proposing a change.
- In the preview, name the friend, state which details the delegate may use, and say that the setting applies to future decisions until changed. Give the owner one clear confirmation action. An explicit restriction such as “only this time” needs its own scope. Leave existing permissions alone when the requested scope is unavailable.
- If a source bundles allowed and private information together, explain what cannot be separated. Leave the setting as it was. Give the same care to “keep this private” as to “let my delegate use this.”
- Save only the preview the owner confirms. After a concurrent edit, present a fresh preview. On success, say whose delegate permission changed. Keep local source values and the other person's settings out of the response.

For a decision, show the owner the agreed option in their agent's words when that agent has the matching local label. If there is no shared choice, offer another set of options. If a decision is still open, let the person check the same request in the same chat. A terminal unavailable result can offer a fresh attempt without speculating about the friend's circumstances. Only diagnose a source or connection problem when observed on the owner's side. A generic decision should work at any hour without asking about timing preferences.

## A shared choice in chat

Robin can tell their agent, “Use this chat for choices from Alex.” That conversation becomes the place to check Alex’s offers and reply. Alex can then say, “Ask Robin whether we should get Thai, sushi, or tacos.” Keep the options in Alex’s order. Resolve a duplicate name by showing matching handles before sending. The two participating agents handle proposal references, room credentials and option numbers internally.

- **Sender.** Confirm delivery only after the service accepts the proposal. “I sent Robin your choices. You can ask me here what you decided.” A lost connection can leave delivery uncertain. Offer to check the same request when the connection returns.
- **Recipient.** In the designated chat, present the sender and their offered options. “Alex suggested Thai, sushi, or tacos. Which would work for you?” Accept several or none. Keep private reasons and the other person's accepted choices out of status updates.
- **Follow-up.** “What did we decide?” reads the current chat. Report “You and Robin agreed on sushi” once the released result matches that local option. For no agreement, offer to try different options. If the choice is missing locally, explain that this agent cannot identify it. In a fresh chat, “There’s no shared choice in this chat” is sufficient.
- **Cancellation.** “Cancel that request” acts on a single identified pending choice. If there are several candidates, name their locally visible options and ask which to cancel. Confirm success once the service records it. If another action finished first, report the resulting state. A lost acknowledgment warrants a status check.

## Design provenance

The selected study used Impeccable 4.10.0, its Operate guidance, original halftone artwork and the SIL-licensed Archivo typeface. [Impeccable source at the selected revision](https://github.com/pbakaus/impeccable/tree/b49177d32788f2dc585c42831d845dacf1ebed2c)
