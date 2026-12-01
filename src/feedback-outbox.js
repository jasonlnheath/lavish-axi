import crypto from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

// Durable storage for feedback hook batches that have been accepted but not yet delivered
// (docs/invariants.md#feedback-hook-push-lane). One JSON file per batch, under
// `<state-dir>/feedback-outbox/`, deliberately OUTSIDE state.json: `SessionStore` rewrites the
// whole state file on every operation, and a batch snapshot (prompts plus `dom_snapshot`) parked
// there would inflate every unrelated store write. A file appears before the accept response is
// written and disappears only after every hook channel has accepted the batch, so the directory
// listing IS the pending set - inspectable with `lavish-axi outbox` even while no server runs.

// The batch id is the receiver's deduplication identity: every retry of a batch carries the same
// id, so at-least-once delivery never becomes duplicate notes. UUID-shaped, and also the shape a
// filename is built from.
export const FEEDBACK_BATCH_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// Ids must also be safe to embed in a filename. Minted ids always are; validation exists so a
// programming error cannot plant a traversal in the outbox directory.
const FILENAME_SAFE_BATCH_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const OUTBOX_FILE_RE = /^([0-9]{1,12})-([A-Za-z0-9][A-Za-z0-9_-]{0,63})\.json$/;
const SEQ_WIDTH = 12;

let temporaryFileId = 0;

export function mintFeedbackBatchId() {
  return crypto.randomUUID();
}

export function feedbackOutboxDir(stateFile) {
  return path.join(path.dirname(String(stateFile || "")), "feedback-outbox");
}

/**
 * Validate and normalize a record entry before it names a file.
 *
 * @param {{ seq: number, payload: any }} entry
 * @returns {{ seq: number, payload: { batch_id: string } }}
 */
function normalizeEntry(entry) {
  const seq = Number(entry?.seq);
  if (!Number.isSafeInteger(seq) || seq < 1) {
    throw new Error(`a feedback outbox entry needs a positive integer seq, got ${String(entry?.seq)}`);
  }
  const batchId = entry?.payload?.batch_id;
  if (typeof batchId !== "string" || !FILENAME_SAFE_BATCH_ID_RE.test(batchId)) {
    throw new Error("a feedback outbox entry needs a filename-safe batch id on its payload");
  }
  return { seq, payload: entry.payload };
}

function outboxFile(dir, entry) {
  return path.join(dir, `${String(entry.seq).padStart(SEQ_WIDTH, "0")}-${entry.payload.batch_id}.json`);
}

// Same crash-shape as the whiteboard sidecars: write a temp file, rename into place. A crash
// between the two leaves one ignored `.tmp` file rather than half a record the next server would
// treat as deliverable.
async function writeFileAtomically(file, content) {
  const temporary = `${file}.${process.pid}.${++temporaryFileId}.tmp`;
  try {
    await writeFile(temporary, content);
    await rename(temporary, file);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
}

/**
 * The outbox half of the durable delivery engine: a tiny persistence boundary
 * (`src/feedback-hook.js` owns the retry loop itself) so the engine is testable against an
 * in-memory fake and the file format is testable without the engine.
 *
 * @param {string} dir
 */
export function createFeedbackOutbox(dir) {
  return {
    /**
     * Record one accepted batch, whole. Throws on an invalid entry or a failed write; the caller
     * decides how a failed record degrades.
     *
     * @param {{ seq: number, payload: any }} entry
     */
    async record(entry) {
      const normalized = normalizeEntry(entry);
      const file = outboxFile(dir, normalized);
      await mkdir(dir, { recursive: true });
      await writeFileAtomically(
        file,
        `${JSON.stringify({ version: 1, seq: normalized.seq, payload: normalized.payload })}\n`,
      );
    },

    /**
     * Remove one delivered batch. Idempotent: a missing file is a batch already removed.
     *
     * @param {{ seq: number, payload: any }} entry
     */
    async remove(entry) {
      const normalized = normalizeEntry(entry);
      await rm(outboxFile(dir, normalized), { force: true });
    },

    /**
     * Load every pending batch in send order. Unreadable or foreign files are skipped and
     * reported, never silently dropped: the operator cannot fix what nothing reports. A missing
     * directory is an empty outbox, not an error - a server with no hook never creates one.
     */
    async load() {
      /** @type {Array<{ seq: number, payload: any }>} */
      const entries = [];
      /** @type {Array<{ file: string, reason: string }>} */
      const skipped = [];
      let files;
      try {
        files = await readdir(dir);
      } catch (error) {
        if (error && error.code === "ENOENT") return { entries, skipped };
        throw error;
      }
      for (const file of files) {
        if (!file.endsWith(".json")) continue;
        const parsed = OUTBOX_FILE_RE.exec(file);
        if (!parsed) {
          skipped.push({ file: path.join(dir, file), reason: "not an outbox file name" });
          continue;
        }
        let raw;
        try {
          raw = await readFile(path.join(dir, file), "utf8");
        } catch (error) {
          skipped.push({
            file: path.join(dir, file),
            reason: `could not be read: ${error instanceof Error ? error.message : String(error)}`,
          });
          continue;
        }
        let record;
        try {
          record = JSON.parse(raw);
        } catch (error) {
          skipped.push({
            file: path.join(dir, file),
            reason: `not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
          });
          continue;
        }
        const seq = Number(record?.seq);
        const batchId = record?.payload?.batch_id;
        if (!Number.isSafeInteger(seq) || seq < 1) {
          skipped.push({ file: path.join(dir, file), reason: `seq ${String(record?.seq)} is not a positive integer` });
          continue;
        }
        if (typeof batchId !== "string" || !FILENAME_SAFE_BATCH_ID_RE.test(batchId)) {
          skipped.push({ file: path.join(dir, file), reason: "no batch_id on the payload" });
          continue;
        }
        entries.push({ seq, payload: record.payload });
      }
      entries.sort((a, b) => a.seq - b.seq);
      return { entries, skipped };
    },
  };
}
