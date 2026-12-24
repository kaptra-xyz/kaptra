// Kaptra's networks and dollars. KUSDT and KUSDC are 1:1 receipts for USDT
// (BEP20) and USDC (Base), issued by the Kaptra gateway key on the main network.
export const KAPTRA_MAINNET = "cosmos:kaptra-mainnet-1";
export const KAPTRA_TESTNET = "cosmos:kaptra-testnet-1";
export const MAINNET_RPC = "https://mainnet-rpc.kaptra.xyz";
export const TESTNET_RPC = "https://rpc.kaptra.xyz";

const GATEWAY = "kptr1e4snt5etw7ger7k3wmwl6jzhuv9pm5cw5ct3jh";
export const KUSDT = `factory/${GATEWAY}/kusdt`;
export const KUSDC = `factory/${GATEWAY}/kusdc`;
/** Dollar coins a `{ usd }` price is offered in, in this order (6 decimals each). */
export const DOLLARS = [KUSDT, KUSDC];

/** "0.05" dollars -> "50000" base units. At most 6 decimals. */
export function usdToUnits(usd: string | number): string {
  const s = String(usd).trim();
  if (!/^\d+(\.\d{1,6})?$/.test(s)) throw new Error(`bad dollar amount "${s}" (use a number with up to 6 decimals)`);
  const [i, f = ""] = s.split(".");
  return (BigInt(i) * 1_000_000n + BigInt(f.padEnd(6, "0"))).toString();
}

/** A short name for a denom: KPTR, KUSDT, KUSDC, or the denom itself. */
export const symbolOf = (denom: string) => (denom === "ukptr" ? "KPTR" : denom === KUSDT ? "KUSDT" : denom === KUSDC ? "KUSDC" : denom);
