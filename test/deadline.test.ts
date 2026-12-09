import assert from "node:assert/strict";
import net from "node:net";
import type { Server } from "node:http";
import { afterEach, beforeEach, test } from "node:test";
import { createApp } from "../src/app.ts";
import { harness, type Harness } from "./helpers.ts";

// The per-route body deadline: every body but an item PUT's must arrive in time. A short deadline
// here stands in for the server's 30 s.
const DEADLINE = 300;

let h: Harness;
let server: Server;
let port: number;
beforeEach(async () => {
  h = await harness();
  server = await new Promise<Server>((resolve) => {
    const s = createApp(h.herald, { bodyDeadlineMs: DEADLINE }).listen(0, "127.0.0.1", () => resolve(s));
  });
  port = (server.address() as net.AddressInfo).port;
});
afterEach(async () => {
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
  await h.close();
});

/** Send headers and part of a body, then the rest after `restAfterMs` (or never). Resolves with the reply, or "closed". */
function slowRequest(method: string, path: string, token: string, body: string, restAfterMs: number | null): Promise<string> {
  return new Promise((resolve) => {
    const sock = net.connect(port, "127.0.0.1");
    let reply = "";
    sock.on("data", (d) => (reply += d));
    sock.on("close", () => resolve(reply === "" ? "closed" : reply.split("\r\n")[0]));
    sock.on("error", () => {});
    sock.write(
      `${method} ${path} HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${token}\r\nContent-Type: application/json\r\n` +
        `Content-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n` + body.slice(0, 5)
    );
    if (restAfterMs !== null) setTimeout(() => sock.write(body.slice(5)), restAfterMs);
  });
}

test("a body that doesn't arrive in time is cut off", async () => {
  const agent = await h.addAgent("slow");
  const warned: string[] = [];
  let errored = 0;
  const { warn, error } = console;
  console.warn = (...a: unknown[]) => void warned.push(a.join(" "));
  console.error = () => void errored++;
  try {
    const r = await slowRequest("POST", `/v1/items/${h.keyId("slow", "k")}/messages`, agent.token, '{"message_id":"x"}', null);
    assert.equal(r, "closed");
    // The error handler can run after the socket closes: wait for the line, up to 2 s.
    for (const until = Date.now() + 2000; !warned.some((w) => w.includes("[http]")) && Date.now() < until; ) {
      await new Promise((r) => setTimeout(r, 10));
    }
  } finally {
    Object.assign(console, { warn, error });
  }
  // One line, no stack trace.
  assert.deepEqual(warned.filter((w) => w.includes("[http]")), [`[http] aborted: POST /v1/items/${h.keyId("slow", "k")}/messages (body incomplete)`]);
  assert.equal(errored, 0);
});

test("a body that arrives in time is handled as usual", async () => {
  const agent = await h.addAgent("slow");
  const r = await slowRequest("POST", `/v1/items/${h.keyId("slow", "k")}/resolve`, agent.token, '{"state":"done"}', 50);
  assert.match(r, /^HTTP\/1.1 404/); // reached the route: no such item
});

test("an item PUT may take longer (the server-wide 120 s applies)", async () => {
  const agent = await h.addAgent("slow");
  const r = await slowRequest("PUT", `/v1/items/${h.keyId("slow", "k")}`, agent.token, '{"envelope":"nope"}', DEADLINE * 2);
  assert.match(r, /^HTTP\/1.1 400/); // reached validation, not cut off
});

test("a long-poll sent with Content-Length: 0 outlives the deadline too", async () => {
  const agent = await h.addAgent("slow");
  const r = await new Promise<string>((resolve) => {
    const sock = net.connect(port, "127.0.0.1");
    let reply = "";
    sock.on("data", (d) => (reply += d));
    sock.on("close", () => resolve(reply === "" ? "closed" : reply.split("\r\n")[0]));
    sock.write(
      `GET /v1/events/wait?timeout=1 HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${agent.token}\r\n` +
        `Content-Length: 0\r\nConnection: close\r\n\r\n`
    );
  });
  assert.match(r, /^HTTP\/1.1 200/);
});

test("a long-poll (no body) outlives the deadline", async () => {
  const agent = await h.addAgent("slow");
  const res = await fetch(`http://127.0.0.1:${port}/v1/events/wait?timeout=1`, { headers: { authorization: `Bearer ${agent.token}` } });
  assert.equal(res.status, 200);
});
