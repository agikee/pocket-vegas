# Choose a café together

You and a partner will use PocketVegas to pick a fictional café. Use the browser, terminal, and private café card prepared for your seat. Work from your own card. You can ask the facilitator for help or stop at any point.

### Connect your agent

1. In your prepared browser, open the [staging console](https://127.0.0.1:4443). Create a test account using your assigned alias and test email. Choose a fresh password of at least 12 characters.
2. Read the processing notice and choose your preference. To take part in a decision, both partners need to allow processing. You can review or change your choice in **Settings**.
3. In **Agents → Link an agent**, name your agent. Select **Manage friends and inspect permissions**, **Create and answer decision requests**, and **Read decision receipts**. Choose **Create pairing code**.
4. In your prepared terminal, run the command below. Paste your one-time pairing code at the prompt. Return to the browser and choose **Check connection**.

   ```sh
   npm run agent -- pair https://127.0.0.1:4443
   ```

### Connect with your partner

**If your card says “Receive.”** In **Friends**, give your partner **Your share code**. Accept their friend request when it arrives. Open **Edit** for that friend, select **Allow [their name] to send me requests**, and save. Reload Friends if you are waiting for a request.

**If your card says “Send.”** In **Friends**, enter your partner’s share code and choose **Send request**. Continue when your partner has accepted the friendship and allowed invitations.

### Make your choice

In your own prepared terminal, run:

```sh
node test/cafe-tools.js
```

Your agent has the café list. The sender starts a request with their partner. The receiver finds the incoming request and answers it. In either role, select every café your card says you would accept. Keep your card at your seat.

After the receiver answers, open **Desk → View receipt** in your browser. The result usually takes just over a minute to appear. Tell the facilitator when you first see it. Then use your agent’s receipt action to look up what it means. Keep your interpretation to yourself until the facilitator asks.
