import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bundleContentHash, createBundle, failedTestCaptures, finalizeArchiveIfNeeded } from "../../cli/src/bundle";

/**
 * Runs the Playwright suite in `e2e/attempts` (retries, several runs into one archive dir, two projects
 * sharing a snapshot id) against the build, then checks which snapshots each archive kept and which carry
 * the failed-test marker.
 */

const packageDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const fixture = path.join(packageDir, "e2e/attempts");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "uiverify-playwright-attempts-"));
const dir = (name: string) => path.join(root, name);

async function runFixture(archiveDir: string, args: string[], env: Record<string, string> = {}): Promise<void> {
  try {
    await promisify(execFile)(path.join(packageDir, "node_modules/.bin/playwright"), ["test", ...args], {
      cwd: fixture,
      env: {
        ...process.env,
        ...env,
        TMPDIR: root,
        UIVERIFY_ARCHIVE_DIR: archiveDir,
        PLAYWRIGHT_E2E_OUTPUT: path.join(root, "results", path.basename(archiveDir)),
      },
    });
  } catch (err) {
    // Tests fail on purpose, so the run exits non-zero; anything else is a broken run.
    if (typeof err !== "object" || err === null || !("stdout" in err)) throw err;
  }
}

/** Every snapshot in `archiveDir` by id, with its failed-test marker (undefined when it has none). */
function snapshotsIn(archiveDir: string): Map<string, unknown> {
  const snapshots = path.join(archiveDir, "snapshots");
  const out = new Map<string, unknown>();
  for (const file of fs.existsSync(snapshots) ? fs.readdirSync(snapshots) : []) {
    if (!file.endsWith(".json")) continue;
    const snapshot = JSON.parse(fs.readFileSync(path.join(snapshots, file), "utf8"));
    out.set(snapshot.id, snapshot.testFailure);
  }
  return out;
}

let retries: Map<string, unknown>;

beforeAll(async () => {
  await Promise.all([
    runFixture(dir("retries"), ["retries.spec.ts"]).then(() => {
      retries = snapshotsIn(dir("retries"));
    }),
    runFixture(dir("runs"), ["runs.spec.ts"], { UIVERIFY_E2E_RUN: "1" }).then(() =>
      runFixture(dir("runs"), ["runs.spec.ts", "--grep", "renames|always"], { UIVERIFY_E2E_RUN: "2" }),
    ),
    runFixture(dir("second-flaky"), [], { UIVERIFY_E2E_PROJECTS: "second-flaky" }),
    runFixture(dir("first-fails"), [], { UIVERIFY_E2E_PROJECTS: "first-fails" }),
    runFixture(dir("passing-1"), ["runs.spec.ts", "--grep", "always"]),
    runFixture(dir("passing-2"), ["runs.spec.ts", "--grep", "always"]),
  ]);
}, 180_000);

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe("a retry", () => {
  /** Catches a passing retry leaving the failed attempt's marker on the snapshot it rewrote. */
  it("that passes clears the marker of the snapshot it rewrites", () => {
    expect(retries.has("retries.spec.ts > passes on retry")).toBe(true);
    expect(retries.get("retries.spec.ts > passes on retry")).toBeUndefined();
  });

  /** Catches overwriting by id alone: the failed attempt's other snapshot would turn a flaky-but-green test red. */
  it("that passes removes what a failed attempt wrote under another id", () => {
    expect(retries.has("retries.spec.ts > passes on retry with other snapshots::before")).toBe(false);
    expect(retries.has("retries.spec.ts > passes on retry with other snapshots::after")).toBe(true);
    expect(retries.get("retries.spec.ts > passes on retry with other snapshots::after")).toBeUndefined();
  });

  it("that passes without a snapshot removes the failed attempt's", () => {
    expect(retries.has("retries.spec.ts > passes on retry with no snapshot")).toBe(false);
  });

  /** Catches a cleanup on any attempt end: a retry that timed out writes nothing, and the failure would vanish. */
  it("that times out keeps the failed attempt's flagged snapshot", () => {
    expect(retries.get("retries.spec.ts > times out on retry")).toEqual({ message: expect.stringContaining("first attempt failed") });
  });

  /** Catches the verdict being read when `uiVerify` tears down: a `page` torn down after it fails the retry,
   *  and a cleanup run on the "pass" seen there deleted the first attempt's flagged snapshot. */
  it("failed by a fixture torn down after uiVerify keeps every flagged snapshot", () => {
    expect(retries.get("retries.spec.ts > fails in a later fixture on retry::first")).toEqual({
      message: expect.stringContaining("toBe"),
    });
    expect(retries.get("retries.spec.ts > fails in a later fixture on retry::second")).toEqual({
      message: expect.stringContaining("a later fixture failed"),
    });
  });
});

describe("a second run into the same archive dir", () => {
  /** Catches a cleanup that only looks within one run: the archive dir is not cleared between runs. */
  it("removes the snapshot a test's failed run 1 wrote once it passes without it", () => {
    const runs = snapshotsIn(dir("runs"));
    expect(runs.has("runs.spec.ts > renames its snapshot in run 2::one")).toBe(false);
    expect(runs.get("runs.spec.ts > renames its snapshot in run 2::two")).toBeUndefined();
  });

  /** Catches a known-failed capture of a test the latest run didn't run being uploaded as an ordinary screenshot. */
  it("keeps the marker of a test it didn't run, and the CLI names it", () => {
    expect(snapshotsIn(dir("runs")).get("runs.spec.ts > fails in run 1 only")).toEqual({ message: expect.stringContaining("run 1 failed") });
    finalizeArchiveIfNeeded(dir("runs"));
    expect(failedTestCaptures(dir("runs"))).toEqual(["runs.spec.ts > fails in run 1 only"]);
  });
});

describe("two projects writing one snapshot id", () => {
  const id = "projects.spec.ts > shares an id across projects";
  const failedIn = (name: string) => {
    finalizeArchiveIfNeeded(dir(name));
    return failedTestCaptures(dir(name));
  };

  /** Catches a test deleting a file another project still lists, or the failed attempt's capture there losing
   *  its marker. Two projects sharing a snapshot id keep one file, and it holds that capture, so it stays
   *  flagged though both projects end green. */
  it("keeps the shared snapshot, flagged, once the failing project's retry passes without it", () => {
    expect(snapshotsIn(dir("second-flaky")).get(id)).toEqual({ message: expect.stringContaining("second failed") });
    expect(failedIn("second-flaky")).toEqual([id]);
  });

  /** Catches a passing project overwriting the failed project's flagged file, turning the failure into an
   *  ordinary screenshot. */
  it("still flags the snapshot when the project that fails ran first", () => {
    expect(failedIn("first-fails")).toEqual([id]);
  });
});

/** Catches the attempts records reaching the hashed bytes: they are machine-local and can differ between two
 *  runs of the same suite (here the second run's are made to), and the same-commit rebuild skip would stop
 *  matching. */
it("gives two runs of the same passing suite the same bundle hash, whatever their attempts records hold", async () => {
  fs.writeFileSync(path.join(dir("passing-2"), "attempts", "only-in-this-run.json"), String(Date.now()));
  const hashes = await Promise.all(
    ["passing-1", "passing-2"].map(async (name) => {
      expect(fs.existsSync(path.join(dir(name), "attempts"))).toBe(true);
      const tgz = path.join(root, `${name}.tgz`);
      await createBundle(dir(name), tgz);
      return bundleContentHash(tgz);
    }),
  );
  expect(hashes[0]).toBe(hashes[1]);
});
