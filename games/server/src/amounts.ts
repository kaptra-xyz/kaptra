// Display amounts ("12.5 GOLD") <-> base units ("12500000"), exact, no floats.

export function toBase(display: string | number, decimals: number): bigint {
  const s = String(display).trim();
  const re = decimals > 0 ? new RegExp(`^\\d+(\\.\\d{1,${decimals}})?$`) : /^\d+$/;
  if (!re.test(s)) throw new Error(`bad amount "${s}" (a positive number with up to ${decimals} decimals)`);
  const [i, f = ""] = s.split(".");
  return BigInt(i) * 10n ** BigInt(decimals) + BigInt(f.padEnd(decimals, "0") || "0");
}

export function toDisplay(base: bigint | string, decimals: number): string {
  const v = BigInt(base);
  const neg = v < 0n;
  const a = neg ? -v : v;
  const d = 10n ** BigInt(decimals);
  const frac = decimals > 0 ? (a % d).toString().padStart(decimals, "0").replace(/0+$/, "") : "";
  return (neg ? "-" : "") + (a / d).toString() + (frac ? "." + frac : "");
}

/** UTC day as "2026-12-08", used for daily limits. */
export const dayOf = (ms = Date.now()) => new Date(ms).toISOString().slice(0, 10);
