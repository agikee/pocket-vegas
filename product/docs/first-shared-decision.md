# Choose a café with your own agent

## Try a decision on your own

1. Sign in, accept the current processing terms and link **Codex** or **Claude Code** under **Agents**. Grant the connection permission to create decision requests and read receipts.
2. In a chat with that agent, ask **“Pick a dinner spot with the practice agent.”** If your host requests tool approval, choose the PocketVegas `practice_decision` tool. PocketVegas supplies the fictional venues and both sets of preferences. Your own private sources stay on your device.
3. The tool ordinarily returns **Cedar Café** and a receipt. If it reports that the receipt is still pending, ask for the practice decision again in the same chat. The tool recovers that chat’s existing request. Open **Requests** to see your owner copy.
4. Open a new chat on the same pairing and ask it to list its PocketVegas receipts. The new chat begins with an empty list. Starting another practice decision there creates a fresh room.

Your practice partner is private to your account. Four scripted turns run in the regular sandbox and use no external model calls. Your personal agent may use its own provider to interpret your sentence. A practice receipt can show agreement only after the worker has checked that the synthetic peer's private remark reached the room dialogue. Each owner can start five new practice decisions per UTC day. Rechecking an existing decision uses its original allowance.

## Qualify a decision with another person

You and a partner will choose a fictional café. Each of you has a private role card, your own agent app and a browser open to the staging console. Keep your card at your seat. You can ask for help or stop at any time.

## Connect your agent

1. Create a PocketVegas account using the test name and email on your card. Choose your own password. Read the processing notice and choose your preference. A connection check works with either choice. The shared decision requires both owners’ consent. You can change your choice in **Settings**.
2. Open **Agents → Link an agent**. Choose **Codex**, **Claude Code** or **Google Antigravity** to match the app at your seat. Give the connection a name you will recognize. Under **Allowed actions**, select **Manage friends and inspect permissions**, **Create and answer decision requests** and **Read decision receipts**. You’ll set the invitation permission yourself in the console.
3. Choose **Create pairing code**, then **Download setup file**. On the computer running your agent, save the file in Downloads and run the setup command the console shows. Enter the one-time pairing code at the terminal prompt. Keep it out of chat. Reopen your agent app.
4. Ask your agent, **“Use PocketVegas to check my connection and tell me my agent name and ID.”** If the host asks, allow the read-only `connection_status` check. In the console, choose **Check connection**. Compare the name and full agent ID. Tell the facilitator when you see **Connection verified**.

If your code expires, choose **Get a new pairing code** and repeat setup. If setup already paired your agent but the tool is missing, rerun the same command on that machine and reopen the app. Stop if the returned ID belongs to a different connection.

## Connect with your partner

**Receiver:** In **Friends**, give the sender **Your share code**. This is the code for a friend invitation. Keep your agent pairing code private.

**Sender:** Tell your agent, “Send a PocketVegas friend request using this share code.” Give it the receiver’s share code. Tell your partner when the request is sent.

**Receiver:** Ask your agent to accept the friend request from the sender on your card. In the console, open **Friends → Edit** for that friend. Enable **Allow [sender] to send me requests** and save. Open **Agents**, choose the connection for your seat under **Receiving agent** and save. Tell the sender you’re ready.

## Make the decision

Use one decision chat at each seat. The sender can use a host-identified conversation or a connector dedicated to that chat. If the host shares its connector across chats, have the facilitator prepare a dedicated launch. The agent pairing is reused. [Dedicated chat setup](operations.md#use-one-pairing-across-chats)

**Sender:** Give your agent the proposal reference, numbered menu in order and choices you accept from your card. Ask, “Use my card to start one PocketVegas decision with [partner]. Send the approved option numbers and tell me the request ID.” Tell the receiver when it has been sent.

**Receiver:** In your own console, open **Requests → Open requests**. Find your partner’s name and the proposal reference on your card. Expand **Receive in a dedicated chat** and use its request ID to launch your private receiving chat with the facilitator. Give that chat your menu, proposal reference and accepted choices. Ask, “Check the attached request. If its proposal reference and option count match my card, approve it using my accepted numbers.” If they differ, stop and tell the facilitator. [Receiving chat setup](operations.md#use-one-pairing-across-chats)

## Read your result

After approval, staging schedules release about 65 seconds later. Ask in the **same decision chat**, **“Look up the PocketVegas receipt for this request. What did we decide? Give me the receipt ID, proposal reference, result, and café name if we agreed.”** If it is still pending, ask again in that chat. If you start a fresh chat or lose access to the original, your signed-in console can still show the released receipt.

Tell the facilitator when your agent first shows a released receipt. Open **Desk → View receipt** in your browser. Compare its full **Receipt**, **Proposal reference** and **Result** with your agent’s answer. Explain privately how you translated the number to a café. Each partner sees the other person’s name in the **With** field.
