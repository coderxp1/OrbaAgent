// Append-only local execution journal for the computer-use bridge
// (COMPUTER-USE-DESIGN.md §7).
//
// The local journal is the source of truth for local actions. This
// module intentionally exposes NO mutation API: entries are appended
// as JSON lines and never edited or deleted through it. (The user can
// clear history from Desktop Settings; that path removes the file at
// the OS level and records a tombstone — it does not rewrite entries.)
//
// Summaries follow the labels-not-arguments rule: callers journal
// granted-root-relative paths and derived descriptions, never screen
// or accessibility content. Every entry projected to the server audit
// carries location:"local" and the device id, so cloud and device
// execution stay distinguishable in one audit view (plan F3).
const fs = require("node:fs");
const path = require("node:path");

const JOURNAL_FILE = "bridge-journal.jsonl";
const OUTBOX_FILE = "bridge-journal-outbox.json";
const DEFAULT_MAX_BYTES = 5 * 1024 * 1024;

function createJournal(options) {
  const dir = options?.dir;
  if (typeof dir !== "string" || !dir) throw new Error("Journal requires a directory.");
  const now = typeof options.now === "function" ? options.now : () => Date.now();
  const maxBytes =
    typeof options.maxBytes === "number" && options.maxBytes > 0
      ? options.maxBytes
      : DEFAULT_MAX_BYTES;
  const file = path.join(dir, JOURNAL_FILE);
  const outboxFile = path.join(dir, OUTBOX_FILE);
  fs.mkdirSync(dir, { recursive: true });

  // The sequence counter is recovered from the file itself, so a
  // restart continues the sequence instead of restarting it.
  let nextSeq = 1;
  try {
    const lines = fs.readFileSync(file, "utf8").split("\n").filter(Boolean);
    if (lines.length) {
      const last = JSON.parse(lines[lines.length - 1]);
      if (typeof last.seq === "number") nextSeq = last.seq + 1;
    }
  } catch {
    /* absent or unreadable tail: start at 1; appends never rewrite history */
  }

  function rotateIfNeeded(incomingBytes) {
    let size = 0;
    try {
      size = fs.statSync(file).size;
    } catch {
      return;
    }
    if (size + incomingBytes <= maxBytes) return;
    // Single-generation rotation: the previous file is kept beside
    // the live one; entries are never edited in place either way.
    try {
      fs.renameSync(file, `${file}.1`);
    } catch {
      /* best effort */
    }
  }

  function append(entry) {
    if (!entry || typeof entry !== "object") throw new Error("Invalid journal entry.");
    const record = { seq: nextSeq, ts: now(), ...entry };
    const line = `${JSON.stringify(record)}\n`;
    rotateIfNeeded(Buffer.byteLength(line));
    fs.appendFileSync(file, line, { mode: 0o600 });
    nextSeq += 1;
    return { ...record };
  }

  function readAll() {
    let raw;
    try {
      raw = fs.readFileSync(file, "utf8");
    } catch {
      return [];
    }
    const out = [];
    for (const line of raw.split("\n")) {
      if (!line) continue;
      try {
        out.push(JSON.parse(line));
      } catch {
        /* a torn final line is skipped, never repaired */
      }
    }
    return out;
  }

  function recent(limit = 100) {
    const all = readAll();
    return all.slice(Math.max(0, all.length - limit));
  }

  // Lookup used by the bridge's idempotency ledger: a step whose
  // idempotency key already has a completed entry must not execute
  // again (platform duplicate-execution protection, applied locally).
  function findByIdempotencyKey(key) {
    if (typeof key !== "string" || !key) return null;
    const all = readAll();
    for (let i = all.length - 1; i >= 0; i--) {
      if (all[i].idempotencyKey === key && all[i].kind === "verb") return all[i];
    }
    return null;
  }

  // --- Audit sync outbox -------------------------------------------------
  // Entries sync as redacted summaries only. The cursor lives outside
  // the journal so marking progress never touches journal bytes.
  function lastSyncedSeq() {
    try {
      const parsed = JSON.parse(fs.readFileSync(outboxFile, "utf8"));
      return typeof parsed.lastSyncedSeq === "number" ? parsed.lastSyncedSeq : 0;
    } catch {
      return 0;
    }
  }

  function pendingSync(deviceId) {
    const cursor = lastSyncedSeq();
    return readAll()
      .filter((e) => e.seq > cursor)
      .map((e) => ({ ...e, location: "local", deviceId: deviceId ?? null }));
  }

  function markSynced(seq) {
    if (typeof seq !== "number" || seq <= lastSyncedSeq()) return;
    const temp = `${outboxFile}.tmp`;
    fs.writeFileSync(temp, JSON.stringify({ lastSyncedSeq: seq }), { mode: 0o600 });
    fs.renameSync(temp, outboxFile);
  }

  return { append, readAll, recent, findByIdempotencyKey, pendingSync, markSynced, lastSyncedSeq };
}

module.exports = { createJournal };
