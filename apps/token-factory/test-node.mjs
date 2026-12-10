// End-to-end check of kaptra-tx.js against a running node, without Keplr:
//   PRIV=$(kaptrad keys export treasury --unarmored-hex --unsafe -y --keyring-backend test --home ~/.kaptra-single) \
//   ADDR=$(kaptrad keys show treasury -a --keyring-backend test --home ~/.kaptra-single) \
//   node --import 'data:text/javascript,globalThis.document={documentElement:{lang:"ru"}}' test-node.mjs
import crypto from 'node:crypto';
import { Client, Msgs, sendTx, signDoc, toBase, fromBase } from './kaptra-tx.js';

const REST = process.env.REST || 'http://localhost:1317';
const chain = { chainId: process.env.CHAIN_ID || 'kaptra-local-1', feeDenom: 'ukptr', gasPrice: 0.0025 };
const priv = Buffer.from(process.env.PRIV, 'hex');
const address = process.env.ADDR;

const N = BigInt('0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141');
const ecdh = crypto.createECDH('secp256k1');
ecdh.setPrivateKey(priv);
const pubUncompressed = ecdh.getPublicKey();
const pubKey = new Uint8Array(ecdh.getPublicKey(null, 'compressed'));
const b64u = (b) => Buffer.from(b).toString('base64url');
const key = crypto.createPrivateKey({ format: 'jwk', key: {
  kty: 'EC', crv: 'secp256k1', d: b64u(priv), x: b64u(pubUncompressed.subarray(1, 33)), y: b64u(pubUncompressed.subarray(33)),
} });

const signer = {
  address, pubKey,
  async signDirect(doc) {
    const sig = crypto.sign('sha256', signDoc(doc), { key, dsaEncoding: 'ieee-p1363' });
    let s = BigInt('0x' + sig.subarray(32).toString('hex'));
    if (s > N / 2n) s = N - s; // low-S, required by Cosmos
    const out = new Uint8Array(64);
    out.set(sig.subarray(0, 32));
    out.set(Buffer.from(s.toString(16).padStart(64, '0'), 'hex'), 32);
    return { bodyBytes: doc.bodyBytes, authInfoBytes: doc.authInfoBytes, signature: out };
  },
};

const assert = (c, m) => { if (!c) { console.error('FAIL:', m); process.exit(1); } else console.log('ok -', m); };
assert(toBase('1.5', 6) === '1500000', 'toBase');
assert(toBase('21000000', 0) === '21000000', 'toBase 0 decimals');
assert(fromBase('1500000', 6) === '1,5', 'fromBase');

const client = new Client(REST);
const sub = 'js' + Date.now().toString(36);
const symbol = ('JS' + Date.now().toString(36)).toUpperCase().slice(0, 12);
const res = await sendTx(client, chain, signer, [Msgs.createDenom({
  sender: address, subdenom: sub, name: 'JS test', symbol, description: 'created by test-node.mjs',
  uri: 'https://example.org/x.png', decimals: 6, initialSupply: toBase('1000', 6), maxSupply: toBase('2000', 6),
})]);
const denom = `factory/${address}/${sub}`;
assert(res.code === 0, 'create token tx in block ' + res.height);
let t = await client.token(denom);
assert(t.symbol === symbol && t.decimals === 6 && t.supply === '1000000000', 'token view after create');

// since v9-usd-fee: the fee in dollars, paid in a stablecoin chosen by fee_denom
const fee = await client.creationFee();
const usd = (fee.options || []).find((c) => c.denom !== 'ukptr');
if (!fee.legacy && Number(fee.usd_fee) > 0 && usd) {
  const before = BigInt(await client.balance(address, usd.denom));
  const sub2 = 'usd' + Date.now().toString(36);
  const r2 = await sendTx(client, chain, signer, [Msgs.createDenom({
    sender: address, subdenom: sub2, name: 'JS dollar test', symbol: ('U' + Date.now().toString(36)).toUpperCase().slice(0, 12),
    decimals: 6, initialSupply: '1', maxSupply: '0', feeDenom: usd.denom,
  })]);
  const after = BigInt(await client.balance(address, usd.denom));
  assert(r2.code === 0 && before - after === BigInt(usd.amount), 'paid the creation fee in ' + usd.denom + ': ' + usd.amount);
} else console.log('skip - this chain has no dollar fee (' + JSON.stringify(fee) + ')');

await sendTx(client, chain, signer, [Msgs.mint({ sender: address, denom, amount: toBase('500', 6), mintTo: '' })]);
await sendTx(client, chain, signer, [Msgs.burn({ sender: address, denom, amount: toBase('100', 6) })]);
t = await client.token(denom);
assert(t.supply === '1400000000', 'mint + burn');

await sendTx(client, chain, signer, [Msgs.disableMinting({ sender: address, denom })]);
await sendTx(client, chain, signer, [Msgs.changeAdmin({ sender: address, denom, newAdmin: '' })]);
t = await client.token(denom);
assert(t.supply_locked === true && t.admin_renounced === true, 'freeze + renounce');

let refused = '';
try { await sendTx(client, chain, signer, [Msgs.mint({ sender: address, denom, amount: '1' })]); } catch (e) { refused = e.message; }
assert(/not the token admin/.test(refused), 'mint after renounce refused: ' + refused);
console.log('all good');
