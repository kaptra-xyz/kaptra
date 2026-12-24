// One real purchase on the main network by a test agent that holds dollars and no KPTR.
//   KEY_FILE=<24 words, made if missing> node buy-mainnet.mjs [url]
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { KaptraPayer, wrapFetch, readSettlement, KUSDC, KUSDT } from "kaptra-pay/client";
import { KaptraReader, newAgentMnemonic, ukptrToKptr } from "../dist/client.js";

const rpc = process.env.KAPTRA_MAINNET_RPC ?? "http://127.0.0.1:37657";
const file = process.env.KEY_FILE, url = process.argv[2] ?? "http://127.0.0.1:4021/demo/api/mainnet-report";
if (!existsSync(file)) writeFileSync(file, (await newAgentMnemonic()).mnemonic + "\n", { mode: 0o600, flag: "wx" });
const r = await KaptraReader.connectReader(rpc);
const show = async (a) => `${ukptrToKptr(await r.balanceOf(a, KUSDT))} KUSDT, ${ukptrToKptr(await r.balanceOf(a, KUSDC))} KUSDC, ${ukptrToKptr(await r.balance(a))} KPTR`;
const { DirectSecp256k1HdWallet } = await import("@cosmjs/proto-signing");
const mnemonic = readFileSync(file, "utf8").trim();
const [{ address }] = await (await DirectSecp256k1HdWallet.fromMnemonic(mnemonic, { prefix: "kptr" })).getAccounts();
console.log(`   test agent ${address}: ${await show(address)}`);
if (BigInt(await r.balanceOf(address, KUSDT)) < 10_000n && BigInt(await r.balanceOf(address, KUSDC)) < 10_000n) {
  console.log("   Send it 0.05 KUSDT from your Kaptra wallet, then run the same command again.");
  process.exit(0);
}
const payer = await KaptraPayer.connect({ rpc, mnemonic });
const res = await wrapFetch(fetch, payer, { maxUsd: "0.01" })(url);
const s = readSettlement(res);
if (res.status !== 200) { console.error(`   not bought: HTTP ${res.status} ${(await res.text()).slice(0, 300)}`); process.exit(1); }
const d = await res.json();
console.log(`   bought for $0.01, block ${d.height} of ${d.network}\n   https://block.kaptra.xyz/tx/${s.transaction}\n   test agent now: ${await show(address)}`);
process.exit(0);
