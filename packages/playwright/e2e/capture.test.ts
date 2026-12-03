import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * Runs the Playwright suite in `e2e/fixture` against the build (`e2e/build.ts`), then checks which
 * tests' snapshots reached the archive and how each test ended.
 */

const packageDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const fixture = path.join(packageDir, "e2e/fixture");
const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "uiverify-playwright-e2e-"));
/** The runs' own temp dir, so a warning marker an earlier local run left under a reused pid can't silence one. */
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "uiverify-playwright-e2e-tmp-"));
const missingArchiveDir = path.join(outDir, "not-created-yet");
const firefoxDir = path.join(outDir, "firefox");

/** The part of Playwright's JSON report read here. */
interface ReportSuite {
  specs?: {
    title: string;
    tests: {
      status: string;
      results: { duration: number; errors: { message?: string }[]; stderr: { text?: string }[] }[];
    }[];
  }[];
  suites?: ReportSuite[];
}

let snapshotTexts: Map<string, string>;
let resourceUrls: Map<string, string[]>;
let sourcePaths: Map<string, string>;
let testFailures: Map<string, unknown>;
let outcomes: Map<string, string>;
let errors: Map<string, string>;
let stderrs: Map<string, string>;
let firefoxSnapshotIds: Set<string>;
let durations: Map<string, number>;

/** Runs the fixture suite and returns Playwright's JSON report. Tests in it fail on purpose, so the run exits non-zero. */
async function runFixture(archiveDir: string, args: string[] = [], env: Record<string, string> = {}): Promise<string> {
  try {
    return (
      await promisify(execFile)(path.join(packageDir, "node_modules/.bin/playwright"), ["test", ...args], {
        cwd: fixture,
        env: {
          ...process.env,
          ...env,
          TMPDIR: tmpDir,
          UIVERIFY_ARCHIVE_DIR: archiveDir,
          // Its own per run: Playwright empties its output dir as a run starts, and the runs go in parallel.
          PLAYWRIGHT_E2E_OUTPUT: path.join(tmpDir, `results-${path.basename(archiveDir)}`),
        },
      })
    ).stdout;
  } catch (err) {
    if (typeof err !== "object" || err === null || !("stdout" in err)) throw err;
    return String(err.stdout);
  }
}

function snapshotIdsIn(dir: string): string[] {
  const snapshots = path.join(dir, "snapshots");
  return fs.existsSync(snapshots)
    ? fs.readdirSync(snapshots).map((file) => JSON.parse(fs.readFileSync(path.join(snapshots, file), "utf8")).id)
    : [];
}

beforeAll(async () => {
  const [report] = await Promise.all([
    runFixture(outDir),
    runFixture(missingArchiveDir, ["--grep", "drives its own page$"]),
    runFixture(firefoxDir, ["--grep", "drives its own page$|sets empty content"], { PLAYWRIGHT_E2E_BROWSER: "firefox" }),
  ]);
  firefoxSnapshotIds = new Set(snapshotIdsIn(firefoxDir));
  outcomes = new Map();
  errors = new Map();
  stderrs = new Map();
  durations = new Map();
  const visit = (suite: ReportSuite) => {
    for (const spec of suite.specs ?? []) {
      const [test] = spec.tests;
      outcomes.set(spec.title, test?.status ?? "");
      const messages = test?.results.flatMap((result) => result.errors.map((error) => error.message ?? ""));
      errors.set(spec.title, messages?.join("\n") ?? "");
      durations.set(spec.title, test?.results.reduce((sum, result) => sum + result.duration, 0) ?? 0);
      stderrs.set(spec.title, test?.results.flatMap((result) => result.stderr.map((line) => line.text ?? "")).join("") ?? "");
    }
    for (const child of suite.suites ?? []) visit(child);
  };
  for (const suite of JSON.parse(report).suites) visit(suite);
  snapshotTexts = new Map();
  resourceUrls = new Map();
  sourcePaths = new Map();
  testFailures = new Map();
  const dir = path.join(outDir, "snapshots");
  for (const file of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
    const snapshot = JSON.parse(fs.readFileSync(path.join(dir, file), "utf8"));
    snapshotTexts.set(snapshot.id, JSON.stringify(snapshot.dom));
    resourceUrls.set(snapshot.id, Object.keys(snapshot.resources ?? {}));
    sourcePaths.set(snapshot.id, snapshot.sourcePath);
    testFailures.set(snapshot.id, snapshot.testFailure);
  }
}, 300_000);

afterAll(() => {
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("the automatic snapshot", () => {
  it("captures a passing test", () => {
    expect(snapshotTexts.get("capture.spec.ts > passes")).toContain("passed");
  });

  /** Catches a failed test's snapshot vanishing from the build, which hides that its UI changed. */
  it("captures a test that fails an assertion", () => {
    expect(snapshotTexts.get("capture.spec.ts > fails an assertion")).toContain("broken");
  });

  /** Catches the teardown hanging on a stuck page: a timed-out test is not captured. */
  it("skips a test that timed out", () => {
    expect(snapshotTexts.has("capture.spec.ts > times out")).toBe(false);
    expect(outcomes.get("times out")).toBe("unexpected");
  });

  /** Catches a capture error on a page the test closed turning an expected failure into a reported one. */
  it("leaves a capture error out of an expected failure", () => {
    expect(outcomes.get("expected to fail with its page closed")).toBe("expected");
    expect(errors.get("expected to fail with its page closed")).not.toContain("closed");
  });
});

describe("a test that did not end the way Playwright calls a pass", () => {
  it("leaves a passing test's snapshot unflagged", () => {
    expect(testFailures.get("capture.spec.ts > passes")).toBeUndefined();
  });

  /** Catches a failed test's capture reaching UI Verify as an ordinary screenshot someone could accept. */
  it("flags a failed test's automatic snapshot with its error, without colours or the call log", () => {
    const failure = testFailures.get("capture.spec.ts > fails an assertion");
    expect(failure).toEqual({ message: expect.stringContaining("toHaveText") });
    expect(JSON.stringify(failure)).not.toMatch(/\\u001b|Call log/);
  });

  /** Catches only the automatic snapshot being flagged: a reviewer can't tell which manual ones came first. */
  it("flags a failed test's manual snapshot", () => {
    expect(testFailures.get("capture.spec.ts > fails after a manual snapshot::mid-test")).toEqual({
      message: expect.stringContaining("failed after its snapshot"),
    });
  });

  /** Catches a timed-out test's manual snapshot escaping the flag: it takes no automatic one. */
  it("flags the manual snapshot of a test that timed out", () => {
    expect(testFailures.get("capture.spec.ts > times out after a manual snapshot::mid-test")).toEqual({
      message: expect.stringContaining("Test timeout of 2000ms exceeded"),
    });
  });

  /** Catches "failed" read as the raw status: a `test.fail()` test failing as expected is a pass. */
  it("leaves a test.fail() test that failed as expected unflagged", () => {
    expect(snapshotTexts.get("capture.spec.ts > fails as expected")).toContain("expected failure");
    expect(testFailures.get("capture.spec.ts > fails as expected")).toBeUndefined();
  });

  it("flags a test.fail() test that passed", () => {
    expect(testFailures.get("capture.spec.ts > passes though expected to fail")).toEqual({
      message: "Expected to fail, but passed.",
    });
  });
});

/** Catches a hand-written module graph being unable to locate a test: the server finds each test's spec
 *  through `sourcePath`, and without it every test renders whatever the graph says. */
it("records each snapshot's spec file, relative to the Playwright config", () => {
  expect(sourcePaths.get("capture.spec.ts > passes")).toBe("tests/capture.spec.ts");
});

describe("a stylesheet that arrives late", () => {
  const fontUrls = (title: string) => (resourceUrls.get(`late-stylesheet.spec.ts > ${title}`) ?? []).filter((url) => url.endsWith(".ttf"));

  /** Catches a capture taken while a late stylesheet is in flight: its `@font-face` isn't registered and
   *  nothing has asked for the font, so the archive has no copy and replay draws the fallback. */
  it("archives the font of a cross-origin stylesheet added after load", () => {
    expect(fontUrls("cross-origin stylesheet added after load")).toEqual(["https://fonts.test/late.ttf"]);
  });

  it("archives the font of a stylesheet reached through an @import", () => {
    expect(fontUrls("stylesheet whose import arrives late")).toEqual(["https://app.test/late-import.ttf"]);
  });

  /** Catches a theme switch (a link's href rewritten) being taken for a finished sheet: the link keeps its
   *  old sheet until the new one arrives. */
  it("archives the font of a link whose href was changed after load", () => {
    expect(fontUrls("link whose href is changed after load")).toEqual(["https://fonts.test/dark.ttf"]);
  });

  /** Catches a sheet that fails or never answers holding every snapshot: the cap is paid once, and a failed
   *  sheet is not waited on at all. */
  it("waits out a sheet that never answers once, and not at all for a failed one", () => {
    expect(outcomes.get("failed and never-answering stylesheets cost the cap once")).toBe("expected");
    expect(outcomes.get("failed stylesheet costs no wait")).toBe("expected");
  });
});

describe("the stable frame", () => {
  /** Catches a below-the-fold `loading="lazy"` image the test never scrolled to being left out of the
   *  archive, so it replays as a broken image. */
  it("archives a lazy image below the fold", () => {
    expect(resourceUrls.get("stable-frame.spec.ts > lazy image below the fold")).toContain("https://assets.test/below.png");
  });

  /** Catches the opt-out skipping the image wait too: a missing image is never the frame anyone wanted. */
  it("archives a lazy image below the fold with waitForStableFrame off", () => {
    expect(resourceUrls.get("stable-frame.spec.ts > lazy image below the fold, captured right now")).toContain(
      "https://assets.test/right-now.png",
    );
  });

  /** Catches a capture that doesn't wait for a requestAnimationFrame animation, archiving a frame mid-tween. */
  it("archives a finite animation's last frame", () => {
    expect(snapshotTexts.get("stable-frame.spec.ts > finite animation")).toContain("done");
  });

  /** Catches the page script not being installed before the page's own scripts: a loop that saved
   *  requestAnimationFrame at load (framer-motion's does) would schedule frames the probe never sees. */
  it("archives a finite animation's last frame through a saved requestAnimationFrame", () => {
    expect(snapshotTexts.get("stable-frame.spec.ts > finite animation through a saved requestAnimationFrame")).toContain(
      "done",
    );
  });

  /** Catches the page script evaluated late (a `setContent` page never gets the init script) not waiting. */
  it("archives a finite animation's last frame on a page set by content", () => {
    expect(snapshotTexts.get("stable-frame.spec.ts > finite animation, page set by content")).toContain("done");
  });

  /** Catches the wait being skipped under Playwright's clock: `setFixedTime` and `install` keep it running,
   *  with its own requestAnimationFrame, so the animation still plays and would be archived mid-tween. */
  it("archives a finite animation's last frame under a running Playwright clock", () => {
    expect(snapshotTexts.get("stable-frame.spec.ts > finite animation under a running clock")).toContain("done");
  });

  /** Catches the page script not wrapping again the requestAnimationFrame Playwright's clock put in place
   *  after the page loaded: the animation it drives would be archived mid-tween. */
  it("archives a finite animation's last frame under a clock installed after the page loaded", () => {
    expect(
      snapshotTexts.get("stable-frame.spec.ts > finite animation under a clock installed after the page loaded"),
    ).toContain("done");
  });

  /** Catches a snapshot leaving the live page changed: the rest of the test would see `loading="eager"`. The
   *  archive itself keeps `eager`, so it doesn't depend on which images had loaded in time. */
  it("puts a lazy image's loading attribute back after the snapshot, and archives it eager", () => {
    expect(outcomes.get("lazy image restored after a snapshot")).toBe("expected");
    expect(snapshotTexts.get("stable-frame.spec.ts > lazy image restored after a snapshot::mid-test")).toContain(
      '"loading":"eager"',
    );
  });

  /** Catches the opt-out still waiting, so a test can't capture the page as it is right now. */
  it("captures mid-animation with waitForStableFrame off", () => {
    const dom = snapshotTexts.get("stable-frame.spec.ts > finite animation, captured right now");
    expect(dom).toContain("frame");
    expect(dom).not.toContain("done");
  });

  /** Catches the waits running on Playwright's paused clock, which never advances, in a document that got
   *  the page script late or after the clock: the snapshot would hang until the archiver's own backstop
   *  (15 s) or the test timeout. */
  it("captures under a paused Playwright clock without waiting it out", () => {
    for (const title of ["paused clock, page set by content", "paused clock, page navigated"]) {
      expect(outcomes.get(title)).toBe("expected");
      expect(snapshotTexts.has(`stable-frame.spec.ts > ${title}`)).toBe(true);
      expect(durations.get(title)).toBeLessThan(10_000);
    }
  });

  /** Catches the wait hanging on an animation that never ends: the capture must give up and say why. */
  it("captures an endless animation at the deadline, and warns", () => {
    expect(snapshotTexts.get("stable-frame.spec.ts > endless animation")).toContain("frame");
    expect(outcomes.get("endless animation")).toBe("expected");
    expect(stderrs.get("endless animation")).toContain('"stable-frame.spec.ts > endless animation" was still animating');
  });

  /** Catches the wait ignoring the test's timeout: five snapshots of an endless animation at the full 4 s each
   *  would time out a 15 s test that passes without the wait. */
  it("keeps several snapshots of an endless animation within the test's timeout", () => {
    expect(outcomes.get("endless animation, several snapshots")).toBe("expected");
    expect(snapshotTexts.has("stable-frame.spec.ts > endless animation, several snapshots::five")).toBe(true);
  });
});

describe("a page the test never used", () => {
  const unused = [
    "blank-page.spec.ts > drives its own page",
    "blank-page.spec.ts > drives its own page and fails",
    "blank-page.spec.ts > drives its own page again",
  ];

  /** Catches the automatic snapshot archiving the untouched `about:blank` tab of a test that drives its own
   *  context, which uploads fine and then fails every shot on the worker as an empty document. */
  it("is not snapshotted automatically", () => {
    for (const id of unused) expect(snapshotTexts.has(id)).toBe(false);
    expect(outcomes.get("drives its own page")).toBe("expected");
    expect(outcomes.get("drives its own page and fails")).toBe("unexpected");
    expect(outcomes.get("drives its own page again")).toBe("expected");
  });

  /** Catches a per-process flag alone: the failing test replaces the worker, so the next one would warn again. */
  it("warns once for the whole run, on the first such test", () => {
    const warned = [...stderrs].filter(([, text]) => text.includes("uiVerify.snapshot()")).map(([title]) => title);
    expect(warned).toEqual(["drives its own page"]);
  });

  /** Catches a skip that left no archive dir, so a run where every test is skipped reached the CLI as a missing dir. */
  it("still creates the archive dir", () => {
    expect(fs.existsSync(missingArchiveDir)).toBe(true);
    expect(snapshotIdsIn(missingArchiveDir)).toEqual([]);
  });

  /** Catches the skip not holding in Firefox, where the blank tab's own load events arrive late and can be
   *  counted as the test's own load, and a page set to empty content being dropped there. */
  it("is skipped on Firefox too, while a page set to empty content is kept", () => {
    expect(firefoxSnapshotIds.has("blank-page.spec.ts > drives its own page")).toBe(false);
    expect(firefoxSnapshotIds.has("blank-page.spec.ts > sets empty content")).toBe(true);
  });

  /** Catches the skip reaching a test that asked for a snapshot. */
  it("leaves an explicit snapshot of a blank page alone", () => {
    expect(snapshotTexts.has("blank-page.spec.ts > snapshots a blank page explicitly::blank")).toBe(true);
  });

  /** Catches a content-only check dropping a page the test built with evaluate, which fires no load event. */
  it("keeps a page filled through a shadow root", () => {
    expect(snapshotTexts.get("blank-page.spec.ts > fills page through a shadow root")).toContain("shadow");
  });

  /** Catches the empty-document check reading only the shadow root and stylesheets, so DOM built with evaluate
   *  alone (no load event) was skipped. */
  it("keeps a page filled through evaluate", () => {
    expect(snapshotTexts.get("blank-page.spec.ts > fills page through evaluate")).toContain("evaluated");
  });

  /** Catches the check missing adopted stylesheets, which paint the page without changing its HTML. */
  it("keeps a page styled through an adopted stylesheet", () => {
    expect(snapshotTexts.has("blank-page.spec.ts > styles page through an adopted stylesheet")).toBe(true);
  });

  /** Catches the setup wait for the first blank document also waiting on a page already navigated, whose load
   *  may never fire: the test then times out in fixture setup. */
  it("does not wait on the load of a page navigated before the fixture", () => {
    expect(outcomes.get("page navigated before the fixture, its load never comes")).toBe("expected");
  });

  /** Catches the fixture leaving its load and navigation listeners on a page that outlives the test, so every test added more. */
  it("removes its listeners from a page that outlives the test", () => {
    expect(outcomes.get("page shared across tests, second")).toBe("expected");
  });

  /** Catches a content-only check hiding a page the test deliberately loaded with nothing in it. */
  it("keeps a page set to empty content", () => {
    expect(snapshotTexts.has("blank-page.spec.ts > sets empty content")).toBe(true);
  });

  it("does not warn for the API test that opted out", () => {
    expect(snapshotTexts.has("blank-page.spec.ts > API test opted out")).toBe(false);
    expect(stderrs.get("API test opted out")).not.toContain("never loaded");
  });
});
