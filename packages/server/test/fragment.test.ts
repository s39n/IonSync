/**
 * Large outbound messages are written as 1 MB fragments so the keepalive sweep
 * sees send progress to slow readers; the receiver must still get one intact
 * message. Uses a real ws server/client pair, no sqlite.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { WebSocketServer, WebSocket } from "ws";
import { sendFragmented } from "../src/ws/peer.js";

async function pair(): Promise<{ server: WebSocket; client: WebSocket; close: () => Promise<void> }> {
  const wss = new WebSocketServer({ port: 0 });
  await new Promise<void>((r) => wss.once("listening", () => r()));
  const port = (wss.address() as { port: number }).port;
  const serverSide = new Promise<WebSocket>((r) => wss.once("connection", (ws) => r(ws)));
  const client = new WebSocket(`ws://127.0.0.1:${port}`, { maxPayload: 64 * 1024 * 1024 });
  await new Promise<void>((r) => client.once("open", () => r()));
  const server = await serverSide;
  return {
    server,
    client,
    close: async () => {
      client.terminate();
      await new Promise<void>((r) => wss.close(() => r()));
    },
  };
}

test("fragment: a large binary message arrives whole, written as 1 MB pieces", async () => {
  const { server, client, close } = await pair();
  try {
    const payload = randomBytes(5 * 1024 * 1024 + 123);
    const sends: number[] = [];
    const counting = { send: (d: Uint8Array, o?: object) => { sends.push(d.length); server.send(d, o ?? {}); } };
    const got = new Promise<{ data: Buffer; binary: boolean }>((r) =>
      client.once("message", (data, binary) => r({ data: data as Buffer, binary })));
    sendFragmented(counting as unknown as WebSocket, payload, 1024 * 1024);
    const { data, binary } = await got;
    assert.equal(binary, true);
    assert.ok(Buffer.compare(data, payload) === 0, "reassembled bytes differ");
    assert.equal(sends.length, 6);
    assert.ok(sends.every((n) => n <= 1024 * 1024));
  } finally {
    await close();
  }
});

test("fragment: a large text message arrives whole, multibyte characters intact", async () => {
  const { server, client, close } = await pair();
  try {
    const text = JSON.stringify({ type: "file_push", content: "é—🙂".repeat(400_000) }); // splits mid-character
    const got = new Promise<{ data: Buffer; binary: boolean }>((r) =>
      client.once("message", (data, binary) => r({ data: data as Buffer, binary })));
    sendFragmented(server, text, 64 * 1024);
    const { data, binary } = await got;
    assert.equal(binary, false);
    assert.equal(data.toString("utf8"), text);
  } finally {
    await close();
  }
});

test("fragment: small messages go out as a single frame, unchanged", () => {
  const sent: unknown[] = [];
  sendFragmented({ send: (d: unknown) => sent.push(d) } as unknown as WebSocket, "hello");
  sendFragmented({ send: (d: unknown) => sent.push(d) } as unknown as WebSocket, new Uint8Array(10));
  assert.equal(sent.length, 2);
  assert.equal(sent[0], "hello");
});
