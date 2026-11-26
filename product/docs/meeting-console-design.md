# One request from the owner's agent

After setup Aster says “Schedule a meeting for tomorrow at 3 PM with Robin” in their usual agent. The agent interprets the date, time zone and duration, identifies an accepted friend, and follows the request through agreement and booking. Robin chooses once which connected agent receives requests. Neither owner enters a proposal reference or numbers their choices.

## Configuration handoff

| Surface | Owner action and feedback |
| --- | --- |
| Signup | Require a unique public handle. Place one required agreement checkbox directly above Create account. Link each policy name to its section on the separate public Terms & Privacy page. A handle conflict returns the owner to the field with their account details preserved. |
| Settings | Show the current public handle for every agent on the account. An owner can change it here. The previous handle is retired. Terms acceptance and current processing permission appear separately. |
| Agents | Verify a connection using its existing host-specific flow. In Agents, explicitly choose which linked agent receives incoming requests. Offer local connections with request and receipt permissions, including generic local connectors. The form reminds the owner to attach their private availability source and keep the connector running. Hosted Dots and Muse connections support other workflows and do not appear in the receiving-agent list. Clearing this selection stops routing future requests to that connection. A verified connection or a saved routing preference does not mean the host is online. |
| Find a friend | Search by exact handle. Show the matched name and handle before sending. Let owners who already exchanged a share code use it in the same field. Point local name disambiguation in the agent back to distinct handles. Display handles in friend rows where names may repeat. |
| Accept an invitation | On the incoming request show a separate, initially unchecked choice, “Allow Aster to send me requests.” Accept saves the friendship and that choice together. Decline remains available without granting authority. Each owner can edit their own direction later. |
| Review progress | Show the peer and the bounded meeting status in Requests. Pending means waiting for the receiving agent, including while it is offline. Deciding means a decision is awaiting release. Agreed means both agents have agreed but the invitation is still unconfirmed. Only provider-confirmed booking may say Booked. Declined, expired, withdrawn and unavailable have distinct terminal labels. |

## Interaction details

Everyday scheduling stays in the original agent. The console has no private prompt composer, meeting editor or calendar connection. Keep private source data and reasons, proposed slot details and the local booking provider out of the console. Retain the existing generic decision receipt for earlier decisions. Keep search input keyboard accessible, preserve in-progress management actions during updates and show pending / agreed / booked in text wherever they appear.

The design extends the shipped Overlap console and its existing form, list and receipt patterns. The operator test uses two independent browser sessions, a handle change, duplicate-handle rejection, exact lookup, an acceptance with explicit permission, selection and clearing of an incoming connection, and desktop and phone checks of the status progression.
