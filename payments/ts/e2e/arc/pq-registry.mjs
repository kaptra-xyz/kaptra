// End-to-end test of PQ Registry registration on an Arc-like local chain
// (a mock with the PQRegistry ABI; nothing touches Arc).
//   cd payments/ts && npm run build && npm i --no-save ganache@7 solc@0.8.28 && node e2e/arc/pq-registry.mjs
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, existsSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import ganache from "ganache";
import solc from "solc";
import { createPublicClient, createWalletClient, defineChain, http } from "viem";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { ml_dsa44 } from "@noble/post-quantum/ml-dsa.js";
import { loadOrCreatePqKey, pqRegistryStatus, registerPqKey, pqProofOfControl, PQ_SCHEMES } from "../../dist/index.js";

const here = dirname(fileURLToPath(import.meta.url));
const CHAIN_ID = 5042002, NETWORK = `eip155:${CHAIN_ID}`, PORT = 18546;
const keys = { deployer: generatePrivateKey(), agent: generatePrivateKey(), poor: generatePrivateKey() };
const acct = Object.fromEntries(Object.entries(keys).map(([k, v]) => [k, privateKeyToAccount(v)]));
const node = ganache.server({
  logging: { quiet: true }, chain: { chainId: CHAIN_ID, hardfork: "shanghai" },
  wallet: { accounts: [{ secretKey: keys.deployer, balance: "0x56BC75E2D63100000" }, { secretKey: keys.agent, balance: "0xDE0B6B3A7640000" }] },
});
await new Promise((ok, no) => node.listen(PORT, (e) => (e ? no(e) : ok())));
const rpc = `http://127.0.0.1:${PORT}`;
const chain = defineChain({ id: CHAIN_ID, name: "local-arc", nativeCurrency: { name: "USDC", symbol: "USDC", decimals: 18 }, rpcUrls: { default: { http: [rpc] } } });
const pub = createPublicClient({ chain, transport: http(rpc) });
const dep = createWalletClient({ chain, transport: http(rpc), account: acct.deployer });
const out = JSON.parse(solc.compile(JSON.stringify({
  language: "Solidity", sources: { "M.sol": { content: readFileSync(join(here, "MockPQRegistry.sol"), "utf8") } },
  settings: { evmVersion: "shanghai", outputSelection: { "*": { "*": ["abi", "evm.bytecode.object"] } } },
})));
if (out.errors?.some((e) => e.severity === "error")) throw new Error(JSON.stringify(out.errors));
const c = out.contracts["M.sol"].MockPQRegistry;
const registry = (await pub.waitForTransactionReceipt({ hash: await dep.deployContract({ abi: c.abi, bytecode: "0x" + c.evm.bytecode.object }) })).contractAddress;
const o = { network: NETWORK, rpc, chain, registry };

// the key file is made once, 0600, and loads back the same key
const dir = mkdtempSync(join(tmpdir(), "pq-e2e-"));
const kf = join(dir, "agent.pq.json");
const key = loadOrCreatePqKey(kf);
assert.equal(key.created, true);
assert.equal(statSync(kf).mode & 0o777, 0o600);
assert.equal(key.publicKey.length, 1312);
const again = loadOrCreatePqKey(kf);
assert.equal(again.created, false);
assert.deepEqual(again.publicKey, key.publicKey);

// nothing registered yet; the mock is not the audited build
let st = await pqRegistryStatus(o, acct.agent.address, key);
assert.deepEqual([st.deployed, st.audited_build, st.entries, st.active], [true, false, 0, false]);

// without the explicit registry (Circle's address), an empty address is refused
await assert.rejects(registerPqKey({ network: NETWORK, rpc, chain, privateKey: keys.agent, key }), /no PQ Registry contract/);
// a fee limit below the cost is refused; an address without gas is refused
await assert.rejects(registerPqKey({ ...o, privateKey: keys.agent, key, maxFeeWei: 1n }), /above the limit/);
await assert.rejects(registerPqKey({ ...o, privateKey: keys.poor, key }), /for gas/);
// dry run sends nothing
const dry = await registerPqKey({ ...o, privateKey: keys.agent, key, dryRun: true });
assert.equal(dry.tx, "0x");
assert.ok(BigInt(dry.fee_native) > 0n);
assert.equal((await pqRegistryStatus(o, acct.agent.address)).entries, 0);

// register: the entry is the raw ML-DSA-44 key under the predefined code
const r = await registerPqKey({ ...o, privateKey: keys.agent, key, maxFeeWei: 10n ** 18n });
assert.match(r.tx, /^0x[0-9a-f]{64}$/);
st = await pqRegistryStatus(o, acct.agent.address, key);
assert.deepEqual([st.entries, st.active, st.latest.scheme, st.latest.matches_key], [1, true, "ML-DSA-44", true]);
const raw = await pub.readContract({ address: registry, abi: c.abi, functionName: "getRegistration", args: [acct.agent.address, 0n] });
assert.equal(raw.scheme, PQ_SCHEMES["ML-DSA-44"].code);
assert.equal(raw.fromEOA, true);

// a second run does nothing (the latest entry is already this key)
const r2 = await registerPqKey({ ...o, privateKey: keys.agent, key });
assert.equal(r2.already, true);
assert.equal((await pqRegistryStatus(o, acct.agent.address)).entries, 1);

// a different key does not match
const other = loadOrCreatePqKey(join(dir, "other.json"), "ML-DSA-65");
assert.equal(other.publicKey.length, 1952);
assert.equal((await pqRegistryStatus(o, acct.agent.address, other)).latest.matches_key, false);

// the proof of control verifies with the registered public key
const p = pqProofOfControl(key, NETWORK, acct.agent.address, registry);
assert.ok(p.message.includes(acct.agent.address.toLowerCase()) && p.message.includes(NETWORK));
assert.ok(ml_dsa44.verify(Buffer.from(p.signature.slice(2), "hex"), new TextEncoder().encode(p.message), key.publicKey));

// a revocation shows as inactive
await pub.waitForTransactionReceipt({ hash: await createWalletClient({ chain, transport: http(rpc), account: acct.agent }).writeContract({ address: registry, abi: c.abi, functionName: "revoke" }) });
st = await pqRegistryStatus(o, acct.agent.address, key);
assert.deepEqual([st.entries, st.active, st.latest.revoked], [2, false, true]);

console.log("pq-registry e2e: ok", r.tx);
await node.close();
