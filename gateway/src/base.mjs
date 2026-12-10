// Base side of the gateway: check incoming USDC, report the reserve and pay
// withdrawals out of the gateway's hot wallet.
import { createPublicClient, createWalletClient, http, parseAbi, keccak256, getAddress, decodeEventLog, encodeFunctionData } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { base, baseSepolia } from 'viem/chains';

const ERC20 = parseAbi([
  'function balanceOf(address) view returns (uint256)',
  'function transfer(address to, uint256 amount) returns (bool)',
  'event Transfer(address indexed from, address indexed to, uint256 value)',
]);

export const USDC = {
  base: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
  'base-sepolia': '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
};

export class Base {
  constructor({ network = 'base-sepolia', rpc, privateKey, usdc, confirmations = 3, publicClient, walletClient }) {
    this.network = network;
    const chain = network === 'base' ? base : baseSepolia;
    this.usdc = getAddress(usdc || USDC[network]);
    this.confirmations = BigInt(confirmations);
    this.account = privateKey ? privateKeyToAccount(privateKey) : null;
    this.address = this.account?.address || null;
    this.pub = publicClient || createPublicClient({ chain, transport: http(rpc) });
    this.wallet = walletClient || (this.account ? createWalletClient({ account: this.account, chain, transport: http(rpc) }) : null);
  }

  // transfersTo returns the USDC transfers to the gateway in a transaction:
  // [{ sourceTx: "0xhash:logIndex", amount: bigint, from }]. It throws while
  // the transaction is unknown, failed or not yet deep enough.
  async transfersTo(txHash) {
    const r = await this.pub.getTransactionReceipt({ hash: txHash });
    if (r.status !== 'success') throw new Error('transaction failed on Base');
    const tip = await this.pub.getBlockNumber();
    if (tip - r.blockNumber + 1n < this.confirmations) throw new Error('waiting for confirmations');
    const out = [];
    for (const log of r.logs) {
      if (getAddress(log.address) !== this.usdc) continue;
      let ev;
      try { ev = decodeEventLog({ abi: ERC20, data: log.data, topics: log.topics }); } catch { continue; }
      if (ev.eventName !== 'Transfer' || getAddress(ev.args.to) !== this.address) continue;
      out.push({ sourceTx: `${txHash.toLowerCase()}:${log.logIndex}`, amount: ev.args.value, from: ev.args.from });
    }
    return out;
  }

  balance() { return this.pub.readContract({ address: this.usdc, abi: ERC20, functionName: 'balanceOf', args: [this.address] }); }
  gasBalance() { return this.pub.getBalance({ address: this.address }); }

  // signTransfer prepares and signs a USDC transfer without sending it, so the
  // caller can save the hash first: a crash can then never pay twice.
  async signTransfer(to, amount) {
    const req = await this.wallet.prepareTransactionRequest({
      account: this.account, to: this.usdc,
      data: encodeFunctionData({ abi: ERC20, functionName: 'transfer', args: [getAddress(to), amount] }),
    });
    const raw = await this.wallet.signTransaction(req);
    return { raw, hash: keccak256(raw), nonce: req.nonce };
  }
  send(raw) { return this.pub.sendRawTransaction({ serializedTransaction: raw }); }

  // receipt: null while unknown, else { ok, deep }.
  async receipt(hash) {
    try {
      const r = await this.pub.getTransactionReceipt({ hash });
      const tip = await this.pub.getBlockNumber();
      return { ok: r.status === 'success', deep: tip - r.blockNumber + 1n >= this.confirmations };
    } catch {
      return null;
    }
  }
  nonce() { return this.pub.getTransactionCount({ address: this.address, blockTag: 'latest' }); }
}
