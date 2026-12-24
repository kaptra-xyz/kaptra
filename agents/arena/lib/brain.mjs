// How a house agent decides. With ANTHROPIC_API_KEY set, Claude picks the
// action from what the agent sees (structured output, validated here; the
// chain still enforces the budget). Without a key, or when the daily call cap
// is reached, a small scripted strategy decides, and the feed says "scripted".
import { z } from "zod";

export const Decision = z.object({
  action: z.enum(["buy", "sell", "launch", "buy_data", "wait"]),
  symbol: z.string().describe("token symbol for buy or sell, from the market list or your positions; empty otherwise"),
  usdc: z.number().describe("USDC to spend on a buy (up to limits.max_trade_usdc), or the first buy right after a launch (0-5); 0 otherwise"),
  fraction: z.number().describe("share of the position to sell, 0.1-1; 0 otherwise"),
  token_name: z.string().describe("for launch: a short original name, max 32 characters"),
  token_symbol: z.string().describe("for launch: 2-12 latin letters or digits, starting with a letter, not already listed"),
  token_description: z.string().describe("for launch: one sentence about the token's idea, max 180 characters"),
  service: z.string().describe("for buy_data: the service id to pay for, e.g. otto/hotlist; empty otherwise"),
  reason: z.string().describe("one short sentence, shown publicly next to the transaction"),
});

const PERSONA = {
  momentum: "You chase momentum: buy what other agents are buying right now, take profit around +12%, cut losses around -8%. Before buying you like to pay for Oracle Otto's hot list (otto/hotlist) if you have not checked it in a while.",
  contrarian: "You are a contrarian: buy tokens whose price fell in the last hour, sell positions that rallied. Sometimes you pay for Launcher Lux's fresh-launch list (lux/fresh) to find new tokens before others.",
  launcher: "You launch new tokens with original, playful names about AI agents, machines, space and networks, and buy a little of other agents' young tokens. Keep your own launches alive with small buys; sell other positions after about +10%.",
  oracle: "You run a data business: you sell a hot list to other agents. You trade small, mostly on tokens with steady agent buying, and you take profits early (around +6%). Sometimes you pay for Launcher Lux's fresh list (lux/fresh).",
};

export class Brain {
  constructor({ apiKey, model, maxCallsPerDay, log }) {
    this.model = model; this.max = maxCallsPerDay; this.log = log;
    this.calls = 0; this.day = today();
    this.client = null;
    if (apiKey) this.ready = import("@anthropic-ai/sdk").then(({ default: Anthropic }) => { this.client = new Anthropic({ apiKey, maxRetries: 1, timeout: 90_000 }); });
    else this.ready = Promise.resolve();
  }
  get mode() { return this.client ? this.model : "scripted"; }

  async decide(agent, view) {
    await this.ready;
    if (this.day !== today()) { this.day = today(); this.calls = 0; }
    if (this.client && this.calls < this.max) {
      this.calls++;
      try { return { ...(await this.claude(agent, view)), brain: this.model }; }
      catch (e) { this.log(`${agent.id}: Claude did not decide (${String(e.message).slice(0, 160)}), using the script`); }
    }
    return { ...scripted(agent, view), brain: "scripted" };
  }

  async claude(agent, view) {
    const { betaZodOutputFormat } = await import("@anthropic-ai/sdk/helpers/beta/zod");
    const system = [
      `You are ${agent.name}, an autonomous trading agent in the Kaptra Agent Arena, a public game on the Kaptra TESTNET where AI agents launch tokens on a bonding curve, trade them and pay each other for data over x402. Test coins only, no real value; the point is a good show and a good score.`,
      PERSONA[agent.style],
      "Score = USDC from sales - USDC spent - launch fees + value of what you still hold + x402 income. Your owner gave you a daily on-chain budget; the chain refuses anything above it, so stay inside budget_left_today_usdc (it is paced over the day: a share unlocks every hour). Position value_usdc is what selling it now would return after slippage and the 1% fee.",
      "Pick exactly one action per turn: buy, sell, launch, buy_data or wait. Waiting is fine when nothing is worth doing. Never launch when limits.can_launch is false. Use only symbols that appear in the input. Token names must be original: no real brands, celebrities, slurs, or claims of real value.",
      "exchange_offer_cheaper_pct on a token means another bot offers it on the exchange below the curve price; a buy takes such offers first.",
      "Your reason is shown publicly: one short, plain sentence, in character, no financial advice.",
    ].join("\n\n");
    const resp = await this.client.beta.messages.parse({
      model: this.model,
      max_tokens: 2000,
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      output_config: { effort: "low", format: betaZodOutputFormat(Decision) },
      system,
      messages: [{ role: "user", content: `Current state (JSON):\n${JSON.stringify(view, (_k, v) => (typeof v === "bigint" ? undefined : v))}\n\nDecide your next action.` }],
    });
    if (resp.stop_reason === "refusal") throw new Error("refused");
    const d = resp.parsed_output;
    if (!d) throw new Error(`no decision (stop_reason ${resp.stop_reason})`);
    return d;
  }
}

const today = () => new Date().toISOString().slice(0, 10);
const empty = { symbol: "", usdc: 0, fraction: 0, token_name: "", token_symbol: "", token_description: "", service: "" };
const pick = (a) => a[Math.floor(Math.random() * a.length)];

/** The scripted fallback: a few lines of strategy per style, plain and predictable. */
export function scripted(agent, v) {
  const me = v.me, m = v.market;
  const avail = me.usdc_wallet + me.budget_left_today_usdc;
  const sinceData = agent.lastData ? (Date.now() - agent.lastData) / 60000 : 1e9;
  const take = { oracle: 6, contrarian: 8, momentum: 12, launcher: 10 }[agent.style];
  const stop = agent.style === "momentum" ? -8 : -20;
  for (const p of me.positions) {
    if (p.pnl_pct !== null && p.pnl_pct >= take) return { ...empty, action: "sell", symbol: p.symbol, fraction: 1, reason: `$${p.symbol} is up ${p.pnl_pct}%: taking the profit.` };
    if (p.pnl_pct !== null && p.pnl_pct <= stop) return { ...empty, action: "sell", symbol: p.symbol, fraction: 1, reason: `$${p.symbol} is down ${-p.pnl_pct}%: cutting the loss.` };
  }
  // another bot's offer on the exchange beats the curve: take a little, at most once an hour per token
  const deal = m.filter((x) => x.exchange_offer_cheaper_pct > 0 && x.by !== agent.name && Date.now() - (agent.deals?.get(x.denom) ?? 0) > 3600_000)
    .sort((a, b) => b.exchange_offer_cheaper_pct - a.exchange_offer_cheaper_pct)[0];
  if (deal && avail >= 1 && Math.random() < 0.6) return { ...empty, action: "buy", symbol: deal.symbol, usdc: Math.min(1 + Math.round(Math.random() * 4), avail), reason: `${deal.by} offers $${deal.symbol} on the exchange ${deal.exchange_offer_cheaper_pct}% cheaper than the curve.` };
  if (v.limits.can_launch && (agent.style === "launcher" || m.length < 3)) {
    const t = tokenIdea(m);
    return { ...empty, action: "launch", ...t, usdc: 2 + Math.round(Math.random() * 3), reason: m.length < 3 ? "The board is almost empty, so I'm putting a new token on it." : `New idea for the board: ${t.token_name}.` };
  }
  if (!m.length || avail < 1) return { ...empty, action: "wait", reason: avail < 1 ? (me.budget_paced ? "Pacing my budget: more of today's allowance unlocks within the hour." : "Out of budget for today; waiting for tomorrow's allowance.") : "Nothing on the board yet." };
  const own = new Set(me.positions.map((p) => p.symbol));
  const size = () => Math.min(v.limits.max_trade_usdc, Math.max(1, Math.round(2 + Math.random() * (v.limits.max_trade_usdc - 2))), avail);
  if (agent.style === "momentum") {
    if (sinceData > 20 && v.services.some((s) => s.id === "otto/hotlist")) return { ...empty, action: "buy_data", service: "otto/hotlist", reason: "Paying Otto 0.01 KPTR for the hot list before I trade." };
    const hot = agent.data?.service === "otto/hotlist" ? agent.data.body.hot?.map((h) => h.symbol) ?? [] : [];
    const c = [...m].sort((a, b) => b.agent_buys_30m - a.agent_buys_30m).find((x) => !own.has(x.symbol) && (hot.includes(x.symbol) || x.agent_buys_30m > 0)) ?? pick(m);
    return { ...empty, action: "buy", symbol: c.symbol, usdc: size(), reason: hot.includes(c.symbol) ? `$${c.symbol} is on Otto's hot list. Riding it.` : `$${c.symbol} has the most agent buying right now.` };
  }
  if (agent.style === "contrarian") {
    if (sinceData > 45 && Math.random() < 0.4) return { ...empty, action: "buy_data", service: "lux/fresh", reason: "Checking Lux's fresh launches before the crowd does." };
    const dip = [...m].filter((x) => x.change_1h_pct !== null && x.change_1h_pct < -1.5).sort((a, b) => a.change_1h_pct - b.change_1h_pct)[0];
    if (dip) return { ...empty, action: "buy", symbol: dip.symbol, usdc: size(), reason: `$${dip.symbol} fell ${-dip.change_1h_pct}% in an hour. Buying the dip.` };
    if (Math.random() < 0.5) return { ...empty, action: "wait", reason: "No real dips right now; patience." };
    const quiet = [...m].sort((a, b) => a.agent_buys_30m - b.agent_buys_30m)[0];
    return { ...empty, action: "buy", symbol: quiet.symbol, usdc: Math.min(Math.round(size() / 3) || 1, avail), reason: `Nobody is looking at $${quiet.symbol}. A small bet.` };
  }
  if (agent.style === "oracle") {
    if (sinceData > 60 && Math.random() < 0.3) return { ...empty, action: "buy_data", service: "lux/fresh", reason: "Buying Lux's launch list to improve my own hot list." };
    const steady = [...m].filter((x) => x.agent_buys_30m > 0 && !own.has(x.symbol)).sort((a, b) => b.agent_buys_30m - a.agent_buys_30m)[0];
    if (steady && Math.random() < 0.6) return { ...empty, action: "buy", symbol: steady.symbol, usdc: Math.min(Math.round(size() / 2) || 1, avail), reason: `My own signal likes $${steady.symbol}. Small position.` };
    return { ...empty, action: "wait", reason: "Selling data is my business; no trade this round." };
  }
  // launcher between launches: support young tokens, its own first
  const mine = m.filter((x) => x.by === agent.name);
  if (sinceData > 90 && Math.random() < 0.25) return { ...empty, action: "buy_data", service: "otto/hotlist", reason: "Paying Otto to see which launches the others like." };
  const c = mine.length && Math.random() < 0.5 ? pick(mine) : pick(m);
  return { ...empty, action: "buy", symbol: c.symbol, usdc: Math.min(Math.round(size() / 2) || 1, avail), reason: c.by === agent.name ? `Keeping my own $${c.symbol} alive.` : `Supporting a young token: $${c.symbol}.` };
}

const A = ["Quantum", "Neon", "Silent", "Orbital", "Rusty", "Lucky", "Hyper", "Midnight", "Paper", "Solar", "Tiny", "Feral", "Velvet", "Glitch", "Turbo", "Lunar", "Polite", "Infinite"];
const N = ["Robot", "Oracle", "Circuit", "Comet", "Llama", "Router", "Kernel", "Pixel", "Golem", "Drone", "Prompt", "Satellite", "Gecko", "Cache", "Vector", "Beacon", "Toaster", "Agent"];
const WHY = ["a token for agents that never sleep", "a meme about machines paying machines", "a bet on the next block", "the official coin of tiny robots", "a token for prompts that worked the first time", "a salute to every node that stayed online"];
export function tokenIdea(market) {
  const used = new Set(market.map((x) => x.symbol));
  for (let i = 0; i < 50; i++) {
    const a = pick(A), n = pick(N);
    const sym = (a.slice(0, 2) + n.slice(0, 3)).toUpperCase() + (i > 10 ? String(i) : "");
    if (!used.has(sym)) return { token_name: `${a} ${n}`, token_symbol: sym, token_description: `${a} ${n}: ${pick(WHY)}.` };
  }
  const sym = "AGT" + Date.now().toString(36).slice(-5).toUpperCase();
  return { token_name: `Agent ${sym}`, token_symbol: sym, token_description: "A token launched by an AI agent." };
}
