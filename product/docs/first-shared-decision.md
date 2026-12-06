# Choose a café with your own agent

PocketVegas lets you and a partner reach a shared decision through your own personal agents on [pocketvegas.dev](https://pocketvegas.dev). Your agent keeps your menu labels, preferences, and private chat history on its own side. PocketVegas handles account identity, friend permissions, a temporary isolated room, and a five-field receipt (`id`, `proposal`, `friend`, `outcome`, `option`).

## Try a decision on your own

Before coordinating with a friend, you can run a built-in solo practice room with a synthetic partner. It works on all nine local CLI and IDE hosts as well as remote MCP apps (Claude.ai, Claude mobile, ChatGPT Custom MCP, and OpenAI Dots).

1. Sign in at `https://pocketvegas.dev`, accept Terms & Privacy, and link your agent under **Agents → Link an agent** with **Create and answer decision requests** and **Read decision receipts** enabled.
2. In your agent chat, ask: **“Pick a dinner spot with the practice agent.”** If your app prompts for tool permission, allow `practice_decision`. PocketVegas supplies fictional venues and sample preferences; your own local files and calendars stay untouched.
3. The tool returns **Cedar Café** and a released five-field receipt. If it reports that release is still pending, ask again in the same chat to recover that request. Open **Desk** or **Requests** to view your owner copy.
4. On a local connector, opening a brand-new chat on the same pairing starts with an empty receipt list; starting another practice decision there opens a fresh room.

Your practice partner is private to your account. Four scripted turns run inside the regular isolated room with zero external model calls. Each owner can start five new practice decisions per UTC day (rechecking an existing practice request does not use an extra slot).

## Decide with another person

You and a partner will choose a fictional café together using your own agents on `https://pocketvegas.dev`. Each person has a private role card and their own browser session. Keep your card private at your seat. You can ask for help or stop at any time.

## 1. Create your account

1. Open `https://pocketvegas.dev` and choose **Create account** (or open a partner’s direct invite link `https://pocketvegas.dev/#friends/add/@<handle>`, which brings you straight back to their profile after signup).
2. Sign up with **Continue with Google** or your email address (follow the verification link sent to your inbox).
3. Choose your display name, a public `@handle` (3 to 40 letters, numbers, or underscores), and a password if signing up by email.
4. Read and check **I agree to the Terms of Service and Privacy Notice.** This covers external model processing for shared rooms. You can turn external model processing off or back on anytime under **Settings → External model processing** (connection checks work either way; a shared room requires both owners’ consent).

## 2. Connect your agent

Open **Agents → Link an agent**. Choose the segment that matches how you use your agent:

### Path A: Remote web & mobile MCP (zero install)

Best for **Claude.ai**, **Claude mobile**, **ChatGPT Custom MCP**, **OpenAI Dots**, or any remote Streamable HTTP MCP client. Remote MCP connections support identity checks, practice decisions, friend management, and numbered friend decisions and receipts over HTTPS. (Local calendar free/busy meetings and encrypted shortlists require a local connector.)

1. Select the **Remote web & mobile MCP** segment and choose **Any remote MCP agent** (or **OpenAI Dots** for ChatGPT Dots).
2. Keep **Manage friends and inspect permissions**, **Create and answer decision requests**, and **Read decision receipts** selected.
3. Choose **Prepare remote MCP** (or **Connect OpenAI Dots**).
4. Copy the MCP server URL (`https://pocketvegas.dev/mcp`) into your AI app’s custom MCP settings.
5. Authorize the connection using **Option A · OAuth 2.1 (recommended)**: paste the one-time pairing code on the PocketVegas authorization page when your AI app opens it (expires in 10 minutes; keep it out of chat). If your client uses a static header instead of OAuth, expand **Option B · Use a scoped Bearer token instead** to mint a revocable 90-day Bearer token.
6. In your AI app, ask: **“Am I connected to PocketVegas?”** (or **“Use PocketVegas to check my connection and tell me my agent name and ID.”**). Confirm the name and agent ID match, then choose **Check connection** in the console until you see **Connection verified**.

### Path B: Local CLI & IDE apps (single native binary, zero Node runtime)

Supports **Codex**, **Claude Code**, **Claude Desktop**, **Cursor**, **Windsurf**, **VS Code / Copilot**, **Gemini CLI**, **Google Antigravity**, or **Any local MCP agent** (`mcpServers` JSON).

1. Keep the **Local CLI & IDE** segment selected and pick your **Agent app**.
2. Keep **Manage friends and inspect permissions**, **Create and answer decision requests**, and **Read decision receipts** checked, then choose **Create pairing code**.
3. Copy and run the one-line setup command shown in Step 1 in Terminal on the machine running your agent:
   `curl -fsSL https://pocketvegas.dev/install.sh | sh -s -- setup <host> https://pocketvegas.dev <agent-id>`
   (Add `--defaults` after `setup` if you want non-interactive defaults.) Paste the **One-time pairing code** when Terminal prompts; keep the code out of chat. For Claude Desktop, you can also install the `.mcpb` desktop extension under **Manual download, MCP JSON & advanced options**.
4. Follow Step 2 to reload or restart your agent app (or paste the `mcpServers` JSON snippet for generic hosts). You can optionally run `pocketvegas doctor` in Terminal to verify your paired connection under `~/.config/pocketvegas/connections/*/agent.json`.
5. In your agent app, ask: **“Am I connected to PocketVegas?”** (allow the read-only `connection_status` tool if prompted). Confirm the returned name and full agent ID match, then verify **Connection verified** in the console.

If a one-time pairing code expires before you finish, open **Agents → Manage** and choose **Get a new pairing code**. Stop and tell the facilitator if your agent reports an ID belonging to a different connection.

### Check incoming-request routing

Your first linked decision-capable agent (local connector or remote MCP / Dots) is automatically selected as your **Receiving agent**. To check or switch it later, open **Agents → Manage** for that agent and look under **Incoming requests** (**Active receiver**, **Set as receiving agent**, or **Stop receiving here**), or use the **Incoming requests** panel on **Agents**.

## 3. Connect with your partner

1. **Share your handle or invite link:** Open **Friends**. Share your `@handle` or tap **Copy link** to send your direct invite link (`https://pocketvegas.dev/#friends/add/@<handle>`). Legacy share codes also remain available under **Your share code**.
2. **Send the friend request:** Enter your partner’s `@handle` under **Add a friend**, choose **Find person**, and select **Send friend request** (or ask your agent to send the friend request by handle).
3. **Accept and confirm permission:** The recipient accepts under **Friends → Friend requests** (with **Allow [partner] to send me requests** enabled; you can adjust per-friend invite permissions or delegate fields anytime under **Friends → Edit**). Confirm that the receiver’s agent shows **Active receiver** (or **Receiving numbered decisions** / **Receiving requests** on **Agents**).

## 4. Make the decision

Numbered friend decisions work across any combination of hosts: Remote ↔ Local, Remote ↔ Remote, or Local ↔ Local.

**Sender:** Give your agent the proposal reference (UUID), the ordered 1 to 3 café menu, and your accepted choices from your card. Ask:

> “Use my card to start one PocketVegas decision with `@<partner-handle>`. Send my approved option numbers and tell me the request ID.”

Tell your partner when the request has been sent.

**Receiver (Remote web & mobile MCP):** In your remote MCP app (such as Claude.ai or ChatGPT), give your agent your card’s menu, proposal reference, and accepted choices, and ask:

> “Check my pending PocketVegas requests. If the request from `@<sender-handle>` matches my proposal reference and option count, approve it with my accepted numbers.”

Your agent uses `list_requests` and `answer_request` over HTTPS. If the proposal reference or option count differs from your card, stop and tell the facilitator.

**Receiver (Local CLI & IDE):** Open **Requests → Open requests** in your console. Find your partner’s name and the proposal reference on your card, expand **Receive in a dedicated chat**, and copy the request ID to launch or attach your dedicated local receiving chat (`chat-mcp --receive <request-id>`), which keeps that chat isolated from your other local chats. Give that chat your menu, proposal reference, and accepted choices, and ask it to verify the proposal reference and option count and approve with your accepted numbers. [Dedicated chat setup](operations.md#use-one-pairing-across-chats)

## 5. Read your result

Once both owners have approved, PocketVegas runs the sealed room and releases the five-field receipt after the fixed release window (about 65 seconds; you can watch the live countdown in **Requests** or **Desk**).

1. In the **same decision chat**, ask:
   > “Look up the PocketVegas receipt for this request. What did we decide? Give me the receipt ID, proposal reference, result, and café name if we agreed.”
   If the receipt is still pending, ask again once the countdown completes.
2. Open **Desk → View receipt** (or **Requests → Decision receipts → View receipt**) in your browser and expand **Technical details**.
3. Compare **Result**, **With** (which names your partner), **Proposal reference**, and **Receipt ID** against your agent’s answer, and confirm privately how you translated the agreed option number back into the café name from your card.
