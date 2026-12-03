import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/**
 * Each test's attempts record: `<outDir>/attempts/<sha1(testId)>.json`, listing per snapshot file the test
 * wrote the sha256 of the bytes it wrote. It is what lets a passing attempt remove what the same test's
 * earlier failed attempts left (a retry can write a different set of snapshots, and the Playwright archive
 * dir is not cleared between runs), while a failed attempt removes nothing. `attempts/` never leaves the
 * machine: the CLI leaves it out of the upload and of the bundle hash.
 *
 * `current` is the attempt in progress, or one whose runner never reported a final verdict (a crashed
 * worker, an interrupted run). Such an attempt is treated as failed wherever it is found: by the next
 * attempt's `beginAttempt`, and by the manifest builders, which list its files as failed tests.
 *
 * `claims/<snapshot file>/<record>` names every record that lists a file, so a test never deletes a file
 * another test (another Playwright project of the same spec writes the same snapshot id) still lists.
 *
 * An entry with a `failure` belongs to a failed attempt. The manifest builders flag its file from the record
 * as well as from the file's own marker, so a failure survives another test overwriting the file, and a flag
 * that could not be written into a file (one being rewritten, or unreadable).
 */
export const ATTEMPTS_DIR = "attempts";
export const UNSETTLED_TEST_MESSAGE = "The test did not finish.";

interface Entry {
  /** Bundle-relative path of the snapshot file. */
  file: string;
  sha256: string;
  /** The message of the failed attempt that listed the file. */
  failure?: string;
}

interface AttemptRecord {
  v: 1;
  testId: string;
  /** Files earlier attempts left: a passing attempt's, or a failed one's, kept on purpose. */
  kept: Entry[];
  current: Entry[] | null;
}

const recordKey = (testId: string) => createHash("sha1").update(testId).digest("hex");
const sha256 = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
const recordPathOf = (outDir: string, key: string) => path.join(outDir, ATTEMPTS_DIR, `${key}.json`);
const claimDir = (outDir: string, file: string) => path.join(outDir, ATTEMPTS_DIR, "claims", path.basename(file));
const uniqueSuffix = () => `${process.pid}.${Math.random().toString(36).slice(2)}`;

function readRecordFile(file: string): AttemptRecord | null {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function readRecord(outDir: string, testId: string): AttemptRecord {
  // No record yet, or one this version can't read: start over.
  return readRecordFile(recordPathOf(outDir, recordKey(testId))) ?? { v: 1, testId, kept: [], current: null };
}

function isEntry(value: unknown): value is Entry {
  if (typeof value !== "object" || value === null) return false;
  const failure: unknown = Reflect.get(value, "failure");
  return (
    typeof Reflect.get(value, "file") === "string" &&
    typeof Reflect.get(value, "sha256") === "string" &&
    (failure === undefined || typeof failure === "string")
  );
}

function isRecord(value: unknown): value is AttemptRecord {
  if (typeof value !== "object" || value === null || Reflect.get(value, "v") !== 1) return false;
  const kept: unknown = Reflect.get(value, "kept");
  const current: unknown = Reflect.get(value, "current");
  return (
    Array.isArray(kept) &&
    kept.every(isEntry) &&
    (current === null || (Array.isArray(current) && current.every(isEntry)))
  );
}

function writeAtomic(target: string, bytes: string | Buffer): void {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.${uniqueSuffix()}.tmp`;
  fs.writeFileSync(tmp, bytes);
  fs.renameSync(tmp, target);
}

function saveRecord(outDir: string, record: AttemptRecord): void {
  writeAtomic(recordPathOf(outDir, recordKey(record.testId)), JSON.stringify(record));
}

function upsert(entries: Entry[], entry: Entry): void {
  const at = entries.findIndex((e) => e.file === entry.file);
  if (at === -1) entries.push(entry);
  else entries[at] = entry;
}

function claim(outDir: string, testId: string, file: string): void {
  const dir = claimDir(outDir, file);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, recordKey(testId)), "");
}

function unclaim(outDir: string, testId: string, file: string): void {
  fs.rmSync(path.join(claimDir(outDir, file), recordKey(testId)), { force: true });
}

/** The record keys of every other test that lists `file`. */
function otherClaimants(outDir: string, testId: string, file: string): string[] {
  try {
    const own = recordKey(testId);
    return fs.readdirSync(claimDir(outDir, file)).filter((name) => name !== own);
  } catch {
    return [];
  }
}

/**
 * Start an attempt of `testId`. An earlier attempt still in progress never got its verdict, so it is treated
 * as failed: its files not flagged yet are flagged with `unsettledMessage`, and kept. `continuesPassed` says
 * that earlier attempt is known to have passed (a new repetition of a test that runs several times): it goes
 * on as part of this one rather than being flagged.
 */
export function beginAttempt(
  outDir: string,
  testId: string,
  { unsettledMessage = UNSETTLED_TEST_MESSAGE, continuesPassed = false }: { unsettledMessage?: string; continuesPassed?: boolean } = {},
): void {
  const record = readRecord(outDir, testId);
  if (record.current && continuesPassed) return;
  if (record.current) {
    flagEntries(outDir, record.current, unsettledMessage);
    for (const entry of record.current) upsert(record.kept, entry);
  }
  record.current = [];
  saveRecord(outDir, record);
}

/** Record that the current attempt of `testId` is about to write `bytes` to `file` (bundle-relative). Claimed
 *  and recorded before the bytes land, so no other test's cleanup can miss that this test owns them. */
export function recordWrite(outDir: string, testId: string, file: string, bytes: string): void {
  const record = readRecord(outDir, testId);
  record.current ??= [];
  claim(outDir, testId, file);
  upsert(record.current, { file, sha256: sha256(bytes) });
  saveRecord(outDir, record);
}

/** Add `testFailure` to every snapshot the current attempt of `testId` wrote that doesn't carry one yet. */
export function flagAttempt(outDir: string, testId: string, message: string): void {
  const record = readRecord(outDir, testId);
  if (!record.current?.length) return;
  flagEntries(outDir, record.current, message);
  saveRecord(outDir, record);
}

/**
 * The runner's final verdict on the current attempt of `testId`. A failed attempt deletes nothing and keeps
 * its files next to the earlier ones. A passing attempt deletes each file an earlier attempt left that it did
 * not write itself, but only bytes this test wrote (another project of the same spec may have replaced them)
 * and only a file no other test lists. Call it only once the verdict is final.
 */
export function settleAttempt(
  outDir: string,
  testId: string,
  outcome: { passed: true } | { passed: false; message: string },
): void {
  const record = readRecord(outDir, testId);
  const current = record.current;
  if (!current) return;
  if (!outcome.passed) {
    flagEntries(outDir, current, outcome.message);
    for (const entry of current) upsert(record.kept, entry);
  } else {
    const written = new Set(current.map((entry) => entry.file));
    for (const entry of record.kept) {
      if (written.has(entry.file)) continue;
      try {
        deleteIfOwn(outDir, testId, entry);
      } catch {
        // Left as it is: at worst a passing test's file keeps a marker, never a failure loses one.
      }
      unclaim(outDir, testId, entry.file);
    }
    record.kept = current;
  }
  record.current = null;
  saveRecord(outDir, record);
}

/** The bundle-relative snapshot files the records say come from failed tests, each with its message: every
 *  file of an attempt that never got a verdict, and every file a failed attempt lists. */
export function failedFiles(outDir: string): Map<string, string> {
  const files = new Map<string, string>();
  const dir = path.join(outDir, ATTEMPTS_DIR);
  let names: string[];
  try {
    names = fs.readdirSync(dir).filter((name) => name.endsWith(".json"));
  } catch {
    return files;
  }
  for (const name of names) {
    // A record being replaced right now, or not ours, adds nothing.
    const record = readRecordFile(path.join(dir, name));
    if (!record) continue;
    for (const entry of record.current ?? []) {
      if (!files.has(entry.file)) files.set(entry.file, entry.failure ?? UNSETTLED_TEST_MESSAGE);
    }
    for (const entry of record.kept) {
      if (entry.failure !== undefined && !files.has(entry.file)) files.set(entry.file, entry.failure);
    }
  }
  return files;
}

/** A listed file goes missing for a moment while another test's `deleteIfOwn` holds it aside (it puts back
 *  bytes it didn't write at once), so a flag waits for it, up to a second, rather than leave them unflagged. */
function readWhenPresent(file: string): Buffer | null {
  for (let tries = 0; tries < 50; tries++) {
    try {
      return fs.readFileSync(file);
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
  return null;
}

/** Flag each entry's file with `message` and mark the entry failed; a file or an entry already marked keeps
 *  its first message. Never throws: an entry whose file can't be flagged (missing, half-written, unreadable) is still
 *  marked failed, and the manifest builders flag its file from the record. */
function flagEntries(outDir: string, entries: Entry[], message: string): void {
  for (const entry of entries) {
    entry.failure ??= message;
    try {
      const target = path.join(outDir, entry.file);
      const bytes = readWhenPresent(target);
      if (!bytes) continue;
      const snapshot: unknown = JSON.parse(bytes.toString("utf8"));
      if (typeof snapshot !== "object" || snapshot === null) continue;
      const existing: unknown = Reflect.get(snapshot, "testFailure");
      if (typeof existing === "object" && existing !== null) {
        entry.sha256 = sha256(bytes);
        continue;
      }
      // The bytes on disk are flagged even when another project of the same spec wrote them: a failure must not
      // turn into an ordinary screenshot, and that project's own run decides nothing about this one.
      const flagged = JSON.stringify({ ...snapshot, testFailure: { message } });
      writeAtomic(target, flagged);
      entry.sha256 = sha256(flagged);
    } catch {
      // Flagged from the record instead.
    }
  }
}

/** Delete `entry`'s file if it still holds the bytes this test wrote and no other test lists it. The file is
 *  first moved aside (atomic), so what is checked is exactly what gets deleted: bytes another test writes
 *  meanwhile land at the original path and are never touched. Bytes that aren't ours go back, unless the
 *  other test has written the path again since. */
function deleteIfOwn(outDir: string, testId: string, entry: Entry): void {
  if (otherClaimants(outDir, testId, entry.file).length > 0) return;
  const target = path.join(outDir, entry.file);
  const aside = `${target}.${uniqueSuffix()}.del`;
  try {
    fs.renameSync(target, aside);
  } catch {
    return;
  }
  if (sha256(fs.readFileSync(aside)) === entry.sha256 && otherClaimants(outDir, testId, entry.file).length === 0) {
    fs.rmSync(aside, { force: true });
    return;
  }
  try {
    fs.linkSync(aside, target);
  } catch (error) {
    const exists = error instanceof Error && "code" in error && error.code === "EEXIST";
    if (!exists) fs.renameSync(aside, target);
  }
  fs.rmSync(aside, { force: true });
}
