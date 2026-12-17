#!/usr/bin/env node
// MCP wallet for AI agents on Kaptra. The agent's key holds no money: it pays
// from the owner's balance, only within the limits the owner set on chain.
//
// Settings (environment):
//   KAPTRA_RPC                 node RPC, default https://rpc.kaptra.xyz (public testnet)
//   KAPTRA_AGENT_MNEMONIC      the agent key's words (or KAPTRA_AGENT_MNEMONIC_FILE)
//   KAPTRA_OWNER               owner address; default: the first owner that granted this agent
//   KAPTRA_MAX_PAYMENT_KPTR    optional extra cap per payment, checked before the chain's own limits
//   KAPTRA_X402_MAX_KPTR       highest price kaptra_fetch_paid pays without being told a higher one (default 1)
//   KAPTRA_MAX_TOKENS_PER_DAY  how many tokens this agent may create in 24 hours (default 1, 0 = none)
//   KAPTRA_REVIEW_URL          token review service (default https://tokens.kaptra.xyz)
//   KAPTRA_AGENT_NAME          optional: which agent or model this is, sent with review applications
// USDC on Circle's Arc (optional, x402 "exact" with EIP-3009; Arc is off without a key):
//   KAPTRA_ARC_KEY             the agent's 0x private key on Arc (or KAPTRA_ARC_KEY_FILE: made there if missing)
//   KAPTRA_ARC_NETWORK         eip155:5042002 (Arc testnet, default) or eip155:5042 (Arc mainnet)
//   KAPTRA_ARC_RPC             default the network's public RPC
//   KAPTRA_ARC_USDC            the USDC contract (default Arc's 0x3600…0000)
//   KAPTRA_ARC_MAX_PER_PAYMENT_USDC  owner's limit per payment (default 0.1)
//   KAPTRA_ARC_DAILY_USDC      owner's limit per rolling 24 hours (default 1)
//   KAPTRA_ARC_ALLOW           optional comma list of 0x sellers this agent may pay
//   KAPTRA_ARC_BUDGET_FILE     where spending is counted (default next to the key file, or ~/.kaptra/arc-budget.json)
// On Arc the limits are kept by this server, not by a chain module: fund the
// agent's Arc address only with what it may spend.
//
// Without any owner grant the wallet still works for tokens: the agent then
// pays fees and gas from its own address.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { DEFAULT_WALLET_URL, budgetLink } from "./requests.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { KaptraPayer, PaymentRefused, readSettlement, wrapFetch, EvmPayer, SpendBudget, BudgetExceeded, newEvmKey, usdcToUnits, unitsToUsdc, X402Payer } from "kaptra-pay/client";
import { evmNetworkInfo, ARC_TESTNET } from "kaptra-pay";
import { homedir } from "node:os";
import { join } from "node:path";
import { KaptraAgent, newAgentMnemonic, kptrToUkptr, ukptrToKptr, toBaseUnits, PREFIX, DENOM } from "./client.js";
import { KaptraReview, REJECT_REASONS, PENDING_REASONS, DEFAULT_REVIEW_URL } from "./review.js";

const env = process.env;
const rpc = env.KAPTRA_RPC ?? "https://rpc.kaptra.xyz"; // public testnet by default
// KAPTRA_AGENT_MNEMONIC_FILE that does not exist yet: make a new assistant key
// there (only on this computer, readable by this user only). The key holds no
// money; the person gives it a budget with the link kaptra_wallet_info shows.
if (!env.KAPTRA_AGENT_MNEMONIC && env.KAPTRA_AGENT_MNEMONIC_FILE && !existsSync(env.KAPTRA_AGENT_MNEMONIC_FILE)) {
  const k = await newAgentMnemonic();
  mkdirSync(dirname(env.KAPTRA_AGENT_MNEMONIC_FILE), { recursive: true });
  writeFileSync(env.KAPTRA_AGENT_MNEMONIC_FILE, k.mnemonic + "\n", { mode: 0o600 });
  console.error(`kaptra-mcp: new assistant key ${k.address} saved in ${env.KAPTRA_AGENT_MNEMONIC_FILE}`);
}
const mnemonic = env.KAPTRA_AGENT_MNEMONIC ?? (env.KAPTRA_AGENT_MNEMONIC_FILE ? readFileSync(env.KAPTRA_AGENT_MNEMONIC_FILE, "utf8") : "");
if (!mnemonic.trim()) {
  console.error("kaptra-mcp: set KAPTRA_AGENT_MNEMONIC or KAPTRA_AGENT_MNEMONIC_FILE (a path; a new key is made there if the file does not exist)");
  process.exit(1);
}
const walletUrl = env.KAPTRA_WALLET_URL ?? DEFAULT_WALLET_URL;
const maxPayment = env.KAPTRA_MAX_PAYMENT_KPTR ? BigInt(kptrToUkptr(env.KAPTRA_MAX_PAYMENT_KPTR)) : undefined;

let agentP: Promise<KaptraAgent> | undefined;
const agent = () => (agentP ??= KaptraAgent.connect({ rpc, mnemonic }));
async function owner(a: KaptraAgent): Promise<string> {
  if (env.KAPTRA_OWNER) return env.KAPTRA_OWNER;
  const gs = await a.grantsByAgent(a.address);
  if (!gs.length) throw new Error(`nobody has granted a budget to ${a.address} yet`);
  return gs[0].owner;
}
// the owner whose budget pays, or none: then the agent uses its own money
async function ownerOrSelf(a: KaptraAgent): Promise<string | undefined> {
  if (env.KAPTRA_OWNER) return env.KAPTRA_OWNER;
  return (await a.grantsByAgent(a.address))[0]?.owner;
}
const kptr = (cs: { denom: string; amount: string }[]) => (cs.length ? cs.map((c) => `${ukptrToKptr(c.amount)} KPTR`).join(", ") : "no limit");
const text = (o: unknown) => ({ content: [{ type: "text" as const, text: typeof o === "string" ? o : JSON.stringify(o, null, 2) }] });
const fail = (e: unknown) => ({ ...text(`error: ${e instanceof Error ? e.message : String(e)}`), isError: true });
const address = z.string().regex(new RegExp(`^${PREFIX}1[0-9a-z]{38,58}$`), "a kptr1... address");
const amount = z.string().regex(/^\d+(\.\d{1,6})?$/, "a KPTR amount like 2.5");

const server = new McpServer({ name: "kaptra-wallet", version: "0.2.0" });

server.registerTool("kaptra_wallet_info", {
  description: "Shows this agent's Kaptra wallet: its address, whose money it spends, the limits (per payment, per day, allowed recipients, expiry) and how much is left today.",
  inputSchema: {},
}, async () => {
  try {
    const a = await agent(); const o = await ownerOrSelf(a);
    const setup = { budget_link: budgetLink(walletUrl, { agent: a.address, daily: "5", per: "2", days: 30, label: "AI assistant" }), tell_the_person: "Open this link in your Kaptra wallet to let me pay up to 5 KPTR a day (2 per payment) for 30 days. You can change the numbers in the link or switch it off any time." };
    if (!o) return text({ agent: a.address, grant: "none yet", ...setup });
    const st = await a.grant(o, a.address);
    if (!st) return text({ agent: a.address, owner: o, grant: "none", ...setup });
    const g = st.grant;
    return text({
      network: await a.chainId(), agent: a.address, owner: o, label: g.label || undefined,
      per_payment_limit: kptr(g.perPaymentLimit), daily_limit: kptr(g.dailyLimit),
      spent_today: kptr(st.spentToday), left_today: g.dailyLimit.length ? kptr(st.remainingToday) : "no limit",
      allowed_recipients: g.allowedRecipients.length ? g.allowedRecipients : "any",
      expires: g.expiresAt ? new Date(Number(g.expiresAt) * 1000).toISOString() : "never",
      owner_balance: `${ukptrToKptr(await a.balance(o))} KPTR`,
      local_cap_per_payment: maxPayment !== undefined ? `${ukptrToKptr(maxPayment)} KPTR` : undefined,
    });
  } catch (e) { return fail(e); }
});

server.registerTool("kaptra_check_payment", {
  description: "Checks, without paying, whether a payment in KPTR to a recipient fits the owner's limits.",
  inputSchema: { recipient: address, amount_kptr: amount },
}, async ({ recipient, amount_kptr }) => {
  try {
    const a = await agent(); const u = kptrToUkptr(amount_kptr);
    if (maxPayment !== undefined && BigInt(u) > maxPayment) return text({ ok: false, reason: `over the local cap of ${ukptrToKptr(maxPayment)} KPTR` });
    return text(await a.checkPayment(await owner(a), recipient, u));
  } catch (e) { return fail(e); }
});

server.registerTool("kaptra_pay", {
  description: "Pays a recipient in KPTR from the owner's money, within the owner's limits. Returns the transaction hash. Use reference for an order or invoice id.",
  inputSchema: { recipient: address, amount_kptr: amount, reference: z.string().max(256).optional() },
  annotations: { destructiveHint: true, idempotentHint: false },
}, async ({ recipient, amount_kptr, reference }) => {
  try {
    const a = await agent(); const u = kptrToUkptr(amount_kptr);
    if (maxPayment !== undefined && BigInt(u) > maxPayment) throw new Error(`over the local cap of ${ukptrToKptr(maxPayment)} KPTR`);
    const res = await a.pay({ owner: await owner(a), recipient, ukptr: u, reference });
    return text({ paid: `${amount_kptr} KPTR`, recipient, tx: res.transactionHash, height: res.height, gas_used: Number(res.gasUsed) });
  } catch (e) { return fail(e); }
});

const x402Max = BigInt(kptrToUkptr(env.KAPTRA_X402_MAX_KPTR ?? "1"));
let payerP: Promise<KaptraPayer> | undefined;
const payer = async () => (payerP ??= (async () => KaptraPayer.connect({ rpc, mnemonic, owner: await owner(await agent()) }))());

// ---------------------------------------------------------------- Arc (USDC)
const arcKeyFile = env.KAPTRA_ARC_KEY_FILE;
if (!env.KAPTRA_ARC_KEY && arcKeyFile && !existsSync(arcKeyFile)) {
  const k = newEvmKey();
  mkdirSync(dirname(arcKeyFile), { recursive: true });
  writeFileSync(arcKeyFile, k.privateKey + "\n", { mode: 0o600 });
  console.error(`kaptra-mcp: new Arc key ${k.address} saved in ${arcKeyFile}`);
}
const arcKey = (env.KAPTRA_ARC_KEY ?? (arcKeyFile ? readFileSync(arcKeyFile, "utf8") : "")).trim();
const arcNetwork = env.KAPTRA_ARC_NETWORK ?? ARC_TESTNET.network;
const arcInfo = evmNetworkInfo(arcNetwork);
const arcUsdc = (env.KAPTRA_ARC_USDC ?? arcInfo?.usdc) as `0x${string}` | undefined; // the USDC contract (override for other EVM networks)
const arcPayer: EvmPayer | undefined = arcKey ? new EvmPayer({
  privateKey: arcKey as `0x${string}`, network: arcNetwork, rpc: env.KAPTRA_ARC_RPC,
  budget: new SpendBudget({
    perPayment: BigInt(usdcToUnits(env.KAPTRA_ARC_MAX_PER_PAYMENT_USDC ?? "0.1")),
    daily: BigInt(usdcToUnits(env.KAPTRA_ARC_DAILY_USDC ?? "1")),
    allowPayTo: (env.KAPTRA_ARC_ALLOW ?? "").split(",").map((x) => x.trim()).filter(Boolean),
  }, env.KAPTRA_ARC_BUDGET_FILE ?? (arcKeyFile ? `${arcKeyFile}.budget.json` : join(homedir(), ".kaptra", "arc-budget.json"))),
}) : undefined;
const usdcAmount = z.string().regex(/^\d+(\.\d{1,6})?$/, "a USDC amount like 0.05");

server.registerTool("kaptra_fetch_paid", {
  description: "Fetches a URL, and if the service answers HTTP 402 Payment Required (x402), pays it and fetches again: in KPTR on Kaptra from the owner's budget, or in USDC on Circle's Arc within the owner's Arc limits (when an Arc key is set). Refuses prices above max_kptr / max_usdc. Returns the status, the body (first 20000 characters) and the payment receipt.",
  inputSchema: {
    url: z.string().url(),
    method: z.enum(["GET", "POST", "PUT", "DELETE", "PATCH"]).optional(),
    body: z.string().max(100_000).optional(),
    content_type: z.string().optional(),
    max_kptr: amount.optional(),
    max_usdc: usdcAmount.optional(),
    prefer: z.enum(["kaptra", "arc"]).optional(),
  },
  annotations: { destructiveHint: true, idempotentHint: false, openWorldHint: true },
}, async ({ url, method, body, content_type, max_kptr, max_usdc, prefer }) => {
  try {
    let cap = max_kptr !== undefined ? BigInt(kptrToUkptr(max_kptr)) : x402Max;
    if (maxPayment !== undefined && maxPayment < cap) cap = maxPayment;
    const payers: X402Payer[] = [];
    let kaptraErr: unknown;
    try { payers.push(await payer()); } catch (e) { kaptraErr = e; payerP = undefined; }
    const maxAmount: Record<string, string> = { ukptr: cap.toString() };
    if (arcPayer && arcUsdc) {
      const budgetCap = arcPayer.budget!.limits.perPayment;
      const u = max_usdc !== undefined ? BigInt(usdcToUnits(max_usdc)) : budgetCap;
      maxAmount[arcUsdc] = (u < budgetCap ? u : budgetCap).toString();
      if (prefer === "arc") payers.unshift(arcPayer); else payers.push(arcPayer);
    }
    if (!payers.length) throw kaptraErr ?? new Error("no wallet to pay with");
    let paid: { price: string; payTo: string; network: string } | undefined;
    const f = wrapFetch(fetch, payers, {
      maxAmount,
      onPayment: ({ requirements: r }) => {
        paid = { price: r.network.startsWith("eip155:") ? `${unitsToUsdc(r.amount)} USDC` : `${ukptrToKptr(r.amount)} KPTR`, payTo: r.payTo, network: r.network };
      },
    });
    const res = await f(url, { method: method ?? (body ? "POST" : "GET"), body, headers: content_type ? { "content-type": content_type } : undefined });
    const s = readSettlement(res);
    const t = await res.text();
    const explorer = paid?.network.startsWith("eip155:") && s?.transaction ? `${evmNetworkInfo(paid.network)?.explorer}/tx/${s.transaction}` : undefined;
    return text({
      status: res.status,
      payment: paid ? { ...paid, tx: s?.transaction, ok: s?.success ?? false, explorer } : "none",
      body: t.length > 20_000 ? t.slice(0, 20_000) + "…" : t,
    });
  } catch (e) {
    return fail(e instanceof PaymentRefused || e instanceof BudgetExceeded ? new Error(`not paid: ${e.message}`) : e);
  }
});

server.registerTool("kaptra_arc_wallet", {
  description: "Shows this agent's USDC wallet on Circle's Arc: address, network, USDC balance, the owner's limits (per payment, per day, allowed sellers) and how much is left today. Arc payments go to x402 services that take USDC on Arc.",
  inputSchema: {},
  annotations: { readOnlyHint: true },
}, async () => {
  try {
    if (!arcPayer || !arcUsdc) return text({ arc: "off", how_to_enable: "set KAPTRA_ARC_KEY_FILE to a path (a new key is made there) and restart the MCP server" });
    const b = arcPayer.budget!;
    const balance = await arcPayer.usdcBalance(arcUsdc).then(unitsToUsdc).catch((e: any) => `unknown (${e?.shortMessage ?? e?.message ?? e})`);
    return text({
      network: `${arcInfo?.name ?? "EVM"} (${arcNetwork})`, address: arcPayer.address, usdc_balance: balance,
      per_payment_limit: `${unitsToUsdc(b.limits.perPayment)} USDC`, daily_limit: `${unitsToUsdc(b.limits.daily)} USDC`,
      left_today: `${unitsToUsdc(b.left())} USDC`, allowed_sellers: b.limits.allowPayTo?.length ? b.limits.allowPayTo : "any",
      explorer: arcInfo ? `${arcInfo.explorer}/address/${arcPayer.address}` : undefined,
      fund_it: arcInfo?.testnet !== false ? "test USDC: https://faucet.circle.com (choose Arc Testnet, paste the address)" : "send USDC on Arc to the address",
    });
  } catch (e) { return fail(e); }
});

server.registerTool("kaptra_balance", {
  description: "Shows the KPTR balance of an address (default: the owner this agent spends from).",
  inputSchema: { address: address.optional() },
  annotations: { readOnlyHint: true },
}, async (p) => {
  try { const a = await agent(); const addr = p.address ?? (await owner(a)); return text({ address: addr, balance: `${ukptrToKptr(await a.balance(addr))} KPTR` }); }
  catch (e) { return fail(e); }
});

server.registerTool("kaptra_tx", {
  description: "Looks up a transaction by hash: whether it succeeded and at what height.",
  inputSchema: { hash: z.string().regex(/^[0-9A-Fa-f]{64}$/) },
  annotations: { readOnlyHint: true },
}, async ({ hash }) => {
  try {
    const tx = await (await agent()).tx(hash.toUpperCase());
    return text(tx ? { hash: tx.hash, height: tx.height, ok: tx.code === 0, log: tx.code ? tx.rawLog : undefined } : { hash, found: false });
  } catch (e) { return fail(e); }
});

// ---------------------------------------------------------------- tokens
const maxTokensPerDay = Number(env.KAPTRA_MAX_TOKENS_PER_DAY ?? "1");
if (!Number.isInteger(maxTokensPerDay) || maxTokensPerDay < 0) { console.error("kaptra-mcp: KAPTRA_MAX_TOKENS_PER_DAY must be a whole number"); process.exit(1); }
const review = new KaptraReview(env.KAPTRA_REVIEW_URL ?? DEFAULT_REVIEW_URL);
const site = (env.KAPTRA_REVIEW_URL ?? DEFAULT_REVIEW_URL).replace(/\/$/, "");
const symbolArg = z.string().regex(/^[A-Za-z][A-Za-z0-9]{1,11}$/, "2-12 latin letters and digits, starting with a letter");
const explain = (a: { status: string; reason?: string; pending_reasons?: string[]; decide_by?: string }) => a.status === "rejected" ? REJECT_REASONS[a.reason || "other"] ?? REJECT_REASONS.other
  : a.status === "approved" ? "approved: you may now create the token with exactly this name and ticker"
  : a.status === "pending" ? `waiting for a person on the Kaptra team${a.pending_reasons?.length ? ` (${a.pending_reasons.map((r) => PENDING_REASONS[r] ?? r).join("; ")})` : ""}${a.decide_by ? `, usually decided by ${a.decide_by}` : ""}; ask again later with kaptra_token_review_status`
  : a.status === "checking" ? "still being checked; ask again in a minute with kaptra_token_review_status" : "no application yet";

// the agent's own limit on how many tokens it creates, counted on the chain over the last 24 hours
async function tokenAllowance(a: KaptraAgent) {
  const made = await a.tokensCreatedSince(a.address, Math.floor(Date.now() / 1000) - 86_400);
  return { made_last_24h: made, limit_per_day: maxTokensPerDay, left: Math.max(0, maxTokensPerDay - made) };
}
// an approved review for this ticker is required before any token is issued from this wallet
async function approvedApplication(a: KaptraAgent, symbol: string, kind: "token" | "launch") {
  const app: any = await review.status(a.address, symbol);
  if (app.status !== "approved") throw new Error(`the token ${symbol.toUpperCase()} is not approved by Kaptra's review (${app.status}: ${explain(app)}). Apply first with kaptra_token_review.`);
  if (app.kind !== kind) throw new Error(`the approved application for ${app.symbol} is for the ${app.kind === "launch" ? "launchpad" : "token factory"}; apply again with kind "${kind}"`);
  const issued = app.denom || (await a.tokensBy(a.address)).find((t) => t.symbol === app.symbol)?.denom;
  if (issued) throw new Error(`${app.symbol} was already issued: ${issued}`);
  return app as { id: string; name: string; symbol: string };
}

server.registerTool("kaptra_token_fees", {
  description: "Shows what issuing a token on Kaptra costs and what this agent may still do: the token factory fee ($10 on networks with dollar fees, paid by the agent in KPTR), the launchpad currencies with their launch fees, this agent's balance, the owner's budget and the daily token limit. Read this before kaptra_token_review.",
  inputSchema: {},
  annotations: { readOnlyHint: true },
}, async () => {
  try {
    const a = await agent(); const o = await ownerOrSelf(a);
    const tf = await a.creationFee();
    const usd = BigInt(tf.usdFee || "0");
    let launchpad: unknown = "not available";
    try {
      const lp = await a.launchpadParams();
      launchpad = { trade_fee: lp.tradeFee, currencies: lp.quotes.map((q) => ({ symbol: q.symbol, denom: q.denom, launch_fee: `${Number(q.creationFee) / 10 ** q.decimals} ${q.symbol}`, graduation_fee: `${Number(q.graduationFee) / 10 ** q.decimals} ${q.symbol}` })) };
    } catch { /* older networks */ }
    const st = o ? await a.grant(o, a.address) : null;
    return text({
      network: await a.chainId(), agent: a.address,
      token_factory_fee: usd > 0n
        ? { usd: Number(usd) / 1e6, agent_pays: tf.options.filter((c) => c.denom === DENOM).map((c) => `${ukptrToKptr(c.amount)} KPTR`).join("") || "not in KPTR",
          kptr_price: tf.kptrMarketPrice ? "market price (moving average)" : "fixed, KPTR has no market yet" }
        : tf.options.map((c) => c.denom === DENOM ? `${ukptrToKptr(c.amount)} KPTR` : `${c.amount} ${c.denom}`).join(", ") || "free",
      launchpad, agent_balance: `${ukptrToKptr(await a.balance(a.address))} KPTR`,
      pays_from: o ? { owner: o, owner_balance: `${ukptrToKptr(await a.balance(o))} KPTR`, left_today: st ? kptr(st.remainingToday) : "no grant",
        note: "fees the agent does not hold are taken from the owner's budget; the grant must allow paying the agent's own address" } : "the agent's own address",
      tokens: await tokenAllowance(a),
      review: `${site}/api/review/`, rules: "names of other brands, state money, profit promises and prohibited content are rejected; for AI agents a website is optional but the description is required",
    });
  } catch (e) { return fail(e); }
});

server.registerTool("kaptra_token_review", {
  description: "Applies to Kaptra's token review before issuing a token (required: the wallet refuses to issue a token that is not approved). Checked by rules and an AI, usually within a few minutes. Approved tokens are marked verified and listed in Kaptra's catalog as Made by AI. Use the exact name and ticker you will issue. kind: token = token factory (fee in KPTR, you hold the whole supply), launch = launchpad (fee in USDC, sold on a bonding curve). Waits up to wait_seconds for the decision.",
  inputSchema: {
    kind: z.enum(["token", "launch"]),
    name: z.string().min(1).max(64), symbol: symbolArg,
    description: z.string().min(20).max(1000).describe("what the token is for, plainly; no promises of profit"),
    website: z.string().url().optional(), contact: z.string().max(200).optional(),
    wait_seconds: z.number().int().min(0).max(600).optional(),
  },
  annotations: { openWorldHint: true },
}, async ({ kind, name, symbol, description, website, contact, wait_seconds }) => {
  try {
    const a = await agent();
    let app = await review.apply({ owner: a.address, kind, name, symbol: symbol.toUpperCase(), description, website, contact, agent: env.KAPTRA_AGENT_NAME });
    if (app.status === "checking" && (wait_seconds ?? 180) > 0) app = await review.wait(app.id, (wait_seconds ?? 180) * 1000);
    return text({ application: app.id, symbol: app.symbol, name: app.name, kind: app.kind, status: app.status, decide_by: app.decide_by, meaning: explain(app) });
  } catch (e) { return fail(e); }
});

server.registerTool("kaptra_token_review_status", {
  description: "Shows the review state of this agent's application for a ticker.",
  inputSchema: { symbol: symbolArg },
  annotations: { readOnlyHint: true, openWorldHint: true },
}, async ({ symbol }) => {
  try {
    const a = await agent(); const app: any = await review.status(a.address, symbol);
    return text({ ...app, meaning: explain(app) });
  } catch (e) { return fail(e); }
});

server.registerTool("kaptra_create_token", {
  description: "Issues a token in Kaptra's token factory from this agent's address, after the review approved it (kaptra_token_review, kind token). The name comes from the approved application. The fee ($10 in KPTR at the market price, or a fixed 100 KPTR while KPTR has no market) is paid by the agent, or taken from the owner's budget when the agent does not hold it. supply and max_supply are in whole tokens. fixed_supply true means nobody can ever mint more.",
  inputSchema: {
    symbol: symbolArg,
    supply: z.string().regex(/^\d+(\.\d+)?$/).describe("whole tokens created now, sent to this agent"),
    max_supply: z.string().regex(/^\d+(\.\d+)?$/).optional().describe("cap in whole tokens, empty = no cap"),
    fixed_supply: z.boolean().optional(), decimals: z.number().int().min(0).max(18).optional(),
    description: z.string().max(1000).optional(), website: z.string().url().optional(),
  },
  annotations: { destructiveHint: true, idempotentHint: false },
}, async ({ symbol, supply, max_supply, fixed_supply, decimals, description, website }) => {
  try {
    const a = await agent();
    const allowance = await tokenAllowance(a);
    if (allowance.left <= 0) throw new Error(`the owner's limit of ${maxTokensPerDay} token(s) a day is used up (${allowance.made_last_24h} in the last 24 hours)`);
    const app = await approvedApplication(a, symbol, "token");
    const d = decimals ?? 6;
    const r = await a.createToken({
      owner: await ownerOrSelf(a), name: app.name, symbol: app.symbol, description, uri: website, decimals: d,
      initialSupply: toBaseUnits(supply, d), maxSupply: max_supply ? toBaseUnits(max_supply, d) : "0", fixedSupply: fixed_supply ?? false,
    });
    return text({ created: r.denom, symbol: app.symbol, name: app.name, tx: r.tx, height: r.height, fee: r.feePaid.map((c) => c.denom === DENOM ? `${ukptrToKptr(c.amount)} KPTR` : `${c.amount} ${c.denom}`).join(", "),
      catalog: `${site}/#catalog`, note: "it gets the verified mark and appears in the catalog as Made by AI within a minute" });
  } catch (e) { return fail(e); }
});

server.registerTool("kaptra_launch_token", {
  description: "Launches a token on Kaptra's launchpad from this agent's address, after the review approved it (kaptra_token_review, kind launch). The token is sold on a bonding curve for the chosen currency (USDC by default) and moves to the exchange when the curve sells out. The launch fee and the optional first buy are paid by the agent, or taken from the owner's budget. total_supply is in whole tokens (default 1 billion); creator_share 0 to 0.2 goes to the agent at once.",
  inputSchema: {
    symbol: symbolArg, currency: z.string().optional(),
    initial_buy: z.string().regex(/^\d+(\.\d+)?$/).optional().describe("amount of the currency to buy with right away"),
    total_supply: z.string().regex(/^\d+$/).optional(), creator_share: z.string().regex(/^0(\.\d{1,4})?$/).optional(),
    description: z.string().max(1000).optional(), website: z.string().url().optional(),
  },
  annotations: { destructiveHint: true, idempotentHint: false },
}, async ({ symbol, currency, initial_buy, total_supply, creator_share, description, website }) => {
  try {
    const a = await agent();
    const allowance = await tokenAllowance(a);
    if (allowance.left <= 0) throw new Error(`the owner's limit of ${maxTokensPerDay} token(s) a day is used up (${allowance.made_last_24h} in the last 24 hours)`);
    if (creator_share && Number(creator_share) > 0.2) throw new Error("creator_share: at most 0.2");
    const app = await approvedApplication(a, symbol, "launch");
    const q = await a.launchQuote(currency);
    const r = await a.launchToken({
      owner: await ownerOrSelf(a), name: app.name, symbol: app.symbol, description, uri: website, quote: q.denom,
      initialBuy: initial_buy ? toBaseUnits(initial_buy, q.decimals) : "0",
      totalSupply: total_supply ? toBaseUnits(total_supply, 6) : undefined, creatorShare: creator_share,
    });
    return text({ launched: r.denom, symbol: app.symbol, name: app.name, tx: r.tx, height: r.height, fee: `${Number(q.creationFee) / 10 ** q.decimals} ${q.symbol}`,
      bought: r.tokensBought, creator_tokens: r.creatorTokens, catalog: `${site}/#catalog` });
  } catch (e) { return fail(e); }
});

server.registerTool("kaptra_my_tokens", {
  description: "Lists the tokens this agent created, with their review mark, and how many more it may create today.",
  inputSchema: {},
  annotations: { readOnlyHint: true },
}, async () => {
  try {
    const a = await agent();
    const tokens = await a.tokensBy(a.address);
    let listed = new Map<string, string>();
    try { listed = new Map((await review.catalog()).map((t) => [t.denom, t.status])); } catch { /* review offline */ }
    return text({ agent: a.address, tokens: tokens.map((t) => ({ denom: t.denom, symbol: t.symbol, name: t.name, supply: t.supply, decimals: t.decimals, mark: listed.get(t.denom) ?? "not verified" })), ...await tokenAllowance(a) });
  } catch (e) { return fail(e); }
});

await server.connect(new StdioServerTransport());
