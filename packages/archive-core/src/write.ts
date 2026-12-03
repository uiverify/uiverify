import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { ArchivedResource, ArchivedSnapshot, CapturedResource, CapturedSnapshot } from "./archive-types";
import { ATTEMPTS_DIR, recordWrite } from "./attempts";
import { snapshotFileName } from "./snapshot-file";

/** The archive's shared resource store: one file per distinct resource body, named by its SHA-256. */
const RESOURCES_DIR = "resources";

/** Everything a capture run writes into an archive dir. */
const ARCHIVE_ENTRIES = ["snapshots", RESOURCES_DIR, "design", "index.json", "preview-stats.json", ATTEMPTS_DIR];

/**
 * Remove a previous run's output from `outDir`, so snapshots of since-deleted tests and resources nothing
 * references any more don't ride along with the next upload. Only the entries a capture run writes are
 * removed, never `outDir` itself, which may be a folder the user shares with other files. Call it once,
 * before any snapshot of the run is written: it would delete a parallel writer's output.
 */
export function clearArchive(outDir: string): void {
  for (const entry of ARCHIVE_ENTRIES) fs.rmSync(path.join(outDir, entry), { recursive: true, force: true });
}

/** Store `resource`'s bytes under their content hash (once per archive) and return the stored reference. */
function storeResource(outDir: string, resource: CapturedResource): ArchivedResource {
  const bytes = Buffer.from(resource.body, "base64");
  const file = path.posix.join(RESOURCES_DIR, createHash("sha256").update(bytes).digest("hex"));
  writeOnce(path.join(outDir, file), bytes);
  return { contentType: resource.contentType, status: resource.status, file };
}

/** Write content-addressed `bytes` to `target` unless it exists. Parallel test workers can write the same
 *  bytes at once, so each writes a private temp file and renames it into place: a reader never sees a
 *  half-written file, and the loser of the race replaces identical bytes. */
function writeOnce(target: string, bytes: Buffer): void {
  if (fs.existsSync(target)) return;
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  fs.writeFileSync(tmp, bytes);
  fs.renameSync(tmp, target);
}

/**
 * Write one snapshot to `<outDir>/snapshots/<file>.json`, its resource bytes into the shared
 * `<outDir>/resources/` store. The manifest (`index.json`) is assembled in a SEPARATE pass
 * (`finalizeArchive`, or the CLI at upload time), never here: a test run writes snapshots from parallel
 * workers, and concurrent writers to one index would race. Returns the snapshot path written.
 *
 * `exclusive` fails instead of replacing a snapshot file already there: for a writer that cleared the
 * archive at the start of the run, an existing file means two tests produced the same id. `testIds` records
 * the file in the attempts record (`attempts.ts`) of each test that may have written it.
 */
export function writeSnapshot(
  outDir: string,
  snapshot: CapturedSnapshot,
  options: { exclusive?: boolean; testIds?: readonly string[] } = {},
): string {
  const resources: Record<string, ArchivedResource> = {};
  for (const [url, resource] of Object.entries(snapshot.resources)) resources[url] = storeResource(outDir, resource);
  const archived: ArchivedSnapshot = { ...snapshot, resources };
  const dir = path.join(outDir, "snapshots");
  fs.mkdirSync(dir, { recursive: true });
  const name = snapshotFileName(snapshot.id);
  const file = path.join(dir, name);
  const bytes = JSON.stringify(externalizeBaselineImage(outDir, archived));
  if (options.exclusive && fs.existsSync(file)) throw duplicateId(snapshot.id);
  for (const testId of options.testIds ?? []) recordWrite(outDir, testId, path.posix.join("snapshots", name), bytes);
  try {
    fs.writeFileSync(file, bytes, { flag: options.exclusive ? "wx" : "w" });
  } catch (error) {
    if (options.exclusive && error instanceof Error && "code" in error && error.code === "EEXIST") throw duplicateId(snapshot.id);
    throw error;
  }
  return file;
}

function duplicateId(id: string): Error {
  return new Error(`Two tests produced the snapshot id "${id}"; give one of them another name.`);
}

/**
 * Move a data-URI design baseline into `<outDir>/design/<sha256>.png` and point the snapshot at that path.
 * Keeps the manifest small (UI Verify parses it on every upload), and the content-hash name lets UI Verify
 * see an unchanged design without downloading the bundle. Identical designs share one file.
 */
function externalizeBaselineImage(outDir: string, snapshot: ArchivedSnapshot): ArchivedSnapshot {
  const src = snapshot.baselineImage;
  const base64 = src ? /^data:image\/png;base64,(.*)$/s.exec(src)?.[1] : undefined;
  if (base64 === undefined) return snapshot;
  const bytes = Buffer.from(base64, "base64");
  const rel = `design/${createHash("sha256").update(bytes).digest("hex")}.png`;
  writeOnce(path.join(outDir, rel), bytes);
  return { ...snapshot, baselineImage: rel };
}
