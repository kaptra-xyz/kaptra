// Players and their limits, kept in one JSON file. Enough for an indie game;
// swap for a database by implementing the same small interface.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { dayOf } from "./amounts.js";

export interface Player {
  id: string;
  /** index of the HD wallet derived from the studio key */
  index: number;
  address: string;
  createdAt: number;
  /** whether the fee grant for this address is on chain */
  feeGrant: boolean;
  day: string;
  /** base units earned from rewards today */
  earnedToday: string;
  /** reward name -> claims today */
  claimsToday: Record<string, number>;
  /** reward name -> last claim, ms */
  lastClaim: Record<string, number>;
}

interface Data {
  nextIndex: number;
  players: Record<string, Player>;
  day: string;
  earnedTodayTotal: string;
  guestsByIp: Record<string, number>;
}

export class Store {
  private data: Data;
  private file: string;
  private timer: NodeJS.Timeout | null = null;

  constructor(dir: string) {
    mkdirSync(dir, { recursive: true });
    this.file = join(dir, "players.json");
    try {
      this.data = JSON.parse(readFileSync(this.file, "utf8"));
    } catch (e: any) {
      if (e?.code !== "ENOENT") throw new Error(`cannot read ${this.file}: ${e.message}`);
      // index 0 is the studio wallet itself; players start at 1
      this.data = { nextIndex: 1, players: {}, day: dayOf(), earnedTodayTotal: "0", guestsByIp: {} };
    }
  }

  private rollDay() {
    const d = dayOf();
    if (this.data.day !== d) {
      this.data.day = d;
      this.data.earnedTodayTotal = "0";
      this.data.guestsByIp = {};
    }
  }

  get(id: string): Player | undefined {
    const p = this.data.players[id];
    if (p && p.day !== dayOf()) { p.day = dayOf(); p.earnedToday = "0"; p.claimsToday = {}; }
    return p;
  }

  /** Hands out the next unused wallet index. */
  reserveIndex(): number { const i = this.data.nextIndex++; this.save(); return i; }

  /** Saves a new player; if one with this id appeared meanwhile, keeps that one. */
  put(id: string, index: number, address: string): Player {
    const existing = this.get(id);
    if (existing) return existing;
    const p: Player = { id, index, address, createdAt: Date.now(), feeGrant: false, day: dayOf(), earnedToday: "0", claimsToday: {}, lastClaim: {} };
    this.data.players[id] = p;
    this.save();
    return p;
  }

  count() { return Object.keys(this.data.players).length; }

  earnedTodayTotal(): bigint { this.rollDay(); return BigInt(this.data.earnedTodayTotal); }
  addEarnedTotal(v: bigint) { this.rollDay(); this.data.earnedTodayTotal = (BigInt(this.data.earnedTodayTotal) + v).toString(); this.save(); }

  /** Counts a new guest for this IP; false when the IP is over its daily limit. */
  takeGuestSlot(ip: string, limit: number): boolean {
    this.rollDay();
    const n = this.data.guestsByIp[ip] ?? 0;
    if (n >= limit) return false;
    this.data.guestsByIp[ip] = n + 1;
    this.save();
    return true;
  }

  /** Saves soon, coalescing bursts of changes into one write. */
  save() {
    if (this.timer) return;
    this.timer = setTimeout(() => { this.timer = null; this.flush(); }, 200);
  }
  flush() {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    const tmp = this.file + ".tmp";
    writeFileSync(tmp, JSON.stringify(this.data, null, 1));
    renameSync(tmp, this.file);
  }
}
