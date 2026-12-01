import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  FEEDBACK_HOOK_FLAG_HINTS,
  FeedbackHookConfigError,
  buildFeedbackHookPayload,
  createFeedbackHookDelivery,
  describeFeedbackWebhook,
  normalizeFeedbackWebhookUrl,
  parseFeedbackHookCommand,
  parseFeedbackHookEnv,
  resolveFeedbackHookConfig,
} from "../src/feedback-hook.js";
import { createFeedbackOutbox } from "../src/feedback-outbox.js";

// A stand-in for the operator's receiver: it records every attempt it sees (with the payload's
// batch id) to HOOK_LOG, every accepted payload to HOOK_RECORD, and it decides per attempt by
// reading the HOOK_MODE_FILE control file - "fail" (or a missing file) refuses, "ok" accepts.
// The receiver being down and coming back is the whole failure mode durable delivery exists for,
// so the test has to be able to flip it mid-flight.
const HOOK_SCRIPT = `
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
await appendFile(
  process.env.HOOK_RECORD,
  JSON.stringify({ payload, argv: process.argv.slice(1), secret: process.env.LAVISH_TEST_HOOK_SECRET || null, attempts }) + "\\n",
);
if (process.env.HOOK_DELAY_MS) await new Promise((resolve) => setTimeout(resolve, Number(process.env.HOOK_DELAY_MS)));
`;

async function createHookDir() {
  const dir = await mkdtemp(path.join(os.tmpdir(), "lavish-feedback-hook-"));
  const script = path.join(dir, "hook.mjs");
  await writeFile(script, HOOK_SCRIPT);
  await chmod(script, 0o700);
  return {
    dir,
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
 * Poll until a condition holds. Delivery is asynchronous and retried on its own clock, so tests
 * observe the receiver and the outbox rather than sleeping a magic number. The condition may return
 * an array (an empty one keeps waiting) or any truthy value; its final value is returned.
 *
 * @param {() => any} condition
 * @param {number} [timeoutMs]
 * @param {string} [what]
 * @returns {Promise<any>}
 */
async function waitFor(condition, timeoutMs = 8_000, what = "condition") {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await condition();
    if (Array.isArray(value) ? value.length > 0 : Boolean(value)) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** @param {string} file */
async function countLines(file) {
  return (await readJsonl(file)).length;
}

/**
 * @param {{ at?: string }} [options]
 */
function annotationPayload({ at } = {}) {
  return buildFeedbackHookPayload({
    key: "abc123",
    session: {
      key: "abc123",
      file: "/tmp/review/report.html",
      status: "feedback",
      dom_snapshot: "<body><h1>Report</h1></body>",
      updated_at: "2026-01-01T00:00:00.000Z",
    },
    at,
    prompts: [
      {
        uid: "u1",
        prompt: "make this column wider",
        selector: "table.budget td.amount",
        tag: "div",
        text: "Amount",
        attachments: [],
      },
      { uid: "u2", prompt: "ship it", tag: "message", text: "" },
    ],
  });
}

test("no hook flags and no hook environment leaves the server with no hook at all", () => {
  assert.equal(resolveFeedbackHookConfig({ env: {} }), null);
  assert.equal(resolveFeedbackHookConfig({ webhookFlag: "", commandFlag: "  ", hookEnvFlags: [], env: {} }), null);
  assert.equal(createFeedbackHookDelivery(null), null);
  assert.equal(createFeedbackHookDelivery({ webhook: null, command: null }), null);
});

test("flags configure the hook, and a flag beats the environment it duplicates", () => {
  const fromFlags = resolveFeedbackHookConfig({
    webhookFlag: "http://127.0.0.1:8080/inbox",
    commandFlag: "'/usr/bin/inbox-merge' '--json'",
    hookEnvFlags: ["FIRSTMATE_SIGNING_SECRET=s3cret"],
    env: {},
  });
  assert.deepEqual(fromFlags, {
    webhook: "http://127.0.0.1:8080/inbox",
    command: ["/usr/bin/inbox-merge", "--json"],
    extraEnv: { FIRSTMATE_SIGNING_SECRET: "s3cret" },
  });

  const fromEnvironment = resolveFeedbackHookConfig({
    env: {
      LAVISH_AXI_FEEDBACK_WEBHOOK: "https://rig.example/inbox",
      LAVISH_AXI_FEEDBACK_CMD: "merge-inbox --json",
    },
  });
  assert.deepEqual(fromEnvironment, {
    webhook: "https://rig.example/inbox",
    command: ["merge-inbox", "--json"],
    extraEnv: {},
  });

  const flagWins = resolveFeedbackHookConfig({
    webhookFlag: "http://127.0.0.1:8080/inbox",
    env: { LAVISH_AXI_FEEDBACK_WEBHOOK: "https://rig.example/inbox" },
  });
  assert.equal(flagWins.webhook, "http://127.0.0.1:8080/inbox");
});

test("a webhook that is not an http(s) URL is refused with actionable suggestions", () => {
  for (const value of ["not-a-url", "file:///etc/passwd", "ftp://rig.example/inbox"]) {
    assert.throws(
      () => resolveFeedbackHookConfig({ webhookFlag: value, env: {} }),
      (error) => {
        assert.ok(error instanceof FeedbackHookConfigError, `${value} refused as a configuration error`);
        assert.ok(error.suggestions.some((hint) => hint.includes("lavish-axi server --help")));
        assert.ok(error.suggestions.some((hint) => hint.includes("LAVISH_AXI_FEEDBACK_WEBHOOK")));
        return true;
      },
      value,
    );
  }
  assert.equal(normalizeFeedbackWebhookUrl("http://rig.example/inbox?token=x"), "http://rig.example/inbox?token=x");
});

test("--feedback-cmd is split into words without a shell, quoting groups words, and an unterminated quote is refused", () => {
  assert.deepEqual(parseFeedbackHookCommand("merge-inbox --json"), ["merge-inbox", "--json"]);
  assert.deepEqual(parseFeedbackHookCommand("'node hook.mjs'   '--json'"), ["node hook.mjs", "--json"]);
  assert.deepEqual(parseFeedbackHookCommand('node "hook with spaces.mjs" --json'), [
    "node",
    "hook with spaces.mjs",
    "--json",
  ]);
  // No shell ran this, so $VAR stayed literal text instead of becoming an expanded secret.
  assert.deepEqual(parseFeedbackHookCommand("merge --token $FIRSTMATE_SIGNING_SECRET"), [
    "merge",
    "--token",
    "$FIRSTMATE_SIGNING_SECRET",
  ]);
  assert.throws(() => parseFeedbackHookCommand("merge 'unterminated"), FeedbackHookConfigError);
  assert.throws(() => parseFeedbackHookCommand("   "), FeedbackHookConfigError);
});

test("--feedback-hook-env carries a secret to the hook without spelling it into the command", () => {
  assert.deepEqual(parseFeedbackHookEnv(["TOKEN=abc"], {}), { TOKEN: "abc" });
  assert.deepEqual(parseFeedbackHookEnv(["TOKEN"], { TOKEN: "from-server-environment" }), {
    TOKEN: "from-server-environment",
  });
  assert.deepEqual(parseFeedbackHookEnv(["A=1", "B=2"], {}), { A: "1", B: "2" });
  for (const value of ["", "   ", "=abc", "BAD NAME=1", "TOKEN="]) {
    assert.throws(() => parseFeedbackHookEnv([value], { TOKEN: "x" }), FeedbackHookConfigError, JSON.stringify(value));
  }
  assert.throws(
    () => parseFeedbackHookEnv(["MISSING"], {}),
    (error) => {
      assert.ok(error instanceof FeedbackHookConfigError);
      assert.ok(error.suggestions.some((hint) => hint.includes("MISSING")));
      return true;
    },
    "a bare KEY the server does not have is a refused configuration",
  );
});

test("the payload is the feedback object a poll hands the agent for the same batch, plus its batch id", () => {
  const payload = annotationPayload();
  assert.deepEqual(Object.keys(payload).sort(), ["at", "batch_id", "dom_snapshot", "prompts", "session"]);
  assert.deepEqual(payload.session, {
    file: "/tmp/review/report.html",
    key: "abc123",
    status: "feedback",
  });
  assert.equal(payload.dom_snapshot, "<body><h1>Report</h1></body>");
  assert.equal(payload.at, "2026-01-01T00:00:00.000Z");
  assert.deepEqual(payload.prompts[0], {
    uid: "u1",
    prompt: "make this column wider",
    selector: "table.budget td.amount",
    tag: "div",
    text: "Amount",
    attachments: [],
  });

  // An end that rode on the note is reported the way a poll reports it, not as a new field.
  const ended = buildFeedbackHookPayload({
    key: "abc123",
    session: { key: "abc123", file: "/tmp/review/report.html", status: "ended", ended_by: "user" },
    prompts: [{ uid: "u1", prompt: "done, ending the review", tag: "message", text: "" }],
    at: "2026-01-01T00:01:00.000Z",
  });
  assert.deepEqual(ended.session, {
    file: "/tmp/review/report.html",
    key: "abc123",
    status: "feedback",
    session_ended: true,
    ended_by: "user",
  });
  // The batch id a caller names is the id the payload carries: identity is never re-minted.
  const named = buildFeedbackHookPayload({
    key: "abc123",
    batchId: "named-batch-id",
    session: { key: "abc123", file: "/tmp/review/report.html", status: "feedback" },
    prompts: [],
  });
  assert.equal(named.batch_id, "named-batch-id");
});

test("a command hook receives the payload as one JSON object on stdin, and never its secret in argv", async () => {
  const { dir, script, record, log, attempts, mode } = await createHookDir();
  const logs = [];
  try {
    await writeFile(mode, "ok");
    const delivery = createFeedbackHookDelivery(
      {
        webhook: null,
        command: [process.execPath, script, "--json"],
        extraEnv: {
          HOOK_RECORD: record,
          HOOK_LOG: log,
          HOOK_ATTEMPTS: attempts,
          HOOK_MODE_FILE: mode,
          LAVISH_TEST_HOOK_SECRET: "s3cret",
        },
      },
      { logFailure: (line) => logs.push(`failure: ${line}`), logSuccess: (line) => logs.push(`success: ${line}`) },
    );

    const payload = annotationPayload();
    const accepted = await delivery.accept(payload);
    assert.equal(accepted.recorded, false, "no outbox was injected, so nothing was recorded on disk");
    assert.equal(accepted.batch_id, payload.batch_id);
    await waitFor(async () => (await countLines(record)) >= 1, 8_000, "the delivery to land");
    await waitFor(() => logs.length >= 1, 8_000, "the success line");
    const [entry] = await readJsonl(record);
    assert.deepEqual(
      entry.payload.prompts.map((prompt) => prompt.prompt),
      ["make this column wider", "ship it"],
    );
    assert.equal(entry.payload.session.file, "/tmp/review/report.html");
    assert.equal(entry.payload.batch_id, payload.batch_id, "the id the accept minted is the id that landed");
    assert.equal(entry.argv.join(" "), `${script} --json`);
    // The secret arrived through the environment the operator named, not through the command line
    // every `ps` on the machine can read.
    assert.equal(entry.secret, "s3cret");
    assert.ok(!entry.argv.includes("s3cret"));
    assert.deepEqual(logs, [`success: feedback hook command delivered batch ${payload.batch_id}`]);
    assert.deepEqual(delivery.pending(), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("accept never waits for the receiver, so a slow endpoint cannot hold up the send", async () => {
  const { dir, script, record, log, attempts, mode } = await createHookDir();
  try {
    await writeFile(mode, "ok");
    const delivery = createFeedbackHookDelivery(
      {
        webhook: null,
        command: [process.execPath, script],
        extraEnv: {
          HOOK_RECORD: record,
          HOOK_LOG: log,
          HOOK_ATTEMPTS: attempts,
          HOOK_MODE_FILE: mode,
          HOOK_DELAY_MS: "200",
        },
      },
      { retryDelayMs: 5 },
    );
    const startedAt = Date.now();
    await delivery.accept(annotationPayload());
    const waitedMs = Date.now() - startedAt;
    assert.ok(waitedMs < 100, `accept() returned in ${waitedMs}ms while the receiver was still running`);
    assert.equal(delivery.pending().length, 1, "the batch is queued behind its own in-flight delivery");
    await waitFor(async () => (await countLines(record)) >= 1);
    assert.equal((await readJsonl(record)).length, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("deliveries land in send order so a hook that appends to an inbox never races itself", async () => {
  const { dir, script, record, log, attempts, mode } = await createHookDir();
  try {
    await writeFile(mode, "ok");
    const delivery = createFeedbackHookDelivery(
      {
        webhook: null,
        command: [process.execPath, script],
        extraEnv: {
          HOOK_RECORD: record,
          HOOK_LOG: log,
          HOOK_ATTEMPTS: attempts,
          HOOK_MODE_FILE: mode,
          HOOK_DELAY_MS: "40",
        },
      },
      { retryDelayMs: 5 },
    );
    await delivery.accept(annotationPayload({ at: "2026-01-01T00:00:01.000Z" }));
    await delivery.accept(annotationPayload({ at: "2026-01-01T00:00:02.000Z" }));
    await waitFor(async () => (await countLines(record)) >= 2);
    const entries = await readJsonl(record);
    assert.deepEqual(
      entries.map((entry) => entry.payload.at),
      ["2026-01-01T00:00:01.000Z", "2026-01-01T00:00:02.000Z"],
      "the first Send reached the receiver first, even though both deliveries were in flight",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("overlapping accepts stay in send order even when the later send's record write lands first", async () => {
  const received = [];
  const receiver = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
    });
    req.on("end", () => {
      received.push(JSON.parse(raw).batch_id);
      res.writeHead(204).end();
    });
  });
  await new Promise((resolve) => receiver.listen(0, "127.0.0.1", () => resolve()));
  const receiverPort = /** @type {import("node:net").AddressInfo} */ (receiver.address()).port;
  try {
    const firstPayload = annotationPayload({ at: "2026-01-01T00:00:01.000Z" });
    const secondPayload = annotationPayload({ at: "2026-01-01T00:00:02.000Z" });
    const delivery = createFeedbackHookDelivery(
      { webhook: `http://127.0.0.1:${receiverPort}/inbox`, command: null, extraEnv: {} },
      {
        outbox: {
          // Two tabs Send at once and the later batch's disk write settles first; the queue must
          // still deliver the first send's batch before the second's.
          record: async (entry) => {
            await new Promise((resolve) => setTimeout(resolve, entry.seq === 1 ? 60 : 5));
          },
          remove: async () => {},
          load: async () => ({ entries: [], skipped: [] }),
        },
      },
    );
    const accepts = await Promise.all([delivery.accept(firstPayload), delivery.accept(secondPayload)]);
    assert.deepEqual(
      accepts.map((accepted) => accepted.seq),
      [1, 2],
      "the seq order is the send order",
    );
    assert.deepEqual(
      accepts.map((accepted) => accepted.recorded),
      [true, true],
      "each accept resolved only after its own record write completed",
    );
    await waitFor(() => received.length >= 2, 8_000, "both batches to reach the receiver");
    assert.deepEqual(
      received,
      [firstPayload.batch_id, secondPayload.batch_id],
      "the receiver saw the first send's batch first, not the one whose record write was faster",
    );
    delivery.close();
  } finally {
    await new Promise((resolve) => receiver.close(resolve));
  }
});

test("a drain while another accept is mid-record waits for that send, never severing its response", async () => {
  const received = [];
  const receiver = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
    });
    req.on("end", () => {
      received.push(JSON.parse(raw).batch_id);
      res.writeHead(204).end();
    });
  });
  await new Promise((resolve) => receiver.listen(0, "127.0.0.1", () => resolve()));
  const receiverPort = /** @type {import("node:net").AddressInfo} */ (receiver.address()).port;
  try {
    const firstPayload = annotationPayload({ at: "2026-01-01T00:00:01.000Z" });
    const secondPayload = annotationPayload({ at: "2026-01-01T00:00:02.000Z" });
    const drains = [];
    let resolvedAccepts = 0;
    const delivery = createFeedbackHookDelivery(
      { webhook: `http://127.0.0.1:${receiverPort}/inbox`, command: null, extraEnv: {} },
      {
        outbox: {
          // Two boards Send & End at once and the second batch's record write is the slow one, so
          // the first batch lands while the second accept is still mid-record.
          record: async (entry) => {
            await new Promise((resolve) => setTimeout(resolve, entry.seq === 1 ? 5 : 120));
          },
          remove: async () => {},
          load: async () => ({ entries: [], skipped: [] }),
        },
        // The server's drained wiring in miniature: the step-down check may run only when the
        // engine says it owes nothing more.
        onDrained: () => {
          drains.push({ resolvedAccepts, busy: delivery.busy() });
        },
      },
    );
    const accepts = [delivery.accept(firstPayload), delivery.accept(secondPayload)];
    for (const accept of accepts) accept.then(() => (resolvedAccepts += 1));

    await waitFor(() => received.length >= 1, 8_000, "the first batch to land");
    assert.equal(delivery.pending().length, 0, "the second batch is still mid-record, not inserted");
    assert.equal(delivery.busy(), true, "a send between its seq mint and its insert is owed work");

    const settled = await Promise.all(accepts);
    assert.deepEqual(
      settled.map((accepted) => accepted.recorded),
      [true, true],
      "both sends were answered only after their records were on disk",
    );
    await waitFor(() => received.length >= 2 && drains.length >= 1, 8_000, "the second batch to land and the drain");
    assert.deepEqual(received, [firstPayload.batch_id, secondPayload.batch_id]);
    assert.deepEqual(
      drains,
      [{ resolvedAccepts: 2, busy: false }],
      "the drain fired once, after both sends had landed - not on the momentarily-empty queue",
    );
    delivery.close();
  } finally {
    await new Promise((resolve) => receiver.close(resolve));
  }
});

test("a receiver that is down is retried until it is up, and the same batch id lands exactly once", async () => {
  const { dir, script, record, log, attempts, mode } = await createHookDir();
  const logs = [];
  try {
    const delivery = createFeedbackHookDelivery(
      {
        webhook: null,
        command: [process.execPath, script],
        extraEnv: { HOOK_RECORD: record, HOOK_LOG: log, HOOK_ATTEMPTS: attempts, HOOK_MODE_FILE: mode },
      },
      {
        retryDelayMs: 10,
        logFailure: (line) => logs.push(line),
        logSuccess: (line) => logs.push(line),
      },
    );
    const payload = annotationPayload();
    await delivery.accept(payload);
    // The receiver is down: attempts pile up, the batch stays pending, nothing lands.
    await waitFor(async () => (await countLines(log)) >= 2, 8_000, "at least two refused attempts");
    assert.equal((await readJsonl(record)).length, 0);
    const pending = delivery.pending();
    assert.deepEqual(
      pending.map((entry) => entry.batch_id),
      [payload.batch_id],
    );
    assert.ok(pending[0].attempts >= 2, "the failure count is visible while the batch is pending");
    assert.match(logs[0], new RegExp(`feedback hook command failed for batch ${payload.batch_id}`));
    assert.match(logs[0], /retrying in/);

    // The receiver comes back: the same batch id, unchanged payload, lands once.
    await writeFile(mode, "ok");
    await waitFor(async () => (await countLines(record)) >= 1);
    const [entry] = await readJsonl(record);
    assert.equal(entry.payload.batch_id, payload.batch_id);
    assert.deepEqual(entry.payload.prompts, payload.prompts);
    await waitFor(() => delivery.pending().length === 0, 8_000, "the engine to settle after its landing");
    assert.deepEqual(delivery.pending(), []);
    assert.match(logs.at(-1), new RegExp(`delivered batch ${payload.batch_id} on attempt`));
    // And it is never delivered twice once it has landed.
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal((await readJsonl(record)).length, 1);
    const attemptLog = await readJsonl(log);
    assert.ok(attemptLog.every((entry) => entry.batch_id === payload.batch_id));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the retry rate is bounded, not the attempt count: backoff doubles to a cap and close() stops it", async () => {
  // The cadence is measured over a loopback webhook, not a spawned command: one attempt costs the
  // engine's own backoff wait plus a millisecond-scale request on every platform, whereas a spawn
  // costs a process start (~100ms on Windows) that drowns the waits the test exists to observe.
  const attempts = [];
  const receiver = createServer((req, res) => {
    req.on("data", () => {});
    req.on("end", () => {
      // performance.now() is monotonic: a wall-clock step mid-test cannot shrink the span below.
      attempts.push(performance.now());
      res.writeHead(503).end("receiver down");
    });
  });
  await new Promise((resolve) => receiver.listen(0, "127.0.0.1", () => resolve()));
  const receiverPort = /** @type {import("node:net").AddressInfo} */ (receiver.address()).port;
  const logs = [];
  try {
    const delivery = createFeedbackHookDelivery(
      { webhook: `http://127.0.0.1:${receiverPort}/inbox`, command: null, extraEnv: {} },
      { retryDelayMs: 5, retryMaxDelayMs: 30, logFailure: (line) => logs.push(line) },
    );
    await delivery.accept(annotationPayload());
    // Waits double from 5ms to the 30ms cap: 5, 10, 20, 30, 30, ... Six attempts therefore need at
    // least 95ms of the engine's own waiting. Waiting for them (rather than counting attempts in a
    // fixed window) proves the retries keep up without depending on how fast the machine is, and a
    // give-up that stops after one or two attempts never gets here.
    await waitFor(() => attempts.length >= 6, 8_000, "a kept-up retry cadence");
    const spanMs = attempts[5] - attempts[0];
    assert.ok(spanMs >= 90, `expected the backoff's own waits to pace the attempts, saw 6 in ${spanMs}ms`);
    const waits = logs.map((line) => Number(/retrying in (\d+)ms/.exec(line)?.[1]));
    assert.deepEqual(
      waits.slice(0, 5),
      [5, 10, 20, 30, 30],
      "the backoff doubles from the floor to the cap and stays there",
    );
    assert.ok(
      waits.every((wait) => wait >= 5 && wait <= 30),
      "every wait stays inside the configured bounds",
    );
    assert.equal(delivery.pending().length, 1, "the receiver is still down, so the batch stays queued");

    delivery.close();
    // An attempt already in flight is allowed to finish; settle, then nothing more moves.
    await new Promise((resolve) => setTimeout(resolve, 150));
    const stopped = attempts.length;
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.ok(attempts.length <= stopped + 1, "close() halts the retries of a pending batch");
  } finally {
    await new Promise((resolve) => receiver.close(resolve));
  }
});

test("a batch is durable across a restart: the outbox file holds the payload, and a later engine resumes it", async () => {
  const { dir, script, record, log, attempts, mode } = await createHookDir();
  const outboxDir = path.join(dir, "feedback-outbox");
  const outbox = createFeedbackOutbox(outboxDir);
  try {
    const first = createFeedbackHookDelivery(
      {
        webhook: null,
        command: [process.execPath, script],
        extraEnv: { HOOK_RECORD: record, HOOK_LOG: log, HOOK_ATTEMPTS: attempts, HOOK_MODE_FILE: mode },
      },
      { retryDelayMs: 5, outbox },
    );
    const payload = annotationPayload();
    const accepted = await first.accept(payload);
    assert.equal(accepted.recorded, true, "the batch was written to disk before the caller was told it was accepted");
    await waitFor(async () => (await countLines(log)) >= 1, 8_000, "the first refused attempt");
    const files = await readdir(outboxDir);
    assert.equal(files.length, 1);
    assert.match(files[0], new RegExp(payload.batch_id));

    // The server restarts while the batch is pending: a new engine over the same outbox.
    first.close();
    const second = createFeedbackHookDelivery(
      {
        webhook: null,
        command: [process.execPath, script],
        extraEnv: { HOOK_RECORD: record, HOOK_LOG: log, HOOK_ATTEMPTS: attempts, HOOK_MODE_FILE: mode },
      },
      { retryDelayMs: 5, outbox: createFeedbackOutbox(outboxDir) },
    );
    const { resumed } = await second.ready;
    assert.equal(resumed, 1);
    assert.deepEqual(
      second.pending().map((entry) => entry.batch_id),
      [payload.batch_id],
    );

    await writeFile(mode, "ok");
    await waitFor(async () => (await countLines(record)) >= 1);
    const [entry] = await readJsonl(record);
    assert.equal(entry.payload.batch_id, payload.batch_id, "the retry after the restart kept the same batch id");
    await waitFor(async () => (await readdir(outboxDir)).length === 0, 8_000, "a delivered batch to leave the outbox");
    assert.deepEqual(await readdir(outboxDir), [], "a delivered batch leaves the outbox");
    await waitFor(() => second.pending().length === 0, 8_000, "the resumed engine to settle");
    assert.deepEqual(second.pending(), []);
    second.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a second batch waits behind a failing first, then both land in send order", async () => {
  const { dir, script, record, log, attempts, mode } = await createHookDir();
  try {
    const delivery = createFeedbackHookDelivery(
      {
        webhook: null,
        command: [process.execPath, script],
        extraEnv: { HOOK_RECORD: record, HOOK_LOG: log, HOOK_ATTEMPTS: attempts, HOOK_MODE_FILE: mode },
      },
      { retryDelayMs: 5 },
    );
    const firstPayload = annotationPayload({ at: "2026-01-01T00:00:01.000Z" });
    const secondPayload = annotationPayload({ at: "2026-01-01T00:00:02.000Z" });
    await delivery.accept(firstPayload);
    await delivery.accept(secondPayload);
    await waitFor(async () => (await countLines(log)) >= 2, 8_000, "the first batch's refused attempts");
    const attemptLog = await readJsonl(log);
    assert.ok(
      attemptLog.every((entry) => entry.batch_id === firstPayload.batch_id),
      "the second batch was never attempted while the first was pending",
    );
    assert.equal((await readJsonl(record)).length, 0);

    await writeFile(mode, "ok");
    await waitFor(async () => (await countLines(record)) >= 2);
    const entries = await readJsonl(record);
    assert.deepEqual(
      entries.map((entry) => entry.payload.at),
      ["2026-01-01T00:00:01.000Z", "2026-01-01T00:00:02.000Z"],
      "the first batch landed first, the second behind it",
    );
    assert.notEqual(entries[0].payload.batch_id, entries[1].payload.batch_id);
    delivery.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a record write that fails degrades to in-memory retries and never breaks the accept", async () => {
  const { dir, script, record, log, attempts, mode } = await createHookDir();
  const logs = [];
  try {
    await writeFile(mode, "ok");
    const delivery = createFeedbackHookDelivery(
      {
        webhook: null,
        command: [process.execPath, script],
        extraEnv: { HOOK_RECORD: record, HOOK_LOG: log, HOOK_ATTEMPTS: attempts, HOOK_MODE_FILE: mode },
      },
      {
        logFailure: (line) => logs.push(line),
        outbox: {
          record: async () => {
            throw new Error("disk on fire");
          },
          remove: async () => {},
          load: async () => ({ entries: [], skipped: [] }),
        },
      },
    );
    const accepted = await delivery.accept(annotationPayload());
    assert.equal(accepted.recorded, false, "the write failed, and the accept still resolved");
    assert.match(logs[0], /feedback outbox record failed/);
    assert.match(logs[0], /disk on fire/);
    await waitFor(async () => (await countLines(record)) >= 1);
    // The receiver's append is visible before its exit reaches the engine (a wide window on
    // Windows, where process teardown is slow), so wait for the engine to reap the delivered
    // batch, not just for the receiver's own side effect.
    await waitFor(() => delivery.pending().length === 0, 8_000, "the engine to settle after the landing");
    assert.deepEqual(delivery.pending(), []);
    delivery.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("accept refuses a payload with no batch id: identity is not optional", async () => {
  const delivery = createFeedbackHookDelivery(
    { webhook: null, command: [process.execPath, "-e", ""], extraEnv: {} },
    {},
  );
  await assert.rejects(() => delivery.accept({ prompts: [], session: {} }), /batch id/);
  await assert.rejects(() => delivery.accept({ ...annotationPayload(), batch_id: "" }), /batch id/);
});

test("a command that cannot be spawned is retried at a bounded rate, never thrown at the sender", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "lavish-feedback-hook-"));
  const logs = [];
  try {
    const delivery = createFeedbackHookDelivery(
      { webhook: null, command: [path.join(dir, "definitely-not-installed")], extraEnv: {} },
      { retryDelayMs: 5, logFailure: (line) => logs.push(line) },
    );
    await delivery.accept(annotationPayload());
    await waitFor(() => logs.length >= 2, 8_000, "a failure line per failed attempt");
    assert.match(logs[0], /feedback hook command failed for batch/);
    assert.match(logs[0], /retrying in/);
    assert.equal(delivery.pending().length, 1);
    delivery.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a command that hangs is killed by its timeout on every attempt and stays pending", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "lavish-feedback-hook-"));
  try {
    const hangingScript = path.join(dir, "hang.mjs");
    await writeFile(hangingScript, "setTimeout(() => process.exit(0), 10_000);\n");
    const delivery = createFeedbackHookDelivery(
      { webhook: null, command: [process.execPath, hangingScript], extraEnv: {} },
      { retryDelayMs: 5, timeoutMs: 60 },
    );
    const startedAt = Date.now();
    await delivery.accept(annotationPayload());
    await waitFor(() => delivery.pending()[0]?.attempts >= 2, 8_000, "two timed-out attempts");
    assert.match(delivery.pending()[0].last_detail, /no exit within 60ms/);
    assert.ok(Date.now() - startedAt < 5_000, "a hung hook is killed by its timeout, not left running");
    delivery.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a webhook receives the same payload as a POST body, retries until it accepts, and is logged without its path", async () => {
  const requests = [];
  let refuseNext = 1;
  const receiver = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
    });
    req.on("end", () => {
      requests.push({
        method: req.method,
        url: req.url,
        contentType: req.headers["content-type"],
        body: JSON.parse(raw),
      });
      if (refuseNext > 0) {
        refuseNext -= 1;
        res.writeHead(503).end("receiver down");
        return;
      }
      res.writeHead(204).end();
    });
  });
  await new Promise((resolve) => receiver.listen(0, "127.0.0.1", () => resolve()));
  const receiverPort = /** @type {import("node:net").AddressInfo} */ (receiver.address()).port;
  const logs = [];
  const deliveries = [];
  try {
    const url = `http://127.0.0.1:${receiverPort}/inbox/firstmate-review`;
    const delivery = createFeedbackHookDelivery(
      { webhook: url, command: null, extraEnv: {} },
      {
        retryDelayMs: 5,
        userAgent: "lavish-axi/test",
        logFailure: (line) => logs.push(line),
        logSuccess: (line) => logs.push(line),
      },
    );
    deliveries.push(delivery);
    const payload = annotationPayload();
    await delivery.accept(payload);
    await waitFor(() => delivery.pending().length === 0, 8_000, "the webhook to accept the batch");
    assert.equal(requests.length, 2, "the refusal was retried, and the retry landed");
    assert.equal(requests[0].method, "POST");
    assert.equal(requests[0].url, "/inbox/firstmate-review");
    assert.equal(requests[0].contentType, "application/json");
    assert.deepEqual(
      requests[0].body.prompts.map((prompt) => prompt.prompt),
      ["make this column wider", "ship it"],
    );
    assert.equal(requests[0].body.batch_id, payload.batch_id);
    assert.deepEqual(requests[1].body, requests[0].body, "the retry re-sends the same batch, unchanged");
    assert.deepEqual(logs, [
      `feedback hook webhook failed for batch ${payload.batch_id} on attempt 1 (webhook: HTTP 503: receiver down); retrying in 5ms`,
      `feedback hook webhook delivered batch ${payload.batch_id} on attempt 2`,
    ]);

    // Both ends of the same channel: a healthy endpoint logs one success line.
    const healthy = createFeedbackHookDelivery(
      { webhook: url, command: null, extraEnv: {} },
      { logSuccess: (line) => logs.push(line) },
    );
    deliveries.push(healthy);
    const healthyPayload = annotationPayload();
    await healthy.accept(healthyPayload);
    await waitFor(() => requests.length === 3, 8_000, "the healthy endpoint's one request");
    assert.deepEqual(logs.at(-1), `feedback hook webhook delivered batch ${healthyPayload.batch_id}`);

    assert.equal(describeFeedbackWebhook(url), `http://127.0.0.1:${receiverPort}`);
    assert.equal(describeFeedbackWebhook("https://rig.example/inbox?token=secretpart"), "https://rig.example");
  } finally {
    for (const delivery of deliveries) delivery.close();
    await new Promise((resolve) => receiver.close(resolve));
  }
});

test("a webhook that never answers is cut off by its timeout on every attempt and stays pending", async () => {
  const socketHolder = new Set();
  const receiver = createServer((req, res) => {
    req.on("data", () => {});
    req.on("end", () => {
      // Never answers: the only way to prove the timeout is real is to keep the socket open.
      socketHolder.add(res.socket);
      res.socket.on("close", () => socketHolder.delete(res.socket));
    });
  });
  await new Promise((resolve) => receiver.listen(0, "127.0.0.1", () => resolve()));
  const receiverPort = /** @type {import("node:net").AddressInfo} */ (receiver.address()).port;
  try {
    const delivery = createFeedbackHookDelivery(
      { webhook: `http://127.0.0.1:${receiverPort}/inbox`, command: null, extraEnv: {} },
      { retryDelayMs: 5, timeoutMs: 80 },
    );
    const startedAt = Date.now();
    await delivery.accept(annotationPayload());
    await waitFor(() => delivery.pending()[0]?.attempts >= 2, 8_000, "two timed-out webhook attempts");
    assert.match(delivery.pending()[0].last_detail, /AbortError|timeout|aborted/i);
    assert.ok(Date.now() - startedAt < 10_000);
    delivery.close();
  } finally {
    for (const socket of socketHolder) socket.destroy();
    await new Promise((resolve) => receiver.close(resolve));
  }
});

test("both channels deliver the same batch, and a channel that is down holds the batch until both succeed", async () => {
  const { dir, script, record, log, attempts, mode } = await createHookDir();
  let refusals = 2;
  const receiver = createServer((req, res) => {
    req.on("data", () => {});
    req.on("end", () => {
      if (refusals > 0) {
        refusals -= 1;
        res.writeHead(500).end("nope");
        return;
      }
      res.writeHead(204).end();
    });
  });
  await new Promise((resolve) => receiver.listen(0, "127.0.0.1", () => resolve()));
  const receiverPort = /** @type {import("node:net").AddressInfo} */ (receiver.address()).port;
  const logs = [];
  try {
    await writeFile(mode, "ok");
    const delivery = createFeedbackHookDelivery(
      {
        webhook: `http://127.0.0.1:${receiverPort}/inbox`,
        command: [process.execPath, script],
        extraEnv: { HOOK_RECORD: record, HOOK_LOG: log, HOOK_ATTEMPTS: attempts, HOOK_MODE_FILE: mode },
      },
      { retryDelayMs: 5, logFailure: (line) => logs.push(line) },
    );
    const payload = annotationPayload();
    await delivery.accept(payload);
    // While the webhook is down the batch stays pending even though the command channel succeeds:
    // a batch is delivered when every channel has answered, and the receiver deduplicates by
    // batch_id when the healthy channel sees it again.
    await waitFor(async () => (await countLines(record)) >= 1, 8_000, "the command channel's first landing");
    assert.equal(delivery.pending().length, 1, "the batch is not done until the webhook answers too");
    await waitFor(() => delivery.pending().length === 0, 8_000, "both channels to answer");
    assert.ok(logs.some((line) => line.includes("feedback hook webhook failed for batch")));
    const entries = await readJsonl(record);
    // The command channel succeeded on every attempt round while the webhook was down, so the
    // batch reached it at-least-once: the receiver deduplicates by the batch id it carries.
    assert.ok(entries.length >= 2, "the healthy channel saw the batch while the other was down");
    assert.ok(entries.every((entry) => entry.payload.batch_id === payload.batch_id));
    delivery.close();
  } finally {
    await new Promise((resolve) => receiver.close(resolve));
    await rm(dir, { recursive: true, force: true });
  }
});

test("the failure hint text names both configuration channels an operator actually has", () => {
  assert.ok(FEEDBACK_HOOK_FLAG_HINTS.some((hint) => hint.includes("lavish-axi server --help")));
  assert.ok(FEEDBACK_HOOK_FLAG_HINTS.some((hint) => hint.includes("LAVISH_AXI_FEEDBACK_WEBHOOK")));
  assert.ok(FEEDBACK_HOOK_FLAG_HINTS.some((hint) => hint.includes("LAVISH_AXI_FEEDBACK_CMD")));
});
