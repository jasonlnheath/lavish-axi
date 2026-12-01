import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  FEEDBACK_BATCH_ID_RE,
  createFeedbackOutbox,
  feedbackOutboxDir,
  mintFeedbackBatchId,
} from "../src/feedback-outbox.js";
import { buildFeedbackHookPayload } from "../src/feedback-hook.js";

/**
 * One accepted batch exactly as the server would snapshot it for the outbox.
 *
 * @param {string} batchId
 */
function batchPayload(batchId) {
  return buildFeedbackHookPayload({
    key: "abc123",
    batchId,
    session: {
      key: "abc123",
      file: "/tmp/review/report.html",
      status: "feedback",
      dom_snapshot: "<body><h1>Report</h1></body>",
      updated_at: "2026-01-01T00:00:00.000Z",
    },
    prompts: [{ uid: "u1", prompt: "make this column wider", tag: "message", text: "" }],
  });
}

test("the outbox lives beside state.json, one directory for the whole state dir", () => {
  assert.equal(
    feedbackOutboxDir("/home/me/.lavish-axi/state.json"),
    path.join("/home/me/.lavish-axi", "feedback-outbox"),
  );
  assert.equal(feedbackOutboxDir("/tmp/state/state.json"), path.join("/tmp/state", "feedback-outbox"));
});

test("a minted batch id is a UUID-shaped unique string", () => {
  const first = mintFeedbackBatchId();
  const second = mintFeedbackBatchId();
  assert.match(first, FEEDBACK_BATCH_ID_RE);
  assert.notEqual(first, second);
});

test("every hook payload carries a batch id, minted when the caller names none", () => {
  const minted = buildFeedbackHookPayload({
    key: "abc123",
    session: { key: "abc123", file: "/x/a.html", status: "feedback" },
    prompts: [],
  });
  assert.match(String(minted.batch_id), FEEDBACK_BATCH_ID_RE);

  const named = batchPayload("0123456789abcdef-0123456789abcdef-0123456789abcdef-0123456789abcdef");
  assert.equal(named.batch_id, "0123456789abcdef-0123456789abcdef-0123456789abcdef-0123456789abcdef");
  // The batch id is a first-class field of the one payload schema, not a prompt field.
  assert.ok(!named.prompts.some((prompt) => "batch_id" in prompt));
});

test("record then load round-trips a batch in send order and remove clears it", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "lavish-outbox-"));
  const outbox = createFeedbackOutbox(dir);
  try {
    // No directory, no batches: a missing outbox is an empty one, never an error.
    assert.deepEqual((await outbox.load()).entries, []);

    const first = mintFeedbackBatchId();
    const second = mintFeedbackBatchId();
    await outbox.record({ seq: 4, payload: batchPayload(first) });
    await outbox.record({ seq: 5, payload: batchPayload(second) });
    await outbox.record({ seq: 1, payload: batchPayload(mintFeedbackBatchId()) });

    const { entries, skipped } = await outbox.load();
    assert.deepEqual(skipped, []);
    assert.deepEqual(
      entries.map((entry) => entry.seq),
      [1, 4, 5],
      "entries load in send order whatever order the directory lists them",
    );
    const seqOne = entries[0].payload.batch_id;
    assert.deepEqual(
      entries.map((entry) => entry.payload.batch_id),
      [seqOne, first, second],
    );
    assert.deepEqual(entries[1].payload, batchPayload(first), "the recorded payload comes back verbatim");

    await outbox.remove(entries[1]);
    await outbox.remove(entries[1]); // a second remove of the same batch is a no-op
    const after = await outbox.load();
    assert.deepEqual(
      after.entries.map((entry) => entry.seq),
      [1, 5],
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("record writes one whole file per batch and creates the directory on demand", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "lavish-outbox-create-"));
  const outbox = createFeedbackOutbox(path.join(dir, "feedback-outbox"));
  const batchId = mintFeedbackBatchId();
  try {
    await outbox.record({ seq: 7, payload: batchPayload(batchId) });
    const files = await readdir(path.join(dir, "feedback-outbox"));
    assert.deepEqual(files, [`${String(7).padStart(12, "0")}-${batchId}.json`]);
    const raw = JSON.parse(await readFile(path.join(dir, "feedback-outbox", files[0]), "utf8"));
    assert.equal(raw.version, 1);
    assert.equal(raw.seq, 7);
    assert.equal(raw.payload.batch_id, batchId);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("an unreadable or foreign outbox file is skipped with a reason, never dropped silently", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "lavish-outbox-corrupt-"));
  const outbox = createFeedbackOutbox(dir);
  const good = mintFeedbackBatchId();
  try {
    await outbox.record({ seq: 2, payload: batchPayload(good) });
    await writeFile(path.join(dir, `${String(8).padStart(12, "0")}-${mintFeedbackBatchId()}.json`), "{oops");
    await writeFile(
      path.join(dir, `${String(9).padStart(12, "0")}-no-batch-id.json`),
      JSON.stringify({ version: 1, seq: 9, payload: { session: {}, prompts: [] } }),
    );
    await writeFile(
      path.join(dir, `${String(3).padStart(12, "0")}-${mintFeedbackBatchId()}.json`),
      JSON.stringify({ version: 1, seq: "three", payload: batchPayload(mintFeedbackBatchId()) }),
    );
    await writeFile(path.join(dir, "stray.txt"), "not an outbox file");

    const { entries, skipped } = await outbox.load();
    assert.deepEqual(
      entries.map((entry) => entry.payload.batch_id),
      [good],
    );
    const reasons = skipped.map((entry) => entry.reason).sort();
    assert.equal(skipped.length, 3);
    assert.ok(reasons.some((reason) => reason.includes("not valid JSON")));
    assert.ok(reasons.some((reason) => reason.includes("no batch_id")));
    assert.ok(reasons.some((reason) => reason.includes("seq")));
    // The stray file is not an outbox file at all, so it is not reported as skipped either.
    assert.ok(!skipped.some((entry) => entry.file.includes("stray")));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("record refuses a batch whose id cannot name a file, so identity stays one shape", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "lavish-outbox-refuse-"));
  const outbox = createFeedbackOutbox(dir);
  const valid = () => batchPayload(mintFeedbackBatchId());
  try {
    await assert.rejects(
      () => outbox.record({ seq: 1, payload: { ...valid(), batch_id: "../../escape" } }),
      /batch id/,
    );
    await assert.rejects(() => outbox.record({ seq: 1, payload: { ...valid(), batch_id: "" } }), /batch id/);
    await assert.rejects(() => outbox.record({ seq: -1, payload: valid() }), /seq/);
    assert.deepEqual((await outbox.load()).entries, [], "nothing was written by a refused record");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
