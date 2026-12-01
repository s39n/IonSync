/**
 * Server side of the low-power / churn fixes.
 *
 * - keepaliveVerdict: a peer whose pong is stuck behind a large upload must not
 *   be dropped while data is visibly moving; a silent peer still is.
 * - Version trimming on write: a hidden/config path that is rewritten again and
 *   again keeps only `versionsPerFile` versions immediately (it used to pile up
 *   until the hourly cleanup — ~100 copies of a 23 MB plugin cache in 30 min),
 *   while notes keep the hourly schedule.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { keepaliveVerdict, transferCounters, MIN_SENT_PROGRESS } from "../src/ws/keepalive.js";
import { connectClient, startTestServer, waitForOpen, TEST_PASSWORD, type TestClient } from "./helpers.js";

const sha1 = (s: string) => createHash("sha1").update(Buffer.from(s)).digest("hex");
type Msg = { type: string; [k: string]: unknown };
const ofType = (t: string) => (m: unknown) => (m as Msg).type === t;

test("keepalive: a pong always means alive", () => {
  assert.equal(keepaliveVerdict(true, undefined, undefined), "alive");
});

test("keepalive: no pong and no traffic means dead", () => {
  const c = { read: 1_000, sent: 5_000 };
  assert.equal(keepaliveVerdict(false, c, { ...c }), "dead");
  assert.equal(keepaliveVerdict(false, undefined, c), "dead");
});

test("keepalive: no pong but the peer is still sending us data means alive", () => {
  assert.equal(keepaliveVerdict(false, { read: 1_000, sent: 0 }, { read: 9_000_000, sent: 0 }), "alive");
});

test("keepalive: outgoing progress counts only above the threshold (our pings don't)", () => {
  const prev = { read: 10, sent: 10_000 };
  assert.equal(keepaliveVerdict(false, prev, { read: 10, sent: 10_000 + 14 }), "dead");
  assert.equal(keepaliveVerdict(false, prev, { read: 10, sent: 10_000 + MIN_SENT_PROGRESS }), "alive");
});

test("keepalive: counters exclude bytes still queued in the process", () => {
  assert.deepEqual(transferCounters({ bytesRead: 7, bytesWritten: 5_000, writableLength: 4_000 }), { read: 7, sent: 1_000 });
  assert.equal(transferCounters(undefined), undefined);
});

async function connect(port: number, deviceId: string): Promise<TestClient> {
  const c = connectClient(port);
  await waitForOpen(c);
  const { nonce } = await c.nextMsg<{ nonce: string }>(ofType("challenge"));
  const token = createHash("sha256").update(nonce.slice(0, 16) + TEST_PASSWORD + nonce.slice(16)).digest("hex");
  c.send({ type: "auth", deviceId, token });
  await c.nextMsg(ofType("auth_ok"));
  return c;
}

/** Upload `count` successive versions of `path`, each fast-forwarding the last. */
async function uploadVersions(c: TestClient, path: string, count: number): Promise<void> {
  let base: string | undefined;
  for (let i = 0; i < count; i++) {
    const text = `${path} version ${i} ` + "x".repeat(200);
    c.send({
      type: "file_data", mode: "apply",
      file: { path, sha1: sha1(text), mtime: 1_700_000_000_000 + i * 1_000, action: "active", fileType: "file", size: text.length },
      content: Buffer.from(text).toString("base64"),
      ...(base ? { baseSha1: base } : {}),
    });
    base = sha1(text);
  }
  // The socket is ordered: once history answers, every upload was handled.
  c.send({ type: "file_history", path });
  await c.nextMsg(ofType("file_history_response"));
}

test("versions: a churning config file is trimmed on write; a note is not", async () => {
  const srv = await startTestServer();
  const c = await connect(srv.port, "devA");
  try {
    const keep = srv.ctx.config.cleanup.versionsPerFile;
    const cache = ".obsidian/plugins/similarity/index.json";
    const note = "Notes/Draft.md";
    await uploadVersions(c, cache, keep + 4);
    await uploadVersions(c, note, keep + 4);

    assert.equal(srv.ctx.db.getVersions(cache).length, keep, "config path trimmed to versionsPerFile right away");
    assert.equal(srv.ctx.db.getFile(cache)?.sha1, sha1(`${cache} version ${keep + 3} ` + "x".repeat(200)), "the head survives");
    assert.equal(srv.ctx.db.getVersions(note).length, keep + 4, "notes wait for the periodic cleanup");
  } finally {
    c.close();
    await srv.stop();
  }
});
