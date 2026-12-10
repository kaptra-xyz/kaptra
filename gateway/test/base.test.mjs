import test from 'node:test';
import assert from 'node:assert/strict';
import { encodeEventTopics, encodeAbiParameters, parseAbi, keccak256, parseTransaction, decodeFunctionData } from 'viem';
import { Base, USDC } from '../src/base.mjs';

const KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const ABI = parseAbi(['event Transfer(address indexed from, address indexed to, uint256 value)', 'function transfer(address to, uint256 amount) returns (bool)']);
const transferLog = (token, from, to, value, logIndex) => ({
  address: token, logIndex,
  topics: encodeEventTopics({ abi: ABI, eventName: 'Transfer', args: { from, to } }),
  data: encodeAbiParameters([{ type: 'uint256' }], [value]),
});

test('transfersTo finds USDC sent to the gateway and ignores the rest', async () => {
  let tip = 100n;
  const b0 = new Base({ privateKey: KEY, publicClient: {} });
  const me = b0.address;
  const other = '0x2222222222222222222222222222222222222222';
  const receipt = {
    status: 'success', blockNumber: 99n,
    logs: [
      transferLog(USDC['base-sepolia'], other, me, 19_400_000n, 3),
      transferLog(USDC['base-sepolia'], other, other, 5n, 4), // not to us
      transferLog('0x3333333333333333333333333333333333333333', other, me, 7n, 5), // fake token
    ],
  };
  const pub = { getTransactionReceipt: async () => receipt, getBlockNumber: async () => tip };
  const b = new Base({ privateKey: KEY, publicClient: pub, confirmations: 3 });
  await assert.rejects(() => b.transfersTo('0xAB'), /confirmations/);
  tip = 101n;
  const found = await b.transfersTo('0xAB');
  assert.deepEqual(found, [{ sourceTx: '0xab:3', amount: 19_400_000n, from: other }]);
  receipt.status = 'reverted';
  await assert.rejects(() => b.transfersTo('0xAB'), /failed/);
});

test('signTransfer signs a USDC transfer offline and the hash matches', async () => {
  const wallet = {
    prepareTransactionRequest: async (r) => ({ ...r, chainId: 84532, nonce: 7, gas: 80000n, maxFeePerGas: 2n, maxPriorityFeePerGas: 1n, type: 'eip1559' }),
    signTransaction: async (r) => b.account.signTransaction(r),
  };
  const b = new Base({ privateKey: KEY, publicClient: {}, walletClient: wallet });
  const s = await b.signTransfer('0x1111111111111111111111111111111111111111', 4_000_000n);
  assert.equal(s.hash, keccak256(s.raw));
  const tx = parseTransaction(s.raw);
  assert.equal(tx.to.toLowerCase(), USDC['base-sepolia'].toLowerCase());
  assert.equal(tx.nonce, 7);
  const call = decodeFunctionData({ abi: ABI, data: tx.data });
  assert.equal(call.functionName, 'transfer');
  assert.deepEqual(call.args, ['0x1111111111111111111111111111111111111111', 4_000_000n]);
});
