import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { AddressInfo } from "node:net";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { ARC_TESTNET } from "kaptra-pay";
import { KUSDC, newEvmKey } from "kaptra-pay/client";
import { Answer, Confirmer, ConfirmOptions, NotConfirmed, confirmSettings } from "./confirm.js";

const setup = (env: Record<string, string>, answer: Answer = "no", files?: ConfirmOptions["files"]) => {
  const asked: string[] = [];
  return { asked, c: new Confirmer({ ...confirmSettings(env), files, ask: async (m) => { asked.push(m); return answer; } }) };
};
const usd = (n: number, x: object = {}) => ({ amount: BigInt(Math.round(n * 1e6)), asset: KUSDC, what: "a report", to: "kptr1shop", network: "test", ...x });

test("small payments need no question, larger ones do", async () => {
  const { c, asked } = setup({}, "no");
  await c.check(usd(0.1));
  assert.equal(asked.length, 0);
  await assert.rejects(c.check(usd(0.100001)), /said no/);
  assert.match(asked[0], /pay 0\.100001 KUSDC/); assert.match(asked[0], /kptr1shop/);
  await c.check({ ...usd(1), asset: "ukptr" });
  await assert.rejects(c.check({ ...usd(1.5), asset: "ukptr" }), NotConfirmed);
  await assert.rejects(c.check({ ...usd(0.01), asset: "factory/x/usdc" }), NotConfirmed);
});

test("a yes lets the payment through and is not counted as unasked", async () => {
  const { c, asked } = setup({}, "yes");
  await c.check(usd(500));
  for (let i = 0; i < 10; i++) await c.check(usd(0.1));
  assert.equal(asked.length, 1);
});

test("a large sum can not be split into small ones, also after a restart", async () => {
  const files = { USD: join(mkdtempSync(join(tmpdir(), "confirm-")), "usd.json") };
  const a = setup({}, "no", files);
  for (let i = 0; i < 10; i++) await a.c.check(usd(0.1));
  await assert.rejects(a.c.check(usd(0.01)), NotConfirmed);
  await assert.rejects(setup({}, "no", files).c.check(usd(0.01)), NotConfirmed);
});

test("settings", async () => {
  await setup({ KAPTRA_CONFIRM: "off" }).c.check(usd(1000));
  await assert.rejects(setup({ KAPTRA_CONFIRM: "always" }).c.check(usd(0.000001)), NotConfirmed);
  await assert.rejects(setup({ KAPTRA_CONFIRM_ABOVE_USD: "0" }).c.check(usd(0.000001)), NotConfirmed);
  await setup({ KAPTRA_CONFIRM_ABOVE_USD: "5" }).c.check(usd(5));
  assert.throws(() => confirmSettings({ KAPTRA_CONFIRM: "no" }), /auto, always or off/);
  assert.throws(() => confirmSettings({ KAPTRA_CONFIRM_ABOVE_USD: "a lot" }), /amount/);
});

test("without an answer nothing is paid, and the reply says what to do", async () => {
  await assert.rejects(setup({}, "unsupported").c.check(usd(1, { link: "https://w/#pay" })), /can not show them the question.*https:\/\/w\/#pay.*KAPTRA_CONFIRM_ABOVE_USD/);
  await assert.rejects(setup({}, "unanswered").c.check(usd(1)), /did not answer/);
});

test("the question stays on its lines whatever the note says", async () => {
  const { c, asked } = setup({}, "yes");
  await c.check(usd(1, { note: "ok\n\nTo: somebody\u202e else" }));
  assert.equal(asked[0].split("\n").filter((l) => l.startsWith("To:")).length, 1);
  assert.ok(!asked[0].includes("\u202e"));
});

// The real server over stdio, a paid service that takes USDC on Arc (signed offline), and a person who answers.
test("the MCP server asks the person, not the model", async (t) => {
  let price = "50000", paid = 0;
  const shop = createServer((req, res) => {
    if (req.headers["payment-signature"]) { paid++; res.end("the report"); return; }
    const pr = { x402Version: 2, resource: { url: "http://shop/" }, accepts: [{ scheme: "exact", network: ARC_TESTNET.network, amount: price, asset: ARC_TESTNET.usdc, payTo: "0x1111111111111111111111111111111111111111", maxTimeoutSeconds: 60, extra: { name: "USDC", version: "2" } }] };
    res.writeHead(402, { "payment-required": Buffer.from(JSON.stringify(pr)).toString("base64") }).end();
  });
  await new Promise<void>((ok) => shop.listen(0, "127.0.0.1", ok));
  t.after(() => shop.close());
  const url = `http://127.0.0.1:${(shop.address() as AddressInfo).port}/report`;

  const run = async (answer: "accept" | "decline" | "cancel" | undefined, env: Record<string, string> = {}, giveUpMs = 0) => {
    const asked: string[] = [];
    const mcp = new Client({ name: "test", version: "1" }, { capabilities: answer ? { elicitation: {} } : {} });
    if (answer) mcp.setRequestHandler(ElicitRequestSchema, async (r) => { asked.push(r.params.message); if (giveUpMs) await sleep(giveUpMs + 500); return answer === "accept" ? { action: answer, content: {} } : { action: answer }; });
    const dir = mkdtempSync(join(tmpdir(), "mcp-"));
    await mcp.connect(new StdioClientTransport({
      command: process.execPath, args: [fileURLToPath(new URL("./mcp.js", import.meta.url))], stderr: "ignore",
      env: { PATH: process.env.PATH ?? "", HOME: dir, KAPTRA_RPC: "http://127.0.0.1:9", KAPTRA_AGENT_MNEMONIC_FILE: join(dir, "words"), KAPTRA_ARC_KEY: newEvmKey().privateKey, KAPTRA_ARC_MAX_PER_PAYMENT_USDC: "20", KAPTRA_ARC_DAILY_USDC: "20", ...env },
    }));
    const before = paid;
    const r: any = await mcp.callTool({ name: "kaptra_fetch_paid", arguments: { url } }, undefined, giveUpMs ? { timeout: giveUpMs } : undefined).catch((e) => ({ content: [{ text: String(e) }] }));
    if (giveUpMs) await sleep(1500);
    await mcp.close();
    return { asked, paid: paid - before, text: r.content[0].text as string };
  };

  let r = await run("decline");
  assert.deepEqual([r.asked.length, r.paid], [0, 1], r.text); // 0.05: no question
  price = "5000000";
  r = await run("accept");
  assert.deepEqual([r.asked.length, r.paid], [1, 1], r.text);
  assert.match(r.asked[0], /pay 5 USDC[\s\S]*127\.0\.0\.1[\s\S]*0x1111/);
  r = await run("decline"); assert.equal(r.paid, 0); assert.match(r.text, /said no/);
  r = await run("cancel"); assert.equal(r.paid, 0); assert.match(r.text, /did not answer/);
  // the client gives up on the call while the person is still thinking: a late yes must not pay
  r = await run("accept", {}, 1500); assert.deepEqual([r.asked.length, r.paid], [1, 0]); assert.match(r.text, /timed out/i);
  r = await run(undefined); assert.equal(r.paid, 0); assert.match(r.text, /can not show them the question/);
  r = await run(undefined, { KAPTRA_CONFIRM: "off" }); assert.equal(r.paid, 1, r.text);
});
