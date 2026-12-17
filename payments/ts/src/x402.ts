// x402 v2 types and helpers, with the "exact" scheme on Cosmos (Kaptra).
//
// Kaptra's "exact" scheme on network "cosmos:<chain-id>":
//   PaymentRequirements.asset  = bank denom (ukptr, or an ibc/... USDC denom)
//   PaymentRequirements.amount = price in the asset's smallest unit
//   PaymentRequirements.payTo  = merchant's kptr1... address
//   PaymentRequirements.extra  = { invoiceId, validUntil (unix seconds), feeBps }
//   PaymentPayload.payload     = { transaction: base64 TxRaw }  — a signed, not
//       yet broadcast transaction with exactly one MsgPayInvoice (own money)
//       or MsgAgentPayInvoice (an agent paying from its owner's budget).
// The facilitator simulates the transaction to verify it and broadcasts it to
// settle. The chain refuses a second payment of the same invoice, keeps the
// protocol fee (feeBps) for the treasury, and stores a receipt.

export const X402_VERSION = 2;
export const SCHEME = "exact";
export const HEADER_REQUIRED = "PAYMENT-REQUIRED";
export const HEADER_SIGNATURE = "PAYMENT-SIGNATURE";
export const HEADER_RESPONSE = "PAYMENT-RESPONSE";

export const networkOf = (chainId: string) => `cosmos:${chainId}`;

export interface ResourceInfo { url: string; description?: string; mimeType?: string; serviceName?: string; tags?: string[]; iconUrl?: string }

export interface KaptraExtra { invoiceId: string; validUntil: number; feeBps?: number; [k: string]: unknown }

export interface PaymentRequirements {
  scheme: string;
  network: string;
  amount: string;
  asset: string;
  payTo: string;
  maxTimeoutSeconds: number;
  extra?: KaptraExtra | Record<string, unknown>;
}

export interface PaymentRequired {
  x402Version: number;
  error?: string;
  resource: ResourceInfo;
  accepts: PaymentRequirements[];
  extensions?: Record<string, unknown>;
}

export interface PaymentPayload {
  x402Version: number;
  resource?: ResourceInfo;
  accepted: PaymentRequirements;
  /** Kaptra: { transaction }; EVM: { signature, authorization } */
  payload: Record<string, any>;
  extensions?: Record<string, unknown>;
}

export interface VerifyResponse { isValid: boolean; invalidReason?: string; invalidMessage?: string; payer?: string }

export interface SettleResponse {
  success: boolean;
  errorReason?: string;
  errorMessage?: string;
  payer?: string;
  transaction: string;
  network: string;
  amount?: string;
}

export interface SupportedResponse {
  kinds: { x402Version: number; scheme: string; network: string; extra?: Record<string, unknown> }[];
  extensions: string[];
  signers: Record<string, string[]>;
}

/** Anything that can verify and settle: a local facilitator or a remote one over HTTP. */
export interface Facilitator {
  verify(payload: PaymentPayload, requirements: PaymentRequirements): Promise<VerifyResponse>;
  settle(payload: PaymentPayload, requirements: PaymentRequirements): Promise<SettleResponse>;
  supported(): Promise<SupportedResponse>;
}

export const encodeHeader = (o: unknown) => Buffer.from(JSON.stringify(o), "utf8").toString("base64");
export function decodeHeader<T>(h: string | null | undefined): T | undefined {
  if (!h) return undefined;
  try { return JSON.parse(Buffer.from(h, "base64").toString("utf8")) as T; } catch { return undefined; }
}

/** Extracts the Kaptra extra fields, or undefined if malformed. */
export function kaptraExtra(r: PaymentRequirements): KaptraExtra | undefined {
  const e = r.extra as KaptraExtra | undefined;
  if (!e || typeof e.invoiceId !== "string" || typeof e.validUntil !== "number") return undefined;
  return e;
}

/** A fresh, URL-safe invoice id (128 bits). */
export function newInvoiceId(): string {
  const b = new Uint8Array(16);
  crypto.getRandomValues(b);
  return "inv_" + Buffer.from(b).toString("base64url");
}

const INVOICE_RE = /^[\x21-\x7e]{1,128}$/;
export const validInvoiceId = (s: string) => INVOICE_RE.test(s);
