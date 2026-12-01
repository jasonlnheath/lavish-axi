import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

process.env.LAVISH_AXI_HOST = "127.0.0.1";
process.env.LAVISH_AXI_LINK_HOST = "127.0.0.1";

import { serve } from "../src/server.js";
import { canonicalFile, sessionKey } from "../src/session-store.js";
import { createFeedbackOutbox, feedbackOutboxDir } from "../src/feedback-outbox.js";

// The operator's receiver, standing in for firstmate's inbox writer. Every attempt is logged to
// HOOK_LOG with the payload's batch_id and whether it was accepted, and each attempt decides by
// reading the HOOK_MODE_FILE control file: "fail" (or a missing file) refuses, "ok" accepts. The
// receiver being down and coming back later is the exact loss this suite pins down.
const RECEIVER_SCRIPT = `
import { appendFile, readFile, writeFile } from "node:fs/promises";

let raw = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) raw += chunk;
const payload = JSON.parse(raw);

const attemptsFile = process.env.HOOK_ATTEMPTS;
let attempts = 0;
try {
  attempts = Number(await readFile(attemptsFile, "utf8"));
} catch {}
attempts += 1;
await writeFile(attemptsFile, String(attempts));

let mode = "fail";
try {
  mode = (await readFile(process.env.HOOK_MODE_FILE, "utf8")).trim() || "fail";
} catch {}
if (mode !== "ok") {
  await appendFile(process.env.HOOK_LOG, JSON.stringify({ batch_id: payload.batch_id, ok: false }) + "\\n");
  console.error("the receiver refused this delivery");
  process.exit(1);
}
await appendFile(process.env.HOOK_LOG, JSON.stringify({ batch_id: payload.batch_id, ok: true }) + "\\n");
await appendFile(process.env.HOOK_RECORD, JSON.stringify({ payload, attempts }) + "\\n");
`;

/**
 * @param {string} dir
 */
async function receiverPaths(dir) {
  const script = path.join(dir, "receiver.mjs");
  await writeFile(script, RECEIVER_SCRIPT);
  await chmod(script, 0o700);
  return {
    script,
    record: path.join(dir, "record.jsonl"),
    log: path.join(dir, "attempts.jsonl"),
    attempts: path.join(dir, "attempts"),
    mode: path.join(dir, "mode"),
  };
}

/** @param {string} file */
async function readJsonl(file) {
  let raw;
  try {
    raw = await readFile(file, "utf8");
  } catch {
    return [];
  }
  return raw
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line));
}

/**
 * Poll until a condition holds. The condition may return an array (an empty one keeps waiting) or
 * any truthy value; its final value is returned, so tests can destructure what they waited for.
 *
 * @param {() => any} condition
 * @param {string} what
 * @param {number} [timeoutMs]
 * @returns {Promise<any>}
 */
async function waitFor(condition, what, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await condition();
    if (Array.isArray(value) ? value.length > 0 : Boolean(value)) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

/**
 * @param {string} stateFile
 */
function outbox(stateFile) {
  return createFeedbackOutbox(feedbackOutboxDir(stateFile));
}

// The receiver for the end-shutdown race: it takes a beat before deciding (placing the first
// batch's landing while a second board's queue write still holds the store lock), then accepts the
// first batch it is offered and holds every later batch back until HOOK_MODE_FILE says "ok" - so a
// second board's delivery stays owed for exactly as long as the test wants.
const RACE_RECEIVER_SCRIPT = `
import { appendFile, readFile } from "node:fs/promises";

let raw = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) raw += chunk;
const payload = JSON.parse(raw);
await new Promise((resolve) => setTimeout(resolve, 10));

let accepted = 0;
try {
  accepted = (await readFile(process.env.HOOK_RECORD, "utf8")).split("\\n").filter((line) => line.trim()).length;
} catch {}
let mode = "";
try {
  mode = (await readFile(process.env.HOOK_MODE_FILE, "utf8")).trim();
} catch {}
if (mode !== "ok" && accepted > 0) {
  await appendFile(process.env.HOOK_LOG, JSON.stringify({ batch_id: payload.batch_id, ok: false }) + "\\n");
  console.error("the receiver holds later batches back until it is told to take them");
  process.exit(1);
}
await appendFile(process.env.HOOK_LOG, JSON.stringify({ batch_id: payload.batch_id, ok: true }) + "\\n");
await appendFile(process.env.HOOK_RECORD, JSON.stringify({ payload }) + "\\n");
`;

/**
 * @param {string} dir
 */
async function raceReceiverPaths(dir) {
  const script = path.join(dir, "race-receiver.mjs");
  await writeFile(script, RACE_RECEIVER_SCRIPT);
  await chmod(script, 0o700);
  return {
    script,
    record: path.join(dir, "race-record.jsonl"),
    log: path.join(dir, "race-attempts.jsonl"),
    attempts: path.join(dir, "race-attempts"),
    mode: path.join(dir, "race-mode"),
  };
}

/**
 * @param {{
 *   stateFile: string,
 *   script: string,
 *   record: string,
 *   log: string,
 *   attempts: string,
 *   mode: string,
 *   logs?: string[],
 *   idleTimeoutMs?: number | null,
 * }} options
 */
async function startHookedServer({ stateFile, script, record, log, attempts, mode, logs = [], idleTimeoutMs }) {
  const server = await serve({
    port: 0,
    stateFile,
    version: "9.9.9-test",
    log: (line) => logs.push(line),
    idleTimeoutMs,
    feedbackHook: {
      webhook: null,
      command: [process.execPath, script],
      extraEnv: { HOOK_RECORD: record, HOOK_LOG: log, HOOK_ATTEMPTS: attempts, HOOK_MODE_FILE: mode },
      retryDelayMs: 10,
      retryMaxDelayMs: 40,
    },
  });
  return server;
}

/**
 * @param {string} base
 * @param {string} file
 */
async function openSession(base, file) {
  const response = await fetch(`${base}/api/sessions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ file }),
  });
  const body = await response.json();
  assert.equal(body.key, sessionKey(await canonicalFile(file)));
  return body.key;
}

/**
 * The chrome's own same-origin send.
 *
 * @param {string} base
 * @param {string} key
 * @param {object} payload
 */
async function send(base, key, payload) {
  const response = await fetch(`${base}/api/${key}/prompts`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: base },
    body: JSON.stringify(payload),
  });
  return { status: response.status, body: await response.json() };
}

/**
 * @param {string} base
 * @param {string} file
 */
async function pollOnce(base, file) {
  return fetch(`${base}/api/poll?file=${encodeURIComponent(file)}&timeoutMs=0`).then((res) => res.json());
}

const NOTE = (text) => ({ prompts: [{ prompt: text, tag: "message", text: "" }] });

test("a receiver that is down then up: the batch is retried until it lands, with the same batch id", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "lavish-outbox-down-up-"));
  const artifact = path.join(dir, "report.html");
  await writeFile(artifact, "<!doctype html><html><body><h1>report</h1></body></html>");
  const receiver = await receiverPaths(dir);
  const stateFile = path.join(dir, "state.json");
  const logs = [];
  const server = await startHookedServer({ stateFile, ...receiver, logs });
  const base = `http://127.0.0.1:${server.port}`;
  try {
    const key = await openSession(base, artifact);
    const queued = await send(base, key, NOTE("the totals row is misaligned"));
    assert.equal(queued.status, 200, "the reviewer's Send succeeded even though the receiver is down");

    await waitFor(async () => (await readJsonl(receiver.log)).length >= 3, "the receiver's refused attempts");
    const pending = await outbox(stateFile).load();
    assert.equal(pending.entries.length, 1, "the batch is on disk before the browser was told it was accepted");
    const batchId = pending.entries[0].payload.batch_id;
    assert.match(batchId, /^[0-9a-f-]{36}$/);
    assert.equal(pending.entries[0].payload.prompts[0].prompt, "the totals row is misaligned");
    assert.ok(
      logs.some((line) => line.includes("feedback hook command failed for batch")),
      "the retry is visible in the server log",
    );

    // The receiver comes back up: the same batch id lands once, and the outbox empties.
    await writeFile(receiver.mode, "ok");
    const [record] = await waitFor(
      async () => (await readJsonl(receiver.record)).slice(0, 1),
      "the batch to land after the receiver recovered",
    );
    assert.equal(record.payload.batch_id, batchId, "the retry carried the same batch id");
    await waitFor(async () => (await outbox(stateFile).load()).entries.length === 0, "the outbox to empty");
  } finally {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("a restart with pending batches resumes them under the same batch id", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "lavish-outbox-restart-"));
  const artifact = path.join(dir, "report.html");
  await writeFile(artifact, "<!doctype html><html><body><h1>report</h1></body></html>");
  const receiver = await receiverPaths(dir);
  const stateFile = path.join(dir, "state.json");
  const logs = [];
  const first = await startHookedServer({ stateFile, ...receiver, logs });
  try {
    const key = await openSession(`http://127.0.0.1:${first.port}`, artifact);
    await send(`http://127.0.0.1:${first.port}`, key, NOTE("fix the header overlap"));
    await waitFor(async () => (await readJsonl(receiver.log)).length >= 2, "the first server's refused attempts");
  } finally {
    await first.close();
  }

  // The pending batch is inspectable on disk between the two servers, with its full payload.
  const pending = await outbox(stateFile).load();
  assert.equal(pending.entries.length, 1);
  const batchId = pending.entries[0].payload.batch_id;
  assert.equal(pending.entries[0].payload.prompts[0].prompt, "fix the header overlap");

  const second = await startHookedServer({ stateFile, ...receiver, logs });
  try {
    const resumed = logs.find((line) => line.includes("feedback hook resumed"));
    assert.ok(resumed, `the restart resumed the backlog, saw: ${JSON.stringify(logs)}`);
    assert.match(resumed, /1 undelivered batch/);

    await writeFile(receiver.mode, "ok");
    const [record] = await waitFor(
      async () => (await readJsonl(receiver.record)).slice(0, 1),
      "the resumed batch to land",
    );
    assert.equal(record.payload.batch_id, batchId, "the batch id survived the restart");
    await waitFor(async () => (await outbox(stateFile).load()).entries.length === 0, "the outbox to empty");
  } finally {
    await second.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("two batches on one board: the second waits behind the failing first, then both land in order", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "lavish-outbox-two-batches-"));
  const artifact = path.join(dir, "report.html");
  await writeFile(artifact, "<!doctype html><html><body><h1>report</h1></body></html>");
  const receiver = await receiverPaths(dir);
  const stateFile = path.join(dir, "state.json");
  const server = await startHookedServer({ stateFile, ...receiver });
  const base = `http://127.0.0.1:${server.port}`;
  try {
    const key = await openSession(base, artifact);
    await send(base, key, NOTE("first note, the receiver is down for this one"));
    await send(base, key, NOTE("second note, it must not jump the queue"));

    await waitFor(async () => (await readJsonl(receiver.log)).length >= 2, "the first batch's refused attempts");
    const attempts = await readJsonl(receiver.log);
    const pending = await outbox(stateFile).load();
    assert.equal(pending.entries.length, 2, "both batches are on disk");
    const [firstBatch, secondBatch] = pending.entries;
    assert.equal(firstBatch.payload.prompts[0].prompt, "first note, the receiver is down for this one");
    assert.equal(secondBatch.payload.prompts[0].prompt, "second note, it must not jump the queue");
    assert.ok(
      attempts.every((entry) => entry.batch_id === firstBatch.payload.batch_id),
      "only the first batch was attempted while it was pending",
    );
    assert.equal((await readJsonl(receiver.record)).length, 0);

    await writeFile(receiver.mode, "ok");
    const records = await waitFor(async () => {
      const entries = await readJsonl(receiver.record);
      return entries.length >= 2 ? entries.slice(0, 2) : [];
    }, "both batches to land");
    assert.deepEqual(
      records.map((record) => record.payload.prompts[0].prompt),
      ["first note, the receiver is down for this one", "second note, it must not jump the queue"],
      "the batches landed in send order",
    );
    assert.notEqual(records[0].payload.batch_id, records[1].payload.batch_id);
    await waitFor(async () => (await outbox(stateFile).load()).entries.length === 0, "the outbox to empty");
  } finally {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("a poll that drains the prompts never drains the pending hook batch: the full batch still lands", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "lavish-outbox-poll-drain-"));
  const artifact = path.join(dir, "report.html");
  await writeFile(artifact, "<!doctype html><html><body><h1>report</h1></body></html>");
  const receiver = await receiverPaths(dir);
  const stateFile = path.join(dir, "state.json");
  const server = await startHookedServer({ stateFile, ...receiver });
  const base = `http://127.0.0.1:${server.port}`;
  try {
    const key = await openSession(base, artifact);
    await send(base, key, NOTE("widen the amount column"));

    // The agent's poll takes the whole batch out of the ordinary queue.
    const delivered = await pollOnce(base, artifact);
    assert.equal(delivered.status, "feedback");
    assert.equal(delivered.prompts.length, 1);
    assert.equal((await pollOnce(base, artifact)).status, "waiting", "the queue is drained");

    // The hook batch is a snapshot, so it is still pending and still complete.
    const pending = await outbox(stateFile).load();
    assert.equal(pending.entries.length, 1);
    assert.deepEqual(
      pending.entries[0].payload.prompts.map((prompt) => prompt.prompt),
      ["widen the amount column"],
    );

    await writeFile(receiver.mode, "ok");
    const [record] = await waitFor(
      async () => (await readJsonl(receiver.record)).slice(0, 1),
      "the drained batch to land at the receiver",
    );
    assert.equal(record.payload.prompts.length, 1, "the receiver got the full batch, not what the queue had left");
    await waitFor(async () => (await outbox(stateFile).load()).entries.length === 0, "the outbox to empty");
  } finally {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("a hook-less server in between keeps the pending batch, and its own sends stay poll-only", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "lavish-outbox-hookless-"));
  const artifact = path.join(dir, "report.html");
  await writeFile(artifact, "<!doctype html><html><body><h1>report</h1></body></html>");
  const receiver = await receiverPaths(dir);
  const stateFile = path.join(dir, "state.json");
  const logs = [];

  // Server one: a hooked server whose receiver is down, so one batch goes pending.
  const first = await startHookedServer({ stateFile, ...receiver, logs });
  try {
    const key = await openSession(`http://127.0.0.1:${first.port}`, artifact);
    await send(`http://127.0.0.1:${first.port}`, key, NOTE("note recorded while the receiver was down"));
    await waitFor(async () => (await readJsonl(receiver.log)).length >= 2, "the first server's refused attempts");
  } finally {
    await first.close();
  }
  const pendingBatchId = (await outbox(stateFile).load()).entries[0].payload.batch_id;

  // Server two: same state dir, no hook configured at all.
  const second = await serve({ port: 0, stateFile, version: "9.9.9-test", log: (line) => logs.push(line) });
  const secondBase = `http://127.0.0.1:${second.port}`;
  try {
    const key = await openSession(secondBase, artifact);
    const queued = await send(secondBase, key, NOTE("sent while no hook was configured"));
    assert.equal(queued.status, 200);
    // Its send is ordinary feedback: queued for the poll, never pushed to a hook, never recorded.
    const delivered = await pollOnce(secondBase, artifact);
    assert.equal(delivered.status, "feedback");
    assert.deepEqual(
      delivered.prompts.map((prompt) => prompt.prompt),
      ["note recorded while the receiver was down", "sent while no hook was configured"],
    );
    assert.equal((await readJsonl(receiver.record)).length, 0, "a hook-less server pushes nothing");
    const pending = await outbox(stateFile).load();
    assert.equal(pending.entries.length, 1, "the earlier pending batch is kept, untouched");
    assert.equal(pending.entries[0].payload.batch_id, pendingBatchId);
  } finally {
    await second.close();
  }

  // Server three: a hooked server again. The pending batch resumes; the hook-less window's send
  // was never recorded, so it is never hook-delivered - it already left through the poll.
  const third = await startHookedServer({ stateFile, ...receiver, logs });
  try {
    await writeFile(receiver.mode, "ok");
    const records = await waitFor(
      async () => (await readJsonl(receiver.record)).slice(0, 1),
      "the pending batch to land",
    );
    assert.equal(records.length, 1);
    assert.equal(records[0].payload.batch_id, pendingBatchId);
    assert.equal(records[0].payload.prompts[0].prompt, "note recorded while the receiver was down");
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal((await readJsonl(receiver.record)).length, 1, "the hook-less window's send never reaches the hook");
  } finally {
    await third.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("a session that ends with a pending batch still delivers it, reporting the end the way the batch ended it", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "lavish-outbox-end-"));
  const artifact = path.join(dir, "report.html");
  const other = path.join(dir, "other.html");
  await writeFile(artifact, "<!doctype html><html><body><h1>report</h1></body></html>");
  await writeFile(other, "<!doctype html><html><body><h1>other</h1></body></html>");
  const receiver = await receiverPaths(dir);
  const stateFile = path.join(dir, "state.json");
  const server = await startHookedServer({ stateFile, ...receiver });
  const base = `http://127.0.0.1:${server.port}`;
  try {
    const key = await openSession(base, artifact);
    // A second board keeps the server alive after the first session ends.
    await openSession(base, other);
    const sent = await send(base, key, {
      prompts: [{ prompt: "that is everything, ending the review", tag: "message", text: "" }],
      endSession: true,
    });
    assert.equal(sent.status, 200);
    // The final batch still leaves through a poll before the ended state is reported.
    const finalBatch = await pollOnce(base, artifact);
    assert.equal(finalBatch.status, "feedback");
    assert.equal(finalBatch.session_ended, true);
    const ended = await pollOnce(base, artifact);
    assert.equal(ended.status, "ended", "the session ended and the poll queue is closed");
    assert.equal((await outbox(stateFile).load()).entries.length, 1, "the end does not cancel a pending batch");

    await writeFile(receiver.mode, "ok");
    const [record] = await waitFor(
      async () => (await readJsonl(receiver.record)).slice(0, 1),
      "the final batch to land",
    );
    assert.equal(record.payload.session.session_ended, true);
    assert.equal(record.payload.session.ended_by, "user");
    await waitFor(async () => (await outbox(stateFile).load()).entries.length === 0, "the outbox to empty");
  } finally {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("a server with a pending batch does not idle out, and reaps itself once the batch lands", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "lavish-outbox-idle-"));
  const artifact = path.join(dir, "report.html");
  await writeFile(artifact, "<!doctype html><html><body><h1>report</h1></body></html>");
  const receiver = await receiverPaths(dir);
  const stateFile = path.join(dir, "state.json");
  const server = await startHookedServer({ stateFile, ...receiver, idleTimeoutMs: 120 });
  const base = `http://127.0.0.1:${server.port}`;
  try {
    const key = await openSession(base, artifact);
    await send(base, key, NOTE("a note the receiver has not taken yet"));
    await waitFor(async () => (await outbox(stateFile).load()).entries.length === 1, "the batch to be pending");

    // The idle timeout is far past, with no connections, and the server is still delivering.
    await new Promise((resolve) => setTimeout(resolve, 400));
    const health = await fetch(`${base}/health`).then((res) => res.json());
    assert.equal(health.app, "lavish-axi", "a server that owes hook deliveries does not idle out");

    // The batch lands, and then the ordinary idle shutdown takes the server.
    await writeFile(receiver.mode, "ok");
    await waitFor(async () => (await outbox(stateFile).load()).entries.length === 0, "the batch to land");
    await waitFor(
      async () => {
        try {
          await fetch(`${base}/health`);
          return false;
        } catch {
          return true;
        }
      },
      "the idle shutdown after the outbox drained",
      5_000,
    );
  } finally {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("a Send & End held open by its delivery steps down once the batch lands, not at the idle timeout", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "lavish-outbox-end-drain-"));
  const artifact = path.join(dir, "report.html");
  await writeFile(artifact, "<!doctype html><html><body><h1>report</h1></body></html>");
  const receiver = await receiverPaths(dir);
  const stateFile = path.join(dir, "state.json");
  // The idle timeout is far beyond this test, so the only prompt step-down is the end check the
  // drain re-runs.
  const server = await startHookedServer({ stateFile, ...receiver, idleTimeoutMs: 120_000 });
  const base = `http://127.0.0.1:${server.port}`;
  try {
    const key = await openSession(base, artifact);
    const sent = await send(base, key, {
      prompts: [{ prompt: "that is all, ending the review", tag: "message", text: "" }],
      endSession: true,
    });
    assert.equal(sent.status, 200);
    await waitFor(async () => (await outbox(stateFile).load()).entries.length === 1, "the final batch to be pending");
    const heldOpen = await fetch(`${base}/health`).then((res) => res.json());
    assert.equal(heldOpen.app, "lavish-axi", "an ended session's owed delivery still holds the server open");

    await writeFile(receiver.mode, "ok");
    await waitFor(async () => (await outbox(stateFile).load()).entries.length === 0, "the final batch to land");
    await waitFor(
      async () => {
        try {
          await fetch(`${base}/health`);
          return false;
        } catch {
          return true;
        }
      },
      "the drained end-state server to step down",
      5_000,
    );
  } finally {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("an admit landing between the end-shutdown check and its deferred shutdown must not sever that send", async () => {
  // The race is one macrotask wide in the code and wider than that only through the store lock, so
  // each attempt lines the window up deliberately: board B's huge queue write holds the store lock
  // while board A's landing runs the end-shutdown check, whose listSessions then queues behind B -
  // so B's admit is guaranteed to be in flight when the deferred shutdown immediate fires. The
  // whole sequence is retried so a scheduling hiccup on one attempt cannot mask the regression.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const dir = await mkdtemp(path.join(os.tmpdir(), "lavish-outbox-toctou-"));
    let server = null;
    try {
      const alpha = path.join(dir, "alpha.html");
      const beta = path.join(dir, "beta.html");
      await writeFile(alpha, "<!doctype html><html><body><h1>alpha</h1></body></html>");
      await writeFile(beta, "<!doctype html><html><body><h1>beta</h1></body></html>");
      const receiver = await raceReceiverPaths(dir);
      const stateFile = path.join(dir, "state.json");
      server = await startHookedServer({ stateFile, ...receiver, idleTimeoutMs: 60_000 });
      const base = `http://127.0.0.1:${server.port}`;
      const keyAlpha = await openSession(base, alpha);
      const keyBeta = await openSession(base, beta);

      // Board B's send is big enough that its queue write holds the store lock past board A's
      // first landing; its notes are ordinary reviewer words.
      const flood = Array.from({ length: 20_000 }, (_, i) => ({
        prompt: `note ${i}: tighten the margins on this row`,
        tag: "message",
        text: "",
      }));
      assert.ok(JSON.stringify({ prompts: flood, endSession: true }).length < 1_900_000, "the flood fits the body cap");
      const sentAlpha = send(base, keyAlpha, {
        prompts: [{ prompt: "that is all from this board", tag: "message", text: "" }],
        endSession: true,
      });
      const sentBeta = send(base, keyBeta, { prompts: flood, endSession: true });

      const first = await sentAlpha;
      assert.equal(first.status, 200);
      const second = await sentBeta.then(
        (result) => result,
        (error) => error,
      );
      assert.ok(
        !(second instanceof Error) && second.status === 200,
        "a send whose batch was durably recorded must never look failed to the board that sent it",
      );

      // Board A's batch is the first the receiver takes; it lands while board B is still in its
      // queue write, so the end-shutdown check passes with board B not yet admitted.
      await waitFor(async () => (await readJsonl(receiver.record)).length >= 1, "board A's batch to land");
      const heldOpen = await fetch(`${base}/health`).then(
        (res) => res.json(),
        () => null,
      );
      assert.equal(heldOpen?.app, "lavish-axi", "board B's owed delivery holds the server open");

      // The receiver takes board B's batch too, and only then may the server step down.
      await writeFile(receiver.mode, "ok");
      const landed = await waitFor(
        async () => ((await readJsonl(receiver.record)).length >= 2 ? await readJsonl(receiver.record) : []),
        "board B's batch to land after the receiver took it",
      );
      assert.equal(landed.length, 2);
      await waitFor(async () => {
        try {
          await fetch(`${base}/health`);
          return false;
        } catch {
          return true;
        }
      }, "the server to step down after board B's batch landed");
    } finally {
      if (server) await server.close();
      await rm(dir, { recursive: true, force: true });
    }
  }
});

test("a server with no hook configured never creates a feedback outbox", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "lavish-outbox-none-"));
  const artifact = path.join(dir, "report.html");
  await writeFile(artifact, "<!doctype html><html><body><h1>report</h1></body></html>");
  const stateFile = path.join(dir, "state.json");
  const server = await serve({ port: 0, stateFile, version: "9.9.9-test" });
  const base = `http://127.0.0.1:${server.port}`;
  try {
    const key = await openSession(base, artifact);
    const queued = await send(base, key, NOTE("ordinary feedback, no hook anywhere"));
    assert.equal(queued.status, 200);
    const delivered = await pollOnce(base, artifact);
    assert.equal(delivered.status, "feedback");
    const { entries } = await outbox(stateFile).load();
    assert.deepEqual(entries, []);
    // Not even the directory exists: a hook-less server's behavior is byte-for-byte what it was.
    await assert.rejects(() => readFile(feedbackOutboxDir(stateFile), "utf8"), /ENOENT/);
  } finally {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  }
});
