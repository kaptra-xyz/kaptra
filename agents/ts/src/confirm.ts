// Asks the person before the MCP wallet spends more than small change.
//
// A page, a message or a service can talk a model into paying. So above a
// threshold the wallet asks the person itself, with MCP elicitation: the
// program that runs the model shows the question, and the model can neither
// answer it nor skip it. Small payments go through without a question, up to
// ten thresholds in 24 hours, so a large sum can not be split into small ones.
import { SpendBudget, symbolOf, unitsToUsdc, usdToUnits } from "kaptra-pay/client";

export type ConfirmMode = "auto" | "always" | "off";
type Group = "KPTR" | "USD";

export interface Spending {
  /** base units (6 decimals) */
  amount: bigint;
  /** denom, or a symbol such as USDC; what is neither KPTR nor dollars is always asked about */
  asset: string;
  /** what the money is for, one line */
  what: string;
  /** who gets it (an address), if anyone */
  to?: string;
  network: string;
  /** a note from the model; shown as such */
  note?: string;
  /** where the person can make this payment without the assistant */
  link?: string;
}

/** What the person answered; "unsupported": this client can not show questions. */
export type Answer = "yes" | "no" | "unanswered" | "unsupported";

export interface ConfirmOptions {
  mode: ConfirmMode;
  /** asked above these amounts (base units) */
  above: Record<Group, bigint>;
  /** where unasked spending is counted; without files, in memory */
  files?: Partial<Record<Group, string>>;
  ask: (message: string, signal?: AbortSignal) => Promise<Answer>;
}

export class NotConfirmed extends Error {}

/** Unasked payments in 24 hours, in thresholds. */
export const UNASKED_PER_DAY = 10n;

const oneLine = (s: string, max: number) => {
  const t = s.replace(/[\p{C}\p{Z}]+/gu, " ").trim();
  return t.length > max ? `${t.slice(0, max)}…` : t;
};
const groupOf = (asset: string): Group | undefined => {
  const s = symbolOf(asset);
  if (s === "KPTR") return "KPTR";
  return ["KUSDT", "KUSDC", "USDC", "USDT"].includes(s) ? "USD" : undefined;
};
const money = (u: bigint, g: Group) => (g === "USD" ? `$${unitsToUsdc(u)}` : `${unitsToUsdc(u)} KPTR`);

export class Confirmer {
  private unasked: Record<Group, SpendBudget>;
  constructor(private o: ConfirmOptions) {
    const budget = (g: Group) => new SpendBudget({ perPayment: o.above[g], daily: o.above[g] * UNASKED_PER_DAY }, o.files?.[g]);
    this.unasked = { KPTR: budget("KPTR"), USD: budget("USD") };
  }

  /** Why the person has to be asked, or undefined when no question is needed. */
  private reason(s: Spending): string | undefined {
    if (this.o.mode === "off") return undefined;
    if (this.o.mode === "always") return "the owner asked to confirm every payment";
    const g = groupOf(s.asset);
    if (!g) return `payments in ${symbolOf(s.asset)} are always confirmed`;
    if (s.amount > this.o.above[g]) return `it is above ${money(this.o.above[g], g)}`;
    if (s.amount > this.unasked[g].left()) return `payments without a question reached ${money(this.unasked[g].limits.daily, g)} in 24 hours`;
    return undefined;
  }

  /**
   * Returns when the spending may go on; throws NotConfirmed otherwise. `signal`: the tool call; when the
   * client gave up on it, a late yes pays nothing, because the client would not see the payment and might repeat it.
   */
  async check(s: Spending, signal?: AbortSignal): Promise<void> {
    const why = this.reason(s);
    if (!why) {
      const g = groupOf(s.asset);
      if (this.o.mode === "auto" && g) this.unasked[g].reserve(s.amount, s.to ?? "", s.network);
      return;
    }
    const sum = `${unitsToUsdc(s.amount)} ${symbolOf(s.asset)}`;
    const answer = await this.o.ask([
      `Your assistant wants to pay ${sum}.`,
      `For: ${oneLine(s.what, 300)}.`,
      s.to ? `To: ${oneLine(s.to, 100)}.` : "",
      `Network: ${oneLine(s.network, 60)}.`,
      s.note ? `The assistant's note: "${oneLine(s.note, 160)}".` : "",
      "Accept only if you asked for this. A payment can not be taken back.",
    ].filter(Boolean).join("\n"), signal);
    if (signal?.aborted) throw new NotConfirmed(`not paid: the call was cancelled before the person confirmed ${sum}`);
    if (answer === "yes") return;
    if (answer === "no") throw new NotConfirmed(`not paid: the person said no to ${sum}. Do not try again unless they ask for it.`);
    const other = s.link ? ` The person can pay it themselves here: ${s.link}` : "";
    if (answer === "unanswered") throw new NotConfirmed(`not paid: the person did not answer the question about ${sum}. Tell them, and try again only when they are ready.${other}`);
    throw new NotConfirmed(`not paid: ${sum} needs the person's yes (${why}), and this program can not show them the question.${other} `
      + "For an agent that works alone, its owner can raise KAPTRA_CONFIRM_ABOVE_USD / KAPTRA_CONFIRM_ABOVE_KPTR, or set KAPTRA_CONFIRM=off, in the settings of this MCP server.");
  }

  /** The rules in words, for kaptra_wallet_info. */
  describe(canAsk: boolean): string {
    const { mode, above } = this.o;
    if (mode === "off") return "off: payments within the limits are made without asking the person";
    const rule = mode === "always" ? "every payment is confirmed by the person"
      : `the person confirms payments above ${money(above.USD, "USD")} or ${money(above.KPTR, "KPTR")}; smaller ones go without a question, up to ${money(this.unasked.USD.limits.daily, "USD")} and ${money(this.unasked.KPTR.limits.daily, "KPTR")} in 24 hours`;
    return canAsk ? rule : `${rule}. This program can not show the question, so those payments are refused`;
  }
}

/** Reads KAPTRA_CONFIRM and the thresholds; throws on a value it does not know. */
export function confirmSettings(env: Record<string, string | undefined>): Pick<ConfirmOptions, "mode" | "above"> {
  const mode = (env.KAPTRA_CONFIRM || "auto").trim().toLowerCase();
  if (mode !== "auto" && mode !== "always" && mode !== "off") throw new Error("KAPTRA_CONFIRM must be auto, always or off");
  const units = (name: string, byDefault: string) => {
    const v = (env[name] || byDefault).trim();
    if (!/^\d+(\.\d{1,6})?$/.test(v)) throw new Error(`${name} must be an amount like ${byDefault}`);
    return BigInt(usdToUnits(v)); // KPTR has 6 decimals too; 0 = ask about everything
  };
  return { mode, above: { USD: units("KAPTRA_CONFIRM_ABOVE_USD", "0.1"), KPTR: units("KAPTRA_CONFIRM_ABOVE_KPTR", "1") } };
}
