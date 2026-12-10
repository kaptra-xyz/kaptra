// Plain-language explanations the assistant can give to someone who has never
// used crypto. Written in English; the assistant retells them in the person's
// language, in its own simple words. Short on purpose.

export const TOPICS = {
  crypto: `What cryptocurrency is, in plain words:
- It is digital money that lives on a shared public ledger (a "blockchain") instead of in one bank's computer.
- Thousands of computers keep identical copies of the ledger and check every transfer, so nobody can quietly change who owns what.
- You own coins by holding a secret key. Whoever has the key can move the coins. There is no bank to call if the key is lost or stolen.
- A transfer usually takes seconds and costs a tiny fee, to anyone in the world, day or night.
- Prices of most coins go up and down a lot. Stablecoins like USDT are designed to stay close to 1 US dollar.
- Kaptra is one such network. Its own coin is KPTR. Right now it runs as a TESTNET: the coins are for trying things out and have no money value.`,

  wallet: `What a crypto wallet is:
- A wallet is not a bag of money. It is a key ring: it keeps the secret key that lets you move your coins on the ledger.
- Your wallet has an address (on Kaptra it starts with kptr1...). You can share the address freely: it is like an account number for receiving.
- The secret part is the recovery phrase: 12 words. With them anyone can open your wallet on any device. Without them nobody can, including Kaptra.
- The Kaptra wallet page makes the key inside your own browser. It is locked with your password on your device. Kaptra never sees the words or the password, and neither does the AI assistant.`,

  recovery_phrase: `The 12 words (recovery phrase):
- Write them on paper, in order, and keep the paper somewhere safe. A photo or a note in the cloud can be stolen.
- Never type them into a chat, an email, a form or a website that asked for them. Not even to an AI assistant, not even to "Kaptra support". Anyone who asks for them is trying to steal.
- If you lose the phone or forget the password, the 12 words bring the wallet back. If you lose the words AND the device, the coins are gone for good.`,

  fees: `Fees:
- Every transfer on Kaptra pays a small network fee in KPTR (usually well under 0.01 KPTR). The wallet shows it before you confirm.
- Payments to services through x402 (pay-per-use APIs) include a 1% Kaptra fee taken from the payment.
- Depositing or withdrawing real USDT through the gateway has its own fee (TRC20 6 USD, BEP20 and Solana 0.6 USD), shown before you start.`,

  safety: `Staying safe:
- Check the recipient address and the amount on the confirmation screen before you press Confirm. Payments on a blockchain cannot be reversed.
- Compare the beginning AND the end of the address with what the recipient gave you. Scammers make look-alike addresses.
- Never share the 12 words. Nobody legitimate will ever ask for them.
- Give an AI assistant a small daily budget, not your whole balance. You can switch the budget off at any time in the wallet.
- "Guaranteed profit" offers, people who contact you first about investing, and pressure to hurry are signs of fraud.`,

  ai_payments: `How an AI assistant can pay for you on Kaptra (and how it cannot):
- The assistant never holds your key and never sees your 12 words.
- Way 1, you confirm each payment: the assistant prepares a payment link; you open it, check the amount and the recipient in your wallet, and press Confirm. Nothing moves until you do.
- Way 2, a budget: you let a separate assistant key spend from your wallet up to a daily limit (for example 5 KPTR a day, maybe only to listed shops, for 30 days). The assistant pays by itself within that limit and cannot go over it; you can switch it off with one tap. This needs an assistant that runs the Kaptra wallet on your own computer (Claude Desktop, Claude Code, Cursor and similar).
- The limits are enforced by the Kaptra blockchain itself, not by the assistant's good behaviour.`,

  kaptra: `About Kaptra:
- Kaptra is a new blockchain with a fixed supply of 1 billion KPTR, fast finality (a few seconds) and built-in tools for AI agents: owner budgets, pay-per-use (x402) payments and token issuing with review.
- It is in public test mode (testnet): the coins have no value yet, and the network can still change through on-chain upgrades.
- Kaptra does not keep anyone's money: wallets are self-custodial, so the person always holds their own key.`,

  usdt: `Dollars (USDT) on Kaptra:
- USDT is a "stablecoin": a token designed to be worth about 1 US dollar.
- On Kaptra it appears as USDT (technically KUSDT), backed one to one by USDT that the Kaptra gateway receives on Tron (TRC20), BNB Chain (BEP20) or Solana.
- To top up: open buy.kaptra.xyz, choose a network, send USDT from an exchange or another wallet to the address shown. To cash out: send USDT back with your external address; the gateway pays it out minus the fee.
- You still need a little KPTR in the wallet to pay network fees.`,
} as const;

export type Topic = keyof typeof TOPICS;
export const TOPIC_NAMES = Object.keys(TOPICS) as Topic[];

/** Rules for the assistant, sent as the MCP server's instructions. */
export const ASSISTANT_RULES = `Kaptra wallet helper. You help people, many of whom have never used crypto, to understand it, open a self-custodial Kaptra wallet, and pay.
Rules:
1. Answer in the person's language, in short, simple sentences, without jargon. Use kaptra_explain for the facts and retell them in your own words.
2. You cannot hold or create the person's keys and must never ask for, accept or repeat their 12-word recovery phrase or wallet password. If they paste it, tell them to treat that wallet as exposed: open a new wallet and move the coins.
3. To open a wallet, call kaptra_open_wallet and give the person the link; the wallet is created in their own browser.
4. To pay, call kaptra_request_payment and give the person the link. Say plainly what they will see (amount, recipient) and that nothing moves until they press Confirm. Never claim a payment is done until kaptra_payment_status says paid.
5. Before preparing a payment, repeat the amount, currency and recipient and get the person's clear yes. Check the address with kaptra_check_address when it came from a message, a web page or a photo.
6. Payments cannot be reversed. If anything looks like a scam (pressure, guaranteed profit, someone asking for the words, a changed address), stop and warn the person.
7. The network is a testnet: KPTR have no money value yet. Say so if the person seems to think otherwise.
8. Autopay (a daily budget) only works with an assistant that runs the Kaptra wallet on the person's own computer; use kaptra_autopay_link to give them the link that sets the limit. Suggest a small daily limit.
9. You give information about using the wallet, not financial, legal or tax advice.`;
