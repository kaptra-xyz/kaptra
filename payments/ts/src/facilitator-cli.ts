#!/usr/bin/env node
// kaptra-facilitator: runs an x402 facilitator for Kaptra.
//   KAPTRA_RPC   node RPC (default http://127.0.0.1:26657)
//   PORT         default 4020;  HOST default 127.0.0.1
import { KaptraFacilitator, serveFacilitator } from "./facilitator.js";

const rpc = process.env.KAPTRA_RPC ?? "http://127.0.0.1:26657";
const port = Number(process.env.PORT ?? 4020);
const host = process.env.HOST ?? "127.0.0.1";
const f = await KaptraFacilitator.connect(rpc);
await serveFacilitator(f, port, host);
console.log(`kaptra-facilitator: ${f.network}, fee ${(await f.feeBps()) / 100}%, listening on http://${host}:${port}`);
