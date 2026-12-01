import { spawn } from "node:child_process";

import { mintFeedbackBatchId } from "./feedback-outbox.js";

// The push lane for feedback delivery. The hook fires when the server ACCEPTS a browser send, so a
// note no longer depends on a `lavish-axi poll` listener being alive at the instant Send is pressed.
// It is strictly additional: the accepted batch stays queued for the poll exactly as before, and
// nothing here waits for, replaces, or fails that queue.
//
// Delivery is DURABLE (docs/invariants.md#feedback-hook-push-lane): every accepted batch carries a
// stable `batch_id`, is recorded in the on-disk feedback outbox before the accept response is
// written, and is retried with capped backoff until every configured channel accepts it - across
// receiver outages, server restarts and replacement, session end, and polls that drain the queue.
// Retries re-send the same payload, so receivers must treat `batch_id` as the identity and
// deduplicate on it: delivery is at-least-once, never at-most-once.
export const FEEDBACK_HOOK_RETRY_DELAY_MS = 1_000;
// The backoff cap: the RETRY RATE is bounded, never the attempt count. A receiver that is down for
// an hour is waited out at one attempt per cap window, not given up on.
export const FEEDBACK_HOOK_RETRY_MAX_DELAY_MS = 60_000;
export const FEEDBACK_HOOK_TIMEOUT_MS = 15_000;

// The hook's own configuration is operator input (a flag on the server command or that server's
// environment). Nothing here is ever derived from a request.
const HOOK_ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
// How much of a hook command's stdout/stderr is kept for the server log line.
const HOOK_OUTPUT_LIMIT = 1_000;
export const FEEDBACK_HOOK_FLAG_HINTS = [
  "Run `lavish-axi server --help` for the feedback hook flags",
  "Set LAVISH_AXI_FEEDBACK_WEBHOOK or LAVISH_AXI_FEEDBACK_CMD in the environment that starts the server",
];

export class FeedbackHookConfigError extends Error {
  /**
   * @param {string} message
   * @param {string[]} [suggestions]
   */
  constructor(message, suggestions = FEEDBACK_HOOK_FLAG_HINTS) {
    super(message);
    this.name = "FeedbackHookConfigError";
    this.suggestions = suggestions;
  }
}

/**
 * @typedef {{ webhook: string | null, command: string[] | null, extraEnv: { [key: string]: string }, retryDelayMs?: number, retryMaxDelayMs?: number, timeoutMs?: number }} ResolvedFeedbackHook
 */

/**
 * Resolve the hook from `lavish-axi server` flags plus the starting environment, so a detached
 * server the CLI auto-starts picks up the same configuration its parent had.
 *
 * @param {{
 *   webhookFlag?: string | null,
 *   commandFlag?: string | null,
 *   hookEnvFlags?: string[],
 *   env?: { [key: string]: string | undefined },
 * }} [options]
 * @returns {ResolvedFeedbackHook | null}
 *   null when no hook is configured, so a server without one pays nothing.
 */
export function resolveFeedbackHookConfig({
  webhookFlag = null,
  commandFlag = null,
  hookEnvFlags = [],
  env = process.env,
} = {}) {
  const webhookValue = firstConfigured(webhookFlag, env.LAVISH_AXI_FEEDBACK_WEBHOOK);
  const commandValue = firstConfigured(commandFlag, env.LAVISH_AXI_FEEDBACK_CMD);
  // A flag someone typed is a flag they meant. Validate every one of them even when no channel ends
  // up configured, so a half-configured hook reports the mistake instead of quietly doing nothing.
  const webhook = webhookValue === null ? null : normalizeFeedbackWebhookUrl(webhookValue);
  const command = commandValue === null ? null : parseFeedbackHookCommand(commandValue);
  const extraEnv = parseFeedbackHookEnv(hookEnvFlags, env);
  if (webhook === null && command === null) return null;
  return { webhook, command, extraEnv };
}

/**
 * @param {string | null | undefined} flagValue
 * @param {string | null | undefined} envValue
 * @returns {string | null}
 */
function firstConfigured(flagValue, envValue) {
  const flag = typeof flagValue === "string" ? flagValue.trim() : "";
  if (flag) return flag;
  const env = typeof envValue === "string" ? envValue.trim() : "";
  if (env) return env;
  return null;
}

/**
 * @param {string} value
 * @returns {string}
 */
export function normalizeFeedbackWebhookUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new FeedbackHookConfigError(`--feedback-webhook is not a URL: ${value}`, FEEDBACK_HOOK_FLAG_HINTS);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new FeedbackHookConfigError(
      `--feedback-webhook must be an http:// or https:// URL, not ${url.protocol.replace(":", "")}`,
      FEEDBACK_HOOK_FLAG_HINTS,
    );
  }
  if (!url.hostname) {
    throw new FeedbackHookConfigError("--feedback-webhook has no host to post to", FEEDBACK_HOOK_FLAG_HINTS);
  }
  return url.toString();
}

/**
 * Split `--feedback-cmd` into the program and its arguments. Words group inside single or double
 * quotes. No shell runs this string, so `$VAR` is never expanded here: pass a value to the hook with
 * `--feedback-hook-env` instead of spelling it out in the command.
 *
 * @param {string} value
 * @returns {string[]}
 */
export function parseFeedbackHookCommand(value) {
  /** @type {string[]} */
  const words = [];
  let current = "";
  let hasWord = false;
  /** @type {string | null} */
  let quote = null;
  for (const char of value) {
    if (quote) {
      if (char === quote) quote = null;
      else current += char;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      hasWord = true;
      continue;
    }
    if (/\s/.test(char)) {
      if (hasWord) {
        words.push(current);
        current = "";
        hasWord = false;
      }
      continue;
    }
    current += char;
    hasWord = true;
  }
  if (quote !== null) {
    throw new FeedbackHookConfigError(`--feedback-cmd has an unterminated ${quote} quote`, FEEDBACK_HOOK_FLAG_HINTS);
  }
  if (hasWord) words.push(current);
  if (words.length === 0 || !words[0]) {
    throw new FeedbackHookConfigError("--feedback-cmd names no program to run", FEEDBACK_HOOK_FLAG_HINTS);
  }
  return words;
}

/**
 * Build the extra environment for a `--feedback-cmd` hook. `KEY=VAL` sets a value; a bare `KEY`
 * carries this server's own value for that name, which is the form that keeps a secret out of every
 * process listing - name it here, never spell its value out.
 *
 * @param {string[]} values
 * @param {{ [key: string]: string | undefined }} env
 * @returns {{ [key: string]: string }}
 */
export function parseFeedbackHookEnv(values, env = process.env) {
  /** @type {{ [key: string]: string }} */
  const entries = {};
  for (const value of values) {
    if (typeof value !== "string" || !value.trim()) {
      throw new FeedbackHookConfigError(
        "--feedback-hook-env was given no value. Quote it as --feedback-hook-env <KEY=VALUE>, or pass --feedback-hook-env <KEY> to carry this server's own value for that name",
        FEEDBACK_HOOK_FLAG_HINTS,
      );
    }
    const separator = value.indexOf("=");
    const name = (separator === -1 ? value : value.slice(0, separator)).trim();
    const raw = separator === -1 ? undefined : value.slice(separator + 1);
    if (!HOOK_ENV_KEY_PATTERN.test(name)) {
      throw new FeedbackHookConfigError(
        `--feedback-hook-env name ${name} is not a valid environment variable name`,
        FEEDBACK_HOOK_FLAG_HINTS,
      );
    }
    if (raw !== undefined) {
      const assigned = raw.trim();
      if (!assigned) {
        throw new FeedbackHookConfigError(
          `--feedback-hook-env ${name}= is empty. Quote the value, or pass --feedback-hook-env ${name} alone to carry this server's own ${name}`,
          FEEDBACK_HOOK_FLAG_HINTS,
        );
      }
      entries[name] = assigned;
      continue;
    }
    const inherited = env[name];
    if (typeof inherited !== "string") {
      throw new FeedbackHookConfigError(
        `--feedback-hook-env ${name} names an environment variable this server does not have set`,
        [
          `Set ${name} in the environment that starts the server, or pass --feedback-hook-env ${name}=<value>`,
          ...FEEDBACK_HOOK_FLAG_HINTS,
        ],
      );
    }
    entries[name] = inherited;
  }
  return entries;
}

/**
 * The hook payload is the same feedback object `lavish-axi poll` hands the agent for this batch -
 * `session`, `prompts`, `dom_snapshot` - plus the batch's stable identity and the server's accept
 * time. No second schema. `batch_id` is the id every retry re-carries; it is minted here when the
 * caller names none, and it never changes for the life of one accepted batch.
 *
 * @param {{ key?: string, session?: any, prompts?: any[], at?: string, batchId?: string }} [input]
 * @returns {{ batch_id: string, session: { file: string, key: string, status: string, session_ended?: boolean, ended_by?: string }, prompts: any[], dom_snapshot: string, at: string }}
 */
export function buildFeedbackHookPayload({ key, session, prompts, at, batchId } = {}) {
  const ended = session && session.status === "ended";
  const endedBy = typeof session?.ended_by === "string" ? session.ended_by : undefined;
  return {
    batch_id: normalizePayloadBatchId(batchId),
    session: {
      file: String(session?.file || ""),
      key: String(key || session?.key || ""),
      // Mirrors the poll response for a delivered batch: the batch itself is the feedback, and an
      // end that rode on it (Send & End) is reported the way poll reports it.
      status: "feedback",
      ...(ended ? { session_ended: true, ...(endedBy ? { ended_by: endedBy } : {}) } : {}),
    },
    prompts: Array.isArray(prompts) ? prompts : [],
    dom_snapshot: String(session?.dom_snapshot || ""),
    at: at || (typeof session?.updated_at === "string" ? session.updated_at : new Date().toISOString()),
  };
}

/**
 * @param {string | undefined | null} batchId
 * @returns {string}
 */
function normalizePayloadBatchId(batchId) {
  if (batchId === undefined || batchId === null) return mintFeedbackBatchId();
  if (typeof batchId !== "string" || !batchId.trim()) {
    throw new Error("a feedback hook payload needs a non-empty batch id");
  }
  return batchId;
}

/**
 * The engine requires the identity rather than minting one: `accept` receives a payload that
 * `buildFeedbackHookPayload` already built, so a missing id is a caller bug, not a batch to invent
 * an identity for after the fact.
 *
 * @param {string | undefined | null} batchId
 * @returns {string}
 */
function requireBatchId(batchId) {
  if (typeof batchId !== "string" || !batchId.trim()) {
    throw new Error("a feedback hook payload needs a batch id: build it with buildFeedbackHookPayload");
  }
  return batchId;
}

/**
 * @param {string} url
 * @returns {string} the scheme + host + port only: a webhook path or query can itself be a secret.
 */
export function describeFeedbackWebhook(url) {
  try {
    const parsed = new URL(url);
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return "the configured webhook";
  }
}

/**
 * The persistence boundary the durable engine is wired to (src/feedback-outbox.js provides the
 * on-disk implementation; tests may inject an in-memory fake or omit it entirely).
 *
 * @typedef {Object} FeedbackHookOutbox
 * @property {(entry: { seq: number, payload: any }) => Promise<void>} record
 * @property {(entry: { seq: number, payload: any }) => Promise<void>} remove
 * @property {() => Promise<{ entries: Array<{ seq: number, payload: any }>, skipped: Array<{ file: string, reason: string }> }>} load
 */

/**
 * One pending batch inside the engine's queue. The payload is the exact object `record` put on
 * disk, so every retry re-sends the same snapshot.
 *
 * @typedef {Object} PendingFeedbackBatch
 * @property {string} batch_id
 * @property {number} seq
 * @property {any} payload
 * @property {number} attempts
 * @property {string} last_detail
 * @property {number} next_attempt_at
 */

/**
 * A serialized, durable delivery queue. `accept` records the batch (when an outbox is injected)
 * BEFORE resolving, so the caller can tell the browser the send was accepted only once the batch
 * is on disk; delivery itself runs on the engine's own loop and is never awaited by the caller.
 *
 * Batches are delivered in send order (the oldest pending batch first): a hook that appends to a
 * review inbox never races an earlier note, exactly as the in-memory queue already guaranteed.
 * The head batch is retried with backoff that doubles from `retryDelayMs` up to
 * `retryMaxDelayMs` and stays there - the rate is bounded, the attempt count is not - until every
 * configured channel accepts the batch. `accept` never rejects on delivery or disk trouble (a
 * failed record degrades to in-memory retries with one honest log line); it rejects only on an
 * invalid payload, which is a programming error.
 *
 * `busy()` is true while a batch is pending or an accept is between its call and its insert, and
 * `onDrained` fires only when neither holds: a queue that empties while a send's record write is
 * still in flight has not drained, because that send's response is still owed to its sender.
 *
 * @param {{ webhook: string | null, command: string[] | null, extraEnv?: { [key: string]: string } }} hook
 * @param {{
 *   userAgent?: string,
 *   retryDelayMs?: number,
 *   retryMaxDelayMs?: number,
 *   timeoutMs?: number,
 *   logFailure?: ((line: string) => void) | null,
 *   logSuccess?: ((line: string) => void) | null,
 *   logNotice?: ((line: string) => void) | null,
 *   onDrained?: (() => void) | null,
 *   outbox?: FeedbackHookOutbox | null,
 * }} [options]
 * @returns {{
 *   accept: (payload: any) => Promise<{ batch_id: string, seq: number, recorded: boolean }>,
 *   pending: () => Array<{ batch_id: string, seq: number, attempts: number, last_detail: string, next_attempt_at: number }>,
 *   busy: () => boolean,
 *   ready: Promise<{ resumed: number, skipped: number }>,
 *   close: () => void,
 * } | null}
 */
export function createFeedbackHookDelivery(
  hook,
  {
    userAgent = "lavish-axi",
    retryDelayMs,
    retryMaxDelayMs,
    timeoutMs,
    logFailure = null,
    logSuccess = null,
    logNotice = null,
    onDrained = null,
    outbox = null,
  } = {},
) {
  if (!hook || (!hook.webhook && !hook.command)) return null;
  /** @type {{ kind: string, target: string, command?: string[] }[]} */
  const channels = [];
  if (hook.webhook) channels.push({ kind: "webhook", target: hook.webhook });
  if (hook.command) channels.push({ kind: "command", target: hook.command[0], command: hook.command });
  const delayMs =
    Number.isFinite(retryDelayMs) && retryDelayMs !== null ? Math.max(0, retryDelayMs) : FEEDBACK_HOOK_RETRY_DELAY_MS;
  const maxDelayMs =
    Number.isFinite(retryMaxDelayMs) && retryMaxDelayMs !== null
      ? Math.max(1, retryMaxDelayMs)
      : FEEDBACK_HOOK_RETRY_MAX_DELAY_MS;
  const hookTimeoutMs =
    Number.isFinite(timeoutMs) && timeoutMs !== null ? Math.max(1, timeoutMs) : FEEDBACK_HOOK_TIMEOUT_MS;
  const extraEnv = hook.extraEnv || {};

  /** @type {PendingFeedbackBatch[]} */
  const queue = [];
  let lastSeq = 0;
  let pumping = false;
  let closed = false;
  let hadPending = false;
  const retryAbort = new AbortController();
  // Overlapping accepts serialize their record+insert through this tail, so an earlier send is
  // always inserted (and therefore delivered) before a later one, whatever order the disk writes
  // settle in.
  let acceptTail = Promise.resolve();
  // Accepts between their seq mint and their queue insert are owed work the pending queue cannot
  // see yet; `busy()` counts them so a caller never mistakes a mid-record send for an idle engine.
  let admitting = 0;

  /**
   * Insert a batch keeping send order, whatever order accepts and the backlog load produced.
   *
   * @param {PendingFeedbackBatch} entry
   */
  function insertPending(entry) {
    let index = queue.length;
    while (index > 0 && queue[index - 1].seq > entry.seq) index -= 1;
    queue.splice(index, 0, entry);
  }

  function notePendingState() {
    if (queue.length === 0 && hadPending && admitting === 0) {
      hadPending = false;
      onDrained?.();
    }
  }

  // The startup backlog: batches a previous server left on disk resume here, under their own ids,
  // before this server has answered a single request (serve awaits `ready` before it listens).
  const ready = (async () => {
    if (!outbox) return { resumed: 0, skipped: 0 };
    try {
      const { entries, skipped } = await outbox.load();
      lastSeq = entries.reduce((max, entry) => Math.max(max, Number(entry.seq) || 0), lastSeq);
      for (const entry of entries) {
        insertPending({
          batch_id: String(entry.payload?.batch_id || ""),
          seq: Number(entry.seq),
          payload: entry.payload,
          attempts: 0,
          last_detail: "",
          next_attempt_at: 0,
        });
      }
      if (entries.length > 0) {
        hadPending = true;
        logNotice?.(
          `feedback hook resumed ${entries.length} undelivered batch(es)${skipped.length > 0 ? `, skipped ${skipped.length} unreadable outbox file(s)` : ""}`,
        );
        kick();
      } else if (skipped.length > 0) {
        logNotice?.(`feedback outbox has ${skipped.length} unreadable file(s); run \`lavish-axi outbox\` to see them`);
      }
      return { resumed: entries.length, skipped: skipped.length };
    } catch (error) {
      logFailure?.(
        `feedback outbox could not be read (${describeError(error)}); undelivered batches stay on disk and will resume with the next server that reads them`,
      );
      return { resumed: 0, skipped: 0 };
    }
  })();

  async function accept(payload) {
    const batchId = requireBatchId(payload?.batch_id);
    const seq = ++lastSeq;
    /** @type {PendingFeedbackBatch} */
    const entry = { batch_id: batchId, seq, payload, attempts: 0, last_detail: "", next_attempt_at: 0 };
    let recorded = false;
    admitting += 1;
    const admit = async () => {
      try {
        if (outbox) {
          try {
            // The durability gate: this write completes (or fails, loudly) before `accept` resolves,
            // so the browser is never told a send was accepted while its hook batch exists only in
            // memory.
            await outbox.record({ seq, payload });
            recorded = true;
          } catch (error) {
            logFailure?.(
              `feedback outbox record failed for batch ${batchId} (${describeError(error)}): the batch is still queued for \`lavish-axi poll\`, and it will be retried only while this server lives`,
            );
          }
        }
        if (!closed) {
          insertPending(entry);
          hadPending = true;
          kick();
        }
      } finally {
        admitting -= 1;
        if (admitting === 0) notePendingState();
      }
    };
    // A later accept's record cannot begin before the earlier accept has inserted, so the queue -
    // and the pump behind it - stays in send order. Each accept still resolves only after its own
    // record completed (or failed, loudly).
    const turn = acceptTail.then(admit, admit);
    acceptTail = turn;
    await turn;
    return { batch_id: batchId, seq, recorded };
  }

  function pending() {
    return queue.map((entry) => ({
      batch_id: entry.batch_id,
      seq: entry.seq,
      attempts: entry.attempts,
      last_detail: entry.last_detail,
      next_attempt_at: entry.next_attempt_at,
    }));
  }

  function busy() {
    return queue.length > 0 || admitting > 0;
  }

  function kick() {
    if (closed || pumping) return;
    pumping = true;
    runPump()
      .catch((error) => {
        logFailure?.(`feedback hook delivery loop failed unexpectedly (${describeError(error)})`);
      })
      .finally(() => {
        pumping = false;
        if (queue.length > 0 && !closed) kick();
      });
  }

  async function runPump() {
    while (!closed) {
      const head = queue[0];
      if (!head) {
        notePendingState();
        return;
      }
      // One attempt per configured channel; a batch is delivered when every channel accepted it.
      const results = [];
      for (const channel of channels) {
        results.push({
          kind: channel.kind,
          ...(await attemptDelivery(channel, head.payload, extraEnv, hookTimeoutMs, userAgent)),
        });
      }
      if (closed) return;
      const failing = results.filter((result) => !result.ok);
      if (failing.length === 0) {
        queue.shift();
        notePendingState();
        await removeFromOutbox(head);
        logSuccess?.(
          `feedback hook ${results.map((result) => result.kind).join("+")} delivered batch ${head.batch_id}${head.attempts > 0 ? ` on attempt ${head.attempts + 1}` : ""}`,
        );
        continue;
      }
      head.attempts += 1;
      head.last_detail = failing.map((result) => `${result.kind}: ${result.detail}`).join("; ");
      const waitMs = backoffMs(head.attempts);
      head.next_attempt_at = Date.now() + waitMs;
      logFailure?.(
        `feedback hook ${failing.map((result) => result.kind).join("+")} failed for batch ${head.batch_id} on attempt ${head.attempts} (${head.last_detail}); retrying in ${waitMs}ms`,
      );
      await sleep(waitMs, retryAbort.signal);
    }
  }

  /**
   * @param {number} attempts failures so far for this batch (1 = the first retry delay)
   * @returns {number}
   */
  function backoffMs(attempts) {
    const raw = delayMs * 2 ** (attempts - 1);
    return Math.min(Math.max(1, Math.round(raw)), maxDelayMs);
  }

  /**
   * @param {PendingFeedbackBatch} entry
   */
  async function removeFromOutbox(entry) {
    if (!outbox) return;
    try {
      await outbox.remove({ seq: entry.seq, payload: entry.payload });
    } catch (error) {
      logFailure?.(
        `feedback outbox remove failed for batch ${entry.batch_id} (${describeError(error)}): the delivered batch stays on disk and may be delivered again after a restart; receivers must deduplicate by batch_id`,
      );
    }
  }

  function close() {
    if (closed) return;
    // Stop the retry loop. Pending batches are NOT cancelled: they stay in the outbox on disk and
    // the next server resumes them; an attempt already in flight is allowed to finish, and its
    // batch is re-delivered later if its result could not be recorded before the exit.
    closed = true;
    retryAbort.abort();
  }

  return { accept, pending, busy, ready, close };
}

/**
 * @param {{ kind: string, target: string, command?: string[] }} channel
 * @param {any} payload
 * @param {{ [key: string]: string }} extraEnv
 * @param {number} timeoutMs
 * @param {string} userAgent
 * @returns {Promise<{ ok: boolean, detail: string }>}
 */
async function attemptDelivery(channel, payload, extraEnv, timeoutMs, userAgent) {
  try {
    if (channel.kind === "webhook") return await deliverToWebhook(channel.target, payload, timeoutMs, userAgent);
    return await deliverToCommand(channel.command, payload, extraEnv, timeoutMs);
  } catch (error) {
    return { ok: false, detail: error instanceof Error ? error.message : String(error) };
  }
}

async function deliverToWebhook(url, payload, timeoutMs, userAgent) {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", "user-agent": userAgent },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const body = await response.text().catch(() => "");
  if (!response.ok) {
    return { ok: false, detail: `HTTP ${response.status}${clip(body)}` };
  }
  return { ok: true, detail: "" };
}

function deliverToCommand(command, payload, extraEnv, timeoutMs) {
  return new Promise((resolve) => {
    /** @type {import("node:child_process").ChildProcess} */
    let child;
    try {
      child = spawn(command[0], command.slice(1), {
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env, ...extraEnv },
      });
    } catch (error) {
      resolve({ ok: false, detail: error instanceof Error ? error.message : String(error) });
      return;
    }
    let settled = false;
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // Already gone.
      }
      finish({ ok: false, detail: `no exit within ${timeoutMs}ms${clip(stderr) || clip(stdout)}` });
    }, timeoutMs);
    timer.unref?.();
    function finish(result) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    }
    child.on("error", (error) => {
      finish({ ok: false, detail: error.message });
    });
    // An early-exiting hook gets an EPIPE instead of a hung pipe; the exit code is the diagnosis.
    /** @type {import("node:stream").Writable} */
    const stdin = child.stdin;
    stdin.on("error", () => {});
    /** @type {import("node:stream").Readable} */
    const stdoutStream = child.stdout;
    /** @type {import("node:stream").Readable} */
    const stderrStream = child.stderr;
    stdoutStream.setEncoding("utf8");
    stderrStream.setEncoding("utf8");
    stdoutStream.on("data", (chunk) => {
      stdout = keepBounded(stdout, chunk);
    });
    stderrStream.on("data", (chunk) => {
      stderr = keepBounded(stderr, chunk);
    });
    child.once("close", (code, signal) => {
      if (code === 0) {
        finish({ ok: true, detail: "" });
        return;
      }
      const reason = code === null ? `killed by ${signal || "a signal"}` : `exit ${code}`;
      finish({ ok: false, detail: `${reason}${clip(stderr) || clip(stdout)}` });
    });
    try {
      stdin.end(`${JSON.stringify(payload)}\n`);
    } catch (error) {
      finish({ ok: false, detail: error instanceof Error ? error.message : String(error) });
    }
  });
}

/**
 * A hook that spews cannot grow the server's memory or its log line: only the head of its output is
 * kept.
 *
 * @param {string} existing
 * @param {string | Buffer | any} chunk
 * @returns {string}
 */
function keepBounded(existing, chunk) {
  if (existing.length >= HOOK_OUTPUT_LIMIT) return existing;
  return existing + String(chunk);
}

/**
 * @param {string | null | undefined} value
 * @param {number} [limit]
 * @returns {string}
 */
function clip(value, limit = 200) {
  const text = typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
  if (!text) return "";
  return `: ${text.length > limit ? `${text.slice(0, limit)}…` : text}`;
}

/**
 * @param {unknown} error
 * @returns {string}
 */
function describeError(error) {
  return error instanceof Error ? error.message : String(error);
}

/**
 * An unref'd sleep so a pending backoff never holds a shutting-down process open, and an abort so
 * `close()` can stop the loop without waiting out the current cap window.
 *
 * @param {number} ms
 * @param {AbortSignal | undefined} [signal]
 * @returns {Promise<void>}
 */
function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(finish, ms);
    timer.unref?.();
    function finish() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", finish);
      resolve();
    }
    signal?.addEventListener("abort", finish);
  });
}
