// Holds a node:http response back until the payment for it is settled.
//
// The handler writes to the response as usual, but nothing goes to the network:
// the paywall looks at the status first, takes the money only for a good answer,
// and then either releases what the handler wrote or drops it.
import type { ServerResponse } from "node:http";

export interface HeldResponse {
  /** resolves with true when the handler has finished its answer, false when the client has gone away */
  ended: Promise<boolean>;
  /** the client closed the connection */
  gone(): boolean;
  /** what the handler wrote so far */
  body(): Buffer;
  /** sends what the handler wrote */
  release(): void;
  /** forgets what the handler wrote (body, status, headers); the response can be used afresh */
  drop(): void;
}

const METHODS = ["writeHead", "write", "end", "flushHeaders", "_implicitHeader"] as const;
const FLAGS = ["headersSent", "writableEnded"] as const;

export function holdResponse(res: ServerResponse): HeldResponse {
  const r = res as any;
  const before = { status: res.statusCode, message: res.statusMessage, headers: { ...res.getHeaders() } };
  // other middleware (compression, sessions) may have put its own versions on the object
  const own = METHODS.map((m) => (Object.prototype.hasOwnProperty.call(r, m) ? r[m] : undefined));
  const chunks: Buffer[] = [];
  const callbacks: (() => void)[] = [];
  let started = false, ended = false, closed = res.destroyed;
  let finish!: (answered: boolean) => void;
  const done = new Promise<boolean>((ok) => (finish = ok));
  const onClose = () => { closed = true; finish(false); };
  if (closed) finish(false); else res.once("close", onClose);

  const push = (chunk: any, encoding: any) => {
    if (chunk === undefined || chunk === null) return;
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk, typeof encoding === "string" ? (encoding as BufferEncoding) : "utf8") : Buffer.from(chunk));
  };
  r.writeHead = (status: number, a?: any, b?: any) => {
    if (started) throw Object.assign(new Error("Cannot write headers after they are sent to the client"), { code: "ERR_HTTP_HEADERS_SENT" });
    res.statusCode = status;
    if (typeof a === "string") res.statusMessage = a;
    const headers = typeof a === "string" ? b : (a ?? b);
    if (Array.isArray(headers)) {
      const pairs: [string, any][] = Array.isArray(headers[0]) ? headers : headers.flatMap((h, i) => (i % 2 ? [] : [[h, headers[i + 1]] as [string, any]]));
      for (const [k] of pairs) res.removeHeader(k);
      for (const [k, v] of pairs) res.appendHeader(k, v);
    } else if (headers) {
      for (const [k, v] of Object.entries(headers)) if (v !== undefined) res.setHeader(k, v as any);
    }
    started = true;
    return res;
  };
  // through res.writeHead, as node does it, so that hooks put on it later still run
  const start = () => { if (!started) r.writeHead(res.statusCode); };
  r.flushHeaders = start;
  r._implicitHeader = start; // called directly by compression and express-session
  r.write = (chunk: any, encoding?: any, cb?: any) => {
    if (ended) return false;
    start();
    push(chunk, encoding);
    const f = typeof encoding === "function" ? encoding : cb;
    if (typeof f === "function") process.nextTick(f);
    return true;
  };
  r.end = (chunk?: any, encoding?: any, cb?: any) => {
    if (ended) return res;
    const f = [chunk, encoding, cb].find((x) => typeof x === "function");
    if (f) callbacks.push(f);
    start();
    if (typeof chunk !== "function") push(chunk, encoding);
    ended = true;
    finish(true);
    return res;
  };
  // what a handler or an error handler sees must match what it did
  Object.defineProperty(r, "headersSent", { configurable: true, get: () => started });
  Object.defineProperty(r, "writableEnded", { configurable: true, get: () => ended });

  const restore = () => {
    res.off("close", onClose);
    METHODS.forEach((m, i) => { if (own[i]) r[m] = own[i]; else delete r[m]; });
    for (const f of FLAGS) delete r[f];
  };
  return {
    ended: done,
    gone: () => closed,
    body: () => Buffer.concat(chunks),
    release() {
      restore();
      const body = Buffer.concat(chunks);
      const cb = () => { for (const f of callbacks) f(); };
      if (body.length) res.end(body, cb); else res.end(cb);
    },
    drop() {
      restore();
      for (const k of res.getHeaderNames()) res.removeHeader(k);
      for (const [k, v] of Object.entries(before.headers)) if (v !== undefined) res.setHeader(k, v as any);
      res.statusCode = before.status;
      res.statusMessage = before.message;
      chunks.length = 0;
    },
  };
}
