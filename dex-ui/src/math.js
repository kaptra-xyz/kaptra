// Integer helpers on BigInt and decimal formatting.

export function parseUnits(text, decimals) {
  const s = String(text).trim().replace(",", ".");
  if (!/^\d*\.?\d*$/.test(s) || s === "" || s === ".") return null;
  const [w, f = ""] = s.split(".");
  if (f.length > decimals) return null;
  return BigInt((w || "0") + f.padEnd(decimals, "0"));
}

export function formatUnits(v, decimals, maxFrac = 6) {
  v = BigInt(v);
  const neg = v < 0n;
  if (neg) v = -v;
  const base = 10n ** BigInt(decimals);
  const w = v / base;
  let f = (v % base).toString().padStart(decimals, "0").slice(0, maxFrac).replace(/0+$/, "");
  const ws = w.toString().replace(/\B(?=(\d{3})+(?!\d))/g, " ");
  return (neg ? "-" : "") + ws + (f ? "," + f : "");
}

// swapOut mirrors x/dex/types.SwapOut. fee is a cosmos LegacyDec as it comes
// over the wire: an integer string scaled by 10^18 ("3000000000000000" = 0.3%).
export function swapOut(reserveIn, reserveOut, amountIn, fee) {
  const ONE = 10n ** 18n;
  const feeMul = ONE - decToBig(fee);
  const inAfter = amountIn * feeMul;
  const den = reserveIn * ONE + inAfter;
  return den === 0n ? 0n : (reserveOut * inAfter) / den;
}

// decToBig accepts both the wire form ("3000000000000000") and the text form ("0.003").
export function decToBig(dec) {
  const s = String(dec || "0");
  if (!s.includes(".")) return BigInt(s);
  const [w, f = ""] = s.split(".");
  return BigInt(w + f.padEnd(18, "0").slice(0, 18));
}

// decPercent formats a LegacyDec as a percentage, e.g. "0,30 %".
export const decPercent = (dec) => (Number(decToBig(dec)) / 1e16).toFixed(2).replace(".", ",") + " %";

export const minBig = (a, b) => (a < b ? a : b);
