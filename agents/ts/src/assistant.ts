#!/usr/bin/env node
// Kaptra wallet helper: a remote MCP server (Streamable HTTP) for AI assistants
// that connect by URL: Claude (custom connector), ChatGPT (developer mode),
// Grok and Gemini (custom connectors).
//
// It holds NO keys and moves NO money. It explains crypto in plain words, gives
// the person a link to open a wallet in their own browser, prepares payment
// links that the person confirms in that wallet, and reads the chain to tell
// whether a payment arrived. Stateless: every request gets a fresh server.
//
// Settings (environment):
//   HOST, PORT              where to listen (default 127.0.0.1:4030); MCP at POST /mcp
//   KAPTRA_RPC              node RPC (default https://rpc.kaptra.xyz)
//   KAPTRA_WALLET_URL       the wallet page (default https://pay.kaptra.xyz/wallet/)
//   KAPTRA_EXPLORER         block explorer (default https://block.kaptra.xyz)
//   KAPTRA_KUSDT_DENOM      the gateway's USDT denom (factory/<gateway>/kusdt); without it only KPTR
import { createServer, IncomingMessage, ServerResponse } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { SUPPORTED_PROTOCOL_VERSIONS } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { decodeTxRaw } from "@cosmjs/proto-signing";
import { MsgSend } from "cosmjs-types/cosmos/bank/v1beta1/tx";
import { KaptraReader } from "./client.js";
import { TOPICS, TOPIC_NAMES, ASSISTANT_RULES, Topic } from "./explain.js";
import { DEFAULT_WALLET_URL, addressProblem, budgetLink, fromUnits, knownTokens, newRef, paymentLink, refOf, toUnits } from "./requests.js";

const env = process.env;
const rpc = env.KAPTRA_RPC ?? "https://rpc.kaptra.xyz";
const walletUrl = env.KAPTRA_WALLET_URL ?? DEFAULT_WALLET_URL;
const explorer = (env.KAPTRA_EXPLORER ?? "https://block.kaptra.xyz").replace(/\/$/, "");
const tokens = knownTokens(env.KAPTRA_KUSDT_DENOM || undefined);
export const VERSION = "0.2.0";
const publicUrl = env.KAPTRA_MCP_PUBLIC_URL ?? "https://pay.kaptra.xyz/mcp";

/** MCP Server Card (SEP-2127), served at <mcp url>/server-card for pre-connection discovery. */
export function serverCard() {
  return {
    $schema: "https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json",
    name: env.KAPTRA_MCP_NAME ?? "xyz.kaptra/wallet",
    title: "Kaptra wallet helper",
    description: "Explains crypto simply, opens a self-custodial wallet, prepares payments the person confirms",
    version: VERSION,
    websiteUrl: "https://kaptra.xyz/assistant/",
    icons: [{ src: "https://kaptra.xyz/favicon.svg", mimeType: "image/svg+xml" }],
    remotes: [{ type: "streamable-http", url: publicUrl, supportedProtocolVersions: SUPPORTED_PROTOCOL_VERSIONS }],
  };
}

let readerP: Promise<KaptraReader> | undefined;
async function reader(): Promise<KaptraReader> {
  readerP ??= KaptraReader.connectReader(rpc).catch((e) => { readerP = undefined; throw e; });
  return readerP;
}

const text = (o: unknown) => ({ content: [{ type: "text" as const, text: typeof o === "string" ? o : JSON.stringify(o, null, 2) }] });
const fail = (e: unknown) => ({ ...text(`error: ${e instanceof Error ? e.message : String(e)}`), isError: true });
const tokenSym = z.enum(tokens.map((t) => t.symbol) as [string, ...string[]]).default("KPTR");
const addr = z.string().min(10).max(100);

/** Finds a transfer to `to` whose memo carries `ref`. */
export async function findPayment(r: KaptraReader, to: string, ref: string) {
  const stargate = (r as any).stargate as import("@cosmjs/stargate").StargateClient;
  const txs = await stargate.searchTx(`transfer.recipient='${to}'`);
  for (const t of [...txs].reverse()) {
    if (t.code !== 0) continue;
    const body = decodeTxRaw(t.tx).body;
    if (refOf(body.memo) !== ref) continue;
    for (const m of body.messages) {
      if (m.typeUrl !== "/cosmos.bank.v1beta1.MsgSend") continue;
      const s = MsgSend.decode(m.value);
      if (s.toAddress !== to) continue;
      return { tx: t.hash, height: t.height, from: s.fromAddress, amount: s.amount, memo: body.memo };
    }
  }
  return null;
}

export function buildServer(): McpServer {
  const server = new McpServer({ name: "kaptra-wallet-helper", version: VERSION }, { instructions: ASSISTANT_RULES });

  server.registerTool("kaptra_explain", {
    title: "Explain crypto simply",
    description: `Plain-language facts for someone new to crypto. Topics: ${TOPIC_NAMES.join(", ")}. Retell them in the person's language, briefly.`,
    inputSchema: { topic: z.enum(TOPIC_NAMES as [Topic, ...Topic[]]) },
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async ({ topic }) => text(TOPICS[topic]));

  server.registerTool("kaptra_open_wallet", {
    title: "Open a Kaptra wallet",
    description: "Gives the link where the person creates their own Kaptra wallet in their browser (12 words + password, kept only on their device), plus the steps to tell them. You never see the key.",
    inputSchema: {},
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async () => text({
    link: walletUrl,
    steps: [
      "Open the link and press 'Create a wallet'.",
      "Write the 12 words on paper, in order. Do not photograph them and do not send them to anyone, including me.",
      "Confirm two of the words and choose a password for this device.",
      "Copy your address (it starts with kptr1) and send it to me if you want me to check the balance or prepare payments.",
      "On the testnet, press 'Get test coins' to receive free test KPTR.",
    ],
    note: "Kaptra cannot restore the wallet: only the 12 words can. Testnet coins have no money value.",
  }));

  server.registerTool("kaptra_check_address", {
    title: "Check a Kaptra address",
    description: "Checks that a Kaptra wallet address is well formed (prefix, length, checksum), to catch typos before a payment.",
    inputSchema: { address: addr },
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async ({ address }) => {
    const p = addressProblem(address);
    return text(p ? { valid: false, problem: p } : { valid: true, address: address.trim().toLowerCase(), note: "Valid format. It does not prove who owns it: compare the start and the end with what the recipient gave." });
  });

  server.registerTool("kaptra_balance", {
    title: "Wallet balance",
    description: "Shows the balances (KPTR and USDT) of a Kaptra address. Read-only: an address is public.",
    inputSchema: { address: addr },
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, async ({ address }) => {
    try {
      const p = addressProblem(address); if (p) throw new Error(p);
      const r = await reader();
      const out: Record<string, string> = {};
      for (const t of tokens) out[t.symbol] = fromUnits(await r.balanceOf(address.trim(), t.denom), t.decimals);
      return text({ address, network: await r.chainId(), balances: out, explorer: `${explorer}/account/${address.trim()}` });
    } catch (e) { return fail(e); }
  });

  server.registerTool("kaptra_request_payment", {
    title: "Prepare a payment for the person to confirm",
    description: "Prepares a payment link. The person opens it in their Kaptra wallet, sees the amount and the recipient, and confirms with their own key; nothing is sent by this tool. Ask the person to confirm amount, currency and recipient first. Returns the link and a code for kaptra_payment_status.",
    inputSchema: {
      to: addr.describe("recipient's kptr1... address"),
      amount: z.string().describe("amount, like 2.5"),
      token: tokenSym.describe("currency"),
      note: z.string().max(120).optional().describe("short purpose shown to the person, e.g. 'Order 1042 at Example Shop'"),
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async ({ to, amount, token, note }) => {
    try {
      const p = addressProblem(to); if (p) throw new Error(`recipient: ${p}`);
      const t = tokens.find((x) => x.symbol === token)!;
      const units = toUnits(amount, t.decimals);
      const ref = newRef();
      const link = paymentLink(walletUrl, { to: to.trim().toLowerCase(), amount: fromUnits(units, t.decimals), token: t.symbol, note, ref });
      return text({
        link, ref, to: to.trim().toLowerCase(), amount: `${fromUnits(units, t.decimals)} ${t.symbol}`, note,
        tell_the_person: "Open the link, check the amount and the recipient's address (start and end), then press Confirm and enter your wallet password. Tell me when it is done and I will check.",
        then: `call kaptra_payment_status with ref ${ref} and to ${to.trim().toLowerCase()}`,
      });
    } catch (e) { return fail(e); }
  });

  server.registerTool("kaptra_payment_status", {
    title: "Did the payment arrive?",
    description: "Looks on the chain for the payment made from a kaptra_request_payment link (by its ref code and recipient).",
    inputSchema: { ref: z.string().regex(/^[2-9A-HJKMNP-Z]{6,16}$/), to: addr },
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, async ({ ref, to }) => {
    try {
      const p = addressProblem(to); if (p) throw new Error(p);
      const found = await findPayment(await reader(), to.trim().toLowerCase(), ref);
      if (!found) return text({ paid: false, ref, note: "No payment with this code yet. If the person pressed Confirm, wait a few seconds and check again." });
      const amounts = found.amount.map((c) => { const t = tokens.find((x) => x.denom === c.denom); return t ? `${fromUnits(c.amount, t.decimals)} ${t.symbol}` : `${c.amount} ${c.denom}`; });
      return text({ paid: true, ref, from: found.from, to, amount: amounts.join(", "), tx: found.tx, height: found.height, explorer: `${explorer}/tx/${found.tx}` });
    } catch (e) { return fail(e); }
  });

  server.registerTool("kaptra_autopay_link", {
    title: "Link to set an assistant's daily budget",
    description: "Prepares a link where the person lets an assistant key (kptr1..., from a Kaptra wallet running on their own computer, e.g. kaptra-mcp) spend from their wallet up to a daily limit, optionally only to listed recipients and for a number of days. The person signs it in their wallet; the chain enforces the limits; they can revoke it any time.",
    inputSchema: {
      agent: addr.describe("the assistant key's address (kaptra_wallet_info in the local Kaptra wallet shows it)"),
      daily_kptr: z.string().describe("KPTR per day, e.g. 5"),
      per_payment_kptr: z.string().optional().describe("KPTR per single payment"),
      days: z.number().int().min(0).max(365).default(30).describe("how long, 0 = until revoked"),
      recipients: z.array(addr).max(20).optional().describe("only these recipients (empty = any)"),
      label: z.string().max(40).optional().describe("name shown in the wallet, e.g. 'Claude on my laptop'"),
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async ({ agent, daily_kptr, per_payment_kptr, days, recipients, label }) => {
    try {
      const p = addressProblem(agent); if (p) throw new Error(`assistant address: ${p}`);
      toUnits(daily_kptr, 6); if (per_payment_kptr) toUnits(per_payment_kptr, 6);
      for (const r of recipients ?? []) { const q = addressProblem(r); if (q) throw new Error(`recipient ${r}: ${q}`); }
      const link = budgetLink(walletUrl, { agent: agent.trim().toLowerCase(), daily: daily_kptr, per: per_payment_kptr, days, to: recipients, label });
      return text({ link, tell_the_person: `Open the link and check the limits: up to ${daily_kptr} KPTR a day${per_payment_kptr ? `, ${per_payment_kptr} per payment` : ""}${recipients?.length ? ", only to the listed recipients" : ", to any recipient"}, ${days ? `for ${days} days` : "until you switch it off"}. Press Confirm. You can switch it off in the wallet at any time.` });
    } catch (e) { return fail(e); }
  });

  server.registerTool("kaptra_budget_status", {
    title: "Budgets given to assistants",
    description: "Shows the daily budgets an owner address gave to assistant keys: limits, what is left today, expiry.",
    inputSchema: { owner: addr },
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, async ({ owner }) => {
    try {
      const p = addressProblem(owner); if (p) throw new Error(p);
      const r = await reader();
      const k = (cs: { denom: string; amount: string }[]) => cs.length ? cs.map((c) => `${fromUnits(c.amount, 6)} ${c.denom === "ukptr" ? "KPTR" : c.denom}`).join(", ") : "no limit";
      const out = [];
      for (const g of await r.grantsByOwner(owner.trim())) {
        const st = await r.grant(owner.trim(), g.agent);
        out.push({ assistant: g.agent, label: g.label || undefined, daily: k(g.dailyLimit), per_payment: k(g.perPaymentLimit), left_today: st ? k(st.remainingToday) : undefined, recipients: g.allowedRecipients.length ? g.allowedRecipients : "any", expires: g.expiresAt ? new Date(Number(g.expiresAt) * 1000).toISOString() : "never" });
      }
      return text({ owner, budgets: out, manage: walletUrl });
    } catch (e) { return fail(e); }
  });

  return server;
}

async function handle(req: IncomingMessage, res: ServerResponse) {
  const url = new URL(req.url ?? "/", "http://x");
  const path = url.pathname.replace(/\/+$/, "") || "/";
  if (path === "/health") { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ ok: true, version: VERSION })); return; }
  if (path === "/mcp/server-card" || path === "/server-card") {
    res.writeHead(200, { "content-type": "application/mcp-server-card+json", "access-control-allow-origin": "*", "cache-control": "public, max-age=3600" });
    res.end(JSON.stringify(serverCard(), null, 2));
    return;
  }
  if (path !== "/mcp") { res.writeHead(404, { "content-type": "text/plain" }); res.end("Kaptra wallet helper: MCP endpoint is /mcp\n"); return; }
  if (req.method !== "POST") { res.writeHead(405, { allow: "POST", "content-type": "application/json" }); res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message: "use POST (stateless server)" }, id: null })); return; }
  const chunks: Buffer[] = []; let size = 0;
  for await (const c of req) { size += c.length; if (size > 64 * 1024) { res.writeHead(413); res.end(); return; } chunks.push(c as Buffer); }
  let body: unknown;
  try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { res.writeHead(400, { "content-type": "application/json" }); res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32700, message: "parse error" }, id: null })); return; }
  const server = buildServer();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on("close", () => { transport.close(); server.close(); });
  await server.connect(transport);
  await transport.handleRequest(req as any, res, body);
}

const isMain = import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith("/assistant.js");
if (isMain) {
  const host = env.HOST ?? "127.0.0.1", port = Number(env.PORT ?? 4030);
  createServer((req, res) => { handle(req, res).catch((e) => { console.error(e); if (!res.headersSent) { res.writeHead(500); res.end(); } }); })
    .listen(port, host, () => console.log(`kaptra wallet helper ${VERSION} on http://${host}:${port}/mcp  (rpc ${rpc}, wallet ${walletUrl})`));
}
