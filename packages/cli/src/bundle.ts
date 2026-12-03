import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { create, list } from "tar";
import { z } from "zod";
import type { BundleGraph } from "./skip";

const ARCHIVE_FORMAT_VERSION = 1;

/** The capture output can't be uploaded: missing, empty, or unreadable. Thrown apart from a tar failure so
 *  a failure report can say the capture step failed. `reportMessage`, when set, is what a report sends in
 *  place of `message` (which may quote a user's file). */
export class CaptureOutputError extends Error {
  constructor(
    readonly errorClass: "missing_dir" | "nothing_captured" | "unreadable_capture",
    message: string,
    readonly reportMessage?: string,
  ) {
    super(message);
  }
}

const UNREADABLE_CAPTURE = "a capture file could not be read";

/** The algorithm-version tag on every `bundle_content_hash`. A change to the hashing rules below bumps
 *  this (to `v2`), so a hash computed by a newer CLI can never MATCH one an older CLI stored — drift
 *  falls through to a render (a safe miss), never a wrong skip. */
const BUNDLE_HASH_VERSION = "v1";

/** Files kept OUT of the bundle content hash: build METADATA that varies across rebuilds of the identical
 *  source without affecting the rendered screenshots. Two back-to-back Storybook builds of the same commit
 *  differ ONLY in these two — `project.json` carries a `generatedAt` timestamp, and `preview-stats.json` is
 *  the dependency graph (absolute paths / ordering) the browser never loads. Hashing them would give every
 *  CI re-run a new hash, so the same-commit rebuild skip would never fire; any change that actually affects
 *  the render also touches a hashed asset, so excluding these two can't mask a real difference. (Neither
 *  file exists in an archive/screenshot bundle, so the exclusion is a no-op there.) */
const HASH_EXCLUDED_FILES = new Set(["project.json", "preview-stats.json"]);

/**
 * A deterministic content hash of the built bundle `.tgz`, computed client-side and sent at register so
 * the server can skip the rebuild of an already-passed commit (a same-commit re-upload whose bundle is
 * byte-identical to a prior fully-accepted build renders nothing new). Streams every regular file entry
 * through its own sha256 (never buffered), builds a manifest of `path:sha256hex` lines (POSIX paths with a
 * leading `./` stripped) sorted by path, hashes that, and tags it `v1:`. Stable across tar mtime/ordering
 * noise and excludes the two metadata files that vary run-to-run (`HASH_EXCLUDED_FILES`), so a genuine CI
 * re-upload of the same source matches. The server never recomputes it (on a skip nothing is uploaded); the
 * `v1:` tag makes a future algorithm change a safe miss rather than a wrong skip.
 */
export async function bundleContentHash(tgzPath: string): Promise<string> {
  const entries: { path: string; hash: string }[] = [];
  await list({
    file: tgzPath,
    onentry: (entry) => {
      if (entry.type !== "File") {
        entry.resume();
        return;
      }
      const name = entry.path.replace(/^\.?\//, "");
      const h = createHash("sha256");
      entry.on("data", (c) => h.update(c));
      entry.on("end", () => {
        if (!HASH_EXCLUDED_FILES.has(name)) entries.push({ path: name, hash: h.digest("hex") });
      });
    },
  });
  // Sort by PATH in byte order (paths are unique), then join one `path:sha256hex` per line with a trailing
  // newline — the exact manifest a future server-side recompute would rebuild.
  entries.sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
  const manifest = entries.map((e) => `${e.path}:${e.hash}\n`).join("");
  return `${BUNDLE_HASH_VERSION}:${createHash("sha256").update(manifest).digest("hex")}`;
}

/** The capture SDK that produced an archive (npm name + version), stamped into each snapshot by the SDK
 *  and lifted into `index.json` here. Kept as a local type - the CLI vendors the archive format rather
 *  than depending on `@uiverify/archive-core`. */
const producerSchema = z.object({ name: z.string(), version: z.string() });
export type ArchiveProducer = z.infer<typeof producerSchema>;

// The bits of an archived snapshot the manifest needs; the file carries more (dom, resources, …).
const snapshotMeta = z.object({
  id: z.string(),
  title: z.string(),
  name: z.string(),
  producer: producerSchema.optional(),
  sourcePath: z.string().optional(),
  baselineImage: z.string().optional(),
  testFailure: z.unknown().optional(),
});

const MAX_TEST_FAILURE_MESSAGE = 4000;
// oxlint-disable-next-line no-control-regex -- stripping terminal escapes is the point of this pattern
const ANSI_ESCAPE = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)|[@-Z\\-_])/g;
// oxlint-disable-next-line no-control-regex -- removing control characters is the point of this pattern
const CONTROL_CHARS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;

/** A snapshot's failed-test marker as the manifest carries it, or undefined when its test passed. Any object
 *  is a failure (that's how UI Verify reads it); the message is stripped of terminal escapes and control
 *  characters and capped, as the SDKs write it. */
function testFailureOf(value: unknown): { message: string } | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const raw: unknown = Reflect.get(value, "message");
  const clean = typeof raw === "string" ? raw.replace(ANSI_ESCAPE, "").replace(CONTROL_CHARS, "").trim() : "";
  if (clean === "") return { message: "The test failed." };
  const capped = clean.slice(0, MAX_TEST_FAILURE_MESSAGE);
  // A cut between the two halves of a surrogate pair would leave half a character.
  return { message: /[\uD800-\uDBFF]$/.test(capped) ? capped.slice(0, -1) : capped };
}

/** Each test's attempts record the capture SDKs keep beside the snapshots (`attempts/`). Machine-local: it is
 *  left out of the upload and so of the bundle hash. */
const ATTEMPTS_DIR = "attempts";
const attemptEntry = z.object({ file: z.string(), failure: z.string().optional() });
const attemptRecord = z.object({ kept: z.array(attemptEntry), current: z.array(attemptEntry).nullable() });

/** The snapshot files the attempts records say come from failed tests, each with its message: those of every
 *  test attempt whose runner never gave a verdict (a crashed worker, an interrupted run), and those a failed
 *  attempt lists, whose own marker another test may have written over. */
function failedSnapshotFiles(staticDir: string): Map<string, string> {
  const files = new Map<string, string>();
  const dir = path.join(staticDir, ATTEMPTS_DIR);
  if (!fs.existsSync(dir)) return files;
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith(".json")) continue;
    try {
      const record = attemptRecord.safeParse(JSON.parse(fs.readFileSync(path.join(dir, name), "utf8")));
      if (!record.success) continue;
      for (const entry of record.data.current ?? []) {
        if (!files.has(entry.file)) files.set(entry.file, entry.failure ?? "The test did not finish.");
      }
      for (const entry of record.data.kept) {
        if (entry.failure !== undefined && !files.has(entry.file)) files.set(entry.file, entry.failure);
      }
    } catch {
      // Not a record this CLI reads: it marks nothing.
    }
  }
  return files;
}

function readSnapshotMeta(file: string): z.infer<typeof snapshotMeta> {
  try {
    return snapshotMeta.parse(JSON.parse(fs.readFileSync(file, "utf8")));
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e);
    throw new CaptureOutputError("unreadable_capture", `could not read ${file}: ${detail}`, UNREADABLE_CAPTURE);
  }
}

/**
 * A Playwright/Vitest archive dir carries per-test `snapshots/*.json` but no `index.json` — the parallel
 * test workers can't safely co-write one shared manifest during the run. Assemble it here, at bundle time,
 * so `uiverify upload` is the only step the user runs (no separate finalize). Rebuilt on every upload, so a
 * manifest left by an earlier run never hides the snapshots a re-run wrote. No-op for a Storybook static
 * dir, which ships its own `index.json`.
 */
export function finalizeArchiveIfNeeded(staticDir: string): void {
  const snapshotsDir = path.join(staticDir, "snapshots");
  const indexPath = path.join(staticDir, "index.json");
  if (isStorybookStaticDir(staticDir) || !fs.existsSync(snapshotsDir)) return;

  const entries: Record<
    string,
    {
      id: string;
      type: "story";
      title: string;
      name: string;
      snapshot: string;
      sourcePath?: string;
      baselineImage?: string;
      testFailure?: { message: string };
    }
  > = {};
  let producer: ArchiveProducer | undefined;
  const failedByRecord = failedSnapshotFiles(staticDir);
  for (const file of fs.readdirSync(snapshotsDir)) {
    if (!file.endsWith(".json")) continue;
    const snap = readSnapshotMeta(path.join(snapshotsDir, file));
    const recorded = failedByRecord.get(path.posix.join("snapshots", file));
    const testFailure = testFailureOf(snap.testFailure) ?? (recorded === undefined ? undefined : testFailureOf({ message: recorded }));
    entries[snap.id] = {
      id: snap.id,
      type: "story",
      title: snap.title,
      name: snap.name,
      snapshot: path.join("snapshots", file),
      ...(snap.sourcePath ? { sourcePath: snap.sourcePath } : {}),
      ...(snap.baselineImage ? { baselineImage: snap.baselineImage } : {}),
      ...(testFailure ? { testFailure } : {}),
    };
    // Every snapshot carries the same producer; take the first seen for the manifest.
    producer ??= snap.producer;
  }
  // Nothing captured: leave no manifest, so `createBundle` refuses the upload.
  if (Object.keys(entries).length === 0) {
    fs.rmSync(indexPath, { force: true });
    return;
  }
  fs.writeFileSync(
    indexPath,
    JSON.stringify({ v: ARCHIVE_FORMAT_VERSION, entries, ...(producer ? { producer } : {}) }, null, 2),
  );
}

/** The capture SDK that produced the bundle, read from the finalized `index.json` (`createBundle` writes
 *  it first). Null for a Storybook bundle (no SDK) or an archive from a pre-stamp SDK. The CLI forwards
 *  it at register as `x-uiverify-sdk-*` so UI Verify can nudge an outdated capture SDK. Best-effort: a
 *  missing/malformed index simply reports no SDK. */
export function readArchiveProducer(staticDir: string): ArchiveProducer | null {
  const indexPath = path.join(staticDir, "index.json");
  if (!fs.existsSync(indexPath)) return null;
  try {
    const parsed = z
      .object({ producer: producerSchema.optional() })
      .safeParse(JSON.parse(fs.readFileSync(indexPath, "utf8")));
    return parsed.success ? (parsed.data.producer ?? null) : null;
  } catch {
    return null;
  }
}

/** The ids of the finalized manifest's entries that come from failed tests, sorted. Empty for a Storybook
 *  bundle or a manifest that can't be read. */
export function failedTestCaptures(staticDir: string): string[] {
  try {
    const parsed = z
      .object({ entries: z.record(z.string(), z.object({ testFailure: z.unknown().optional() })) })
      .safeParse(JSON.parse(fs.readFileSync(path.join(staticDir, "index.json"), "utf8")));
    if (!parsed.success) return [];
    return Object.entries(parsed.data.entries)
      .filter(([, entry]) => testFailureOf(entry.testFailure))
      .map(([id]) => id)
      .sort();
  } catch {
    return [];
  }
}

/** The line an upload prints when its archive carries failed tests' captures, or null when it carries none.
 *  A failed test's capture outlives the test in an archive dir that isn't cleared between runs, so the line
 *  says how to drop one that's no longer wanted. */
export function failedTestsLine(ids: string[], archiveDir: string): string | null {
  if (ids.length === 0) return null;
  const count = ids.length === 1 ? "1 capture comes" : `${ids.length} captures come`;
  return `${count} from failed tests: ${ids.join(", ")}. If a test was removed or not re-run, delete ${archiveDir} and run your tests again.`;
}

/** Whether this `@uiverify/vitest` checks its graph against git (1.6.0+), so a missing graph was withheld
 *  on purpose rather than never written. */
function checksSources(producer: ArchiveProducer | null): boolean {
  const [major = 0, minor = 0] = (producer?.version ?? "").split(".").map(Number);
  return major > 1 || (major === 1 && minor >= 6);
}

/** `@uiverify/vitest` 1.6.0+ stamps this on its graph once every test in it was checked to import tracked
 *  source (not bundler chunks or build output). */
const sourceCheckedGraph = z.object({ uiverify: z.object({ sourceChecked: z.literal(true) }) });

/**
 * What a built bundle offers skip-unchanged, read after `createBundle` (an archive's `index.json`, which
 * names its producer, exists only then). Every case is provable locally, so the log can say why a run
 * renders everything instead of looking like a working skip.
 *
 * Storybook is identified by its own marker, `iframe.html` (the preview frame every static build emits),
 * rather than by ruling an archive out: `snapshots/` alone misreads a Storybook build that copies a
 * `snapshots/` asset dir. Any other bundle is an archive. A Vitest graph without the source-check stamp
 * is `unchecked-graph`; a graph from any other producer (e.g. one written by hand for Playwright) is
 * trusted as-is.
 *
 * The UI Verify server classifies the uploaded bundle the same way, to show this line's fix on the build
 * page; a change to these rules needs the same change there.
 */
export function bundleGraph(staticDir: string, producer: ArchiveProducer | null): BundleGraph {
  const statsPath = path.join(staticDir, "preview-stats.json");
  const hasGraph = fs.existsSync(statsPath);
  if (isStorybookStaticDir(staticDir)) return hasGraph ? "graph" : "storybook-no-graph";
  const vitest = producer?.name === "@uiverify/vitest";
  if (!hasGraph) return !vitest ? "archive-no-graph" : checksSources(producer) ? "vitest-graph-withheld" : "vitest-no-graph";
  if (!vitest) return "graph";
  try {
    return sourceCheckedGraph.safeParse(JSON.parse(fs.readFileSync(statsPath, "utf8"))).success
      ? "graph"
      : "unchecked-graph";
  } catch {
    return "unchecked-graph";
  }
}

/**
 * Whether a `--static-dir` is a built Storybook, by its own marker: `iframe.html`, the preview frame every
 * static Storybook build emits. Used to decide whether `check` needs `--target` (see the check command): a
 * Storybook build is monolithic — the whole suite is built regardless of what you name — so a preview must
 * name what to render, whereas an archive `--static-dir` is already scoped to the tests you replayed. This
 * is the same positive Storybook sniff `bundleGraph` relies on, kept as one predicate so both decisions
 * read the same marker; the upload log also uses it to name what it bundles. A dir that doesn't exist reads as "not Storybook" (an archive/screenshot)
 * — the real "missing bundle" error then surfaces at upload, not pre-empted with a misleading hint.
 */
export function isStorybookStaticDir(staticDir: string): boolean {
  return fs.existsSync(path.join(staticDir, "iframe.html"));
}

/** Whether a static dir's `index.json` lists at least one entry (v5 `entries` or legacy `stories`; a
 *  manifest with neither lists nothing). A manifest we can't parse counts as non-empty: the server owns
 *  validating it and says why. */
function hasManifestEntries(staticDir: string): boolean {
  const indexPath = path.join(staticDir, "index.json");
  if (!fs.existsSync(indexPath)) return false;
  let index: unknown;
  try {
    index = JSON.parse(fs.readFileSync(indexPath, "utf8"));
  } catch {
    return true;
  }
  const parsed = z
    .object({ entries: z.record(z.string(), z.unknown()).optional(), stories: z.record(z.string(), z.unknown()).optional() })
    .safeParse(index);
  if (!parsed.success) return true;
  const map = parsed.data.entries ?? parsed.data.stories;
  return map !== undefined && Object.keys(map).length > 0;
}

/** Why a `--static-dir` has nothing to upload, with what to check for each capture path. Refused before a
 *  build exists, since the server can't render a bundle with no entries. */
function nothingToUploadMessage(staticDir: string): string {
  if (!fs.existsSync(staticDir)) return `--static-dir ${staticDir} does not exist`;
  return `nothing to upload in ${staticDir}: no captures (index.json is missing or lists nothing). For Storybook, point --static-dir at your \`storybook build\` output. For Vitest or Playwright, check that your tests ran with the UI Verify capture SDK (@uiverify/vitest in browser mode, or @uiverify/playwright) and wrote their captures to this directory. A Playwright test that never loads anything into the built-in \`page\` (one that drives its own browser.newContext()) is not captured.`;
}

/** Create the bundle .tgz from a built static dir (files at the archive root). A Playwright archive dir
 *  is finalized first — its `index.json` manifest assembled — so it uploads with no separate step. Throws
 *  when the dir holds nothing to render (no `index.json` once finalized, or one listing no entries). */
export async function createBundle(staticDir: string, outPath: string): Promise<void> {
  finalizeArchiveIfNeeded(staticDir);
  if (!hasManifestEntries(staticDir)) {
    throw new CaptureOutputError(fs.existsSync(staticDir) ? "nothing_captured" : "missing_dir", nothingToUploadMessage(staticDir));
  }
  const archive = !isStorybookStaticDir(staticDir);
  await create({ gzip: true, file: outPath, cwd: staticDir, filter: (entry) => !(archive && isAttemptsPath(entry)) }, ["."]);
}

/** Whether a tar entry path (`./attempts/...`) lies in the SDKs' machine-local attempts records. */
function isAttemptsPath(entry: string): boolean {
  const [first, second] = entry.split(/[\\/]/);
  return (first === "." ? second : first) === ATTEMPTS_DIR;
}

const SCREENSHOT_FORMAT_VERSION = 1;
const IMAGE_EXT = /\.(png|jpe?g)$/i;

/** Recursively collect image files under `root`, returned as paths relative to `root`. */
function collectImages(root: string, dir: string = root, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) collectImages(root, abs, out);
    else if (IMAGE_EXT.test(entry.name)) out.push(path.relative(root, abs));
  }
  return out;
}

/**
 * Screenshot upload (Model 3): the user points `--screenshots` at a directory of finished PNGs their own
 * harness produced (native / mobile / React Native). Assemble the manifest UI Verify's `screenshot-upload`
 * capturer reads — each image keyed by its POSIX bundle-relative path with the extension dropped, so a
 * screen maps to the same baseline every build and a partial upload is a subset of the same id space. The
 * server derives everything else; this is pure client-side assembly, no rendering. Throws on an empty dir
 * (nothing to upload) or a colliding id (two files that reduce to the same key).
 */
export function finalizeScreenshots(dir: string): void {
  if (!fs.existsSync(dir)) throw new CaptureOutputError("missing_dir", `--screenshots ${dir} does not exist`);
  const images = collectImages(dir);
  if (images.length === 0) throw new CaptureOutputError("nothing_captured", `no screenshots (*.png, *.jpg, *.jpeg) found in ${dir}`);
  const entries: Record<string, { id: string; type: "story"; title: string; name: string; image: string }> = {};
  for (const rel of images) {
    const image = rel.split(path.sep).join("/");
    const id = image.replace(IMAGE_EXT, "");
    if (entries[id]) {
      throw new CaptureOutputError(
        "unreadable_capture",
        `two screenshots map to the same id "${id}" (differ only by extension): ${dir}`,
        "two screenshots map to the same id (differ only by extension)",
      );
    }
    const posixDir = path.posix.dirname(image);
    entries[id] = {
      id,
      type: "story",
      title: posixDir === "." ? "" : posixDir,
      name: path.posix.basename(image).replace(IMAGE_EXT, ""),
      image,
    };
  }
  fs.writeFileSync(path.join(dir, "index.json"), JSON.stringify({ v: SCREENSHOT_FORMAT_VERSION, entries }, null, 2));
}

/** Create the bundle .tgz for a screenshot upload: assemble the manifest, then tar the dir (PNGs +
 *  index.json) exactly like `createBundle`. Swapped in for `createBundle` when `--screenshots` is used. */
export async function createScreenshotBundle(dir: string, outPath: string): Promise<void> {
  finalizeScreenshots(dir);
  await create({ gzip: true, file: outPath, cwd: dir }, ["."]);
}
