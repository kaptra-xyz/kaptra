// Claims for x402 settlement: a payment is served at most once.
//
// The chain refuses a second payment of the same (merchant, invoiceId), but
// it can't stop one payment from being *settled* twice: a client that sends
// the same signed transaction to two facilitator instances at once would get
// two successes for one included transaction. Before it broadcasts, a
// facilitator atomically claims the invoice in a store that every instance
// settling for the same merchant shares, and only the claim's own settlement
// may report success.
import { createHash, randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import { join } from "node:path";

export type ClaimState = "pending" | "settled" | "failed";

export interface Claim {
  /** chosen by the resource server per paid request, reused on its retries */
  settlementId: string;
  /** SHA-256 (hex) of the canonical JSON of the payment requirements */
  intent: string;
  /** uppercase hex SHA-256 of the TxRaw bytes */
  txHash: string;
  payer: string;
  state: ClaimState;
  /** EVM: the transaction that submitted the authorization */
  chainTx?: string;
  /** set when the state became failed */
  reason?: string;
  updatedAt: number;
}

/** Shared, atomic and durable: see the x402 `exact` on Cosmos scheme, Settlement. */
export interface ClaimStore {
  get(key: string): Promise<Claim | undefined>;
  /** Creates the claim if the key is free. Exactly one of two concurrent creates returns true. */
  create(key: string, c: Claim): Promise<boolean>;
  /** Replaces an existing claim (only its own settlement does this). */
  update(key: string, c: Claim): Promise<void>;
}

/** The claim key: one claim per invoice of a merchant on a network. */
export const claimKey = (network: string, payTo: string, invoiceId: string) =>
  createHash("sha256").update(`${network}\n${payTo}\n${invoiceId}`).digest("hex");

/** RFC 8785 style canonical JSON (sorted keys, no whitespace) for the plain JSON values x402 uses. */
export function canonicalJson(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`).join(",")}}`;
}

export const intentOf = (requirements: unknown) => createHash("sha256").update(canonicalJson(requirements)).digest("hex");

/** One process only: fine for a single facilitator instance, lost on restart. */
export class MemoryClaimStore implements ClaimStore {
  private m = new Map<string, Claim>();
  async get(key: string) { const c = this.m.get(key); return c && { ...c }; }
  async create(key: string, c: Claim) { if (this.m.has(key)) return false; this.m.set(key, { ...c }); return true; }
  async update(key: string, c: Claim) { this.m.set(key, { ...c }); }
}

/**
 * Claims as files in one directory: atomic (hard link fails if the name
 * exists), durable (fsync before link/rename) and shared by every process on
 * the host. Instances on several hosts need a shared database instead.
 */
export class FileClaimStore implements ClaimStore {
  private ready: Promise<unknown>;
  constructor(readonly dir: string) { this.ready = fs.mkdir(dir, { recursive: true, mode: 0o700 }); }

  private path(key: string) {
    if (!/^[0-9a-f]{64}$/.test(key)) throw new Error("bad claim key");
    return join(this.dir, `${key}.json`);
  }

  private async writeTemp(c: Claim): Promise<string> {
    await this.ready;
    const tmp = join(this.dir, `.tmp-${process.pid}-${randomBytes(8).toString("hex")}`);
    const fh = await fs.open(tmp, "wx", 0o600);
    try { await fh.writeFile(JSON.stringify(c)); await fh.sync(); } finally { await fh.close(); }
    return tmp;
  }

  private async syncDir() {
    const d = await fs.open(this.dir, "r");
    try { await d.sync(); } catch { /* not supported everywhere */ } finally { await d.close(); }
  }

  async get(key: string): Promise<Claim | undefined> {
    await this.ready;
    try { return JSON.parse(await fs.readFile(this.path(key), "utf8")) as Claim; } catch (e: any) {
      if (e?.code === "ENOENT") return undefined;
      throw e;
    }
  }

  async create(key: string, c: Claim): Promise<boolean> {
    const tmp = await this.writeTemp(c);
    try {
      await fs.link(tmp, this.path(key));
    } catch (e: any) {
      if (e?.code === "EEXIST") return false;
      throw e;
    } finally {
      await fs.unlink(tmp).catch(() => {});
    }
    await this.syncDir();
    return true;
  }

  async update(key: string, c: Claim): Promise<void> {
    const tmp = await this.writeTemp(c);
    await fs.rename(tmp, this.path(key));
    await this.syncDir();
  }
}
