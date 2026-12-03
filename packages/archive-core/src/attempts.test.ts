import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ArchiveIndex } from "./archive-types";
import { beginAttempt, flagAttempt, settleAttempt } from "./attempts";
import { finalizeArchive } from "./finalize";
import { snapshotFileName } from "./snapshot-file";
import { testFailureMessage } from "./test-failure";
import { clearArchive, writeSnapshot } from "./write";

let outDir: string;

beforeEach(() => {
  outDir = fs.mkdtempSync(path.join(os.tmpdir(), "uiverify-attempts-"));
});
afterEach(() => {
  fs.rmSync(outDir, { recursive: true, force: true });
});

/** Write snapshot `id` through the real writer, listed in `testId`'s attempts record. */
function write(testId: string, id: string): void {
  writeSnapshot(
    outDir,
    { id, title: "t", name: "", viewport: { width: 1, height: 1 }, dom: { type: 0, childNodes: [], id: 1 }, resources: {} },
    { testIds: [testId] },
  );
}

const fileOf = (id: string) => path.join(outDir, "snapshots", snapshotFileName(id));
const exists = (id: string) => fs.existsSync(fileOf(id));
const failureOf = (id: string): unknown => JSON.parse(fs.readFileSync(fileOf(id), "utf8")).testFailure;

describe("a test's attempts", () => {
  /** Catches a passing retry keeping what a failed attempt wrote under an id it no longer writes. */
  it("a passing attempt deletes what an earlier failed one wrote and it didn't", () => {
    beginAttempt(outDir, "t1");
    write("t1", "before");
    write("t1", "both");
    settleAttempt(outDir, "t1", { passed: false, message: "boom" });
    expect(failureOf("before")).toEqual({ message: "boom" });

    beginAttempt(outDir, "t1");
    write("t1", "both");
    settleAttempt(outDir, "t1", { passed: true });

    expect(exists("before")).toBe(false);
    expect(failureOf("both")).toBeUndefined();
  });

  /** Catches a cleanup on any verdict: a failing retry would make the first failure vanish. */
  it("a passing attempt after two failed ones still deletes what the first one wrote", () => {
    beginAttempt(outDir, "t1");
    write("t1", "first");
    settleAttempt(outDir, "t1", { passed: false, message: "one" });
    beginAttempt(outDir, "t1");
    settleAttempt(outDir, "t1", { passed: false, message: "two" });
    beginAttempt(outDir, "t1");
    settleAttempt(outDir, "t1", { passed: true });

    expect(exists("first")).toBe(false);
  });

  it("keeps a failed attempt's files through a later failed attempt", () => {
    beginAttempt(outDir, "t1");
    write("t1", "first");
    settleAttempt(outDir, "t1", { passed: false, message: "one" });
    beginAttempt(outDir, "t1");
    settleAttempt(outDir, "t1", { passed: false, message: "timed out" });

    expect(failureOf("first")).toEqual({ message: "one" });
  });

  /** Catches an attempt whose verdict never came (a crashed worker) being trusted as a pass. */
  it("treats an attempt that never settled as failed when the next one begins", () => {
    beginAttempt(outDir, "t1");
    write("t1", "crashed");
    beginAttempt(outDir, "t1");

    expect(failureOf("crashed")).toEqual({ message: "The test did not finish." });
  });

  it("flags only the current attempt's own files", () => {
    beginAttempt(outDir, "t1");
    write("t1", "mine");
    beginAttempt(outDir, "t2");
    write("t2", "theirs");
    flagAttempt(outDir, "t1", "boom");

    expect(failureOf("mine")).toEqual({ message: "boom" });
    expect(failureOf("theirs")).toBeUndefined();
  });

  /** Catches a delete that doesn't check the bytes: another project of the same spec rewrote the file. */
  it("never deletes bytes another test wrote over its file since", () => {
    beginAttempt(outDir, "t1");
    write("t1", "shared");
    settleAttempt(outDir, "t1", { passed: false, message: "boom" });
    fs.writeFileSync(fileOf("shared"), "someone else's bytes");
    beginAttempt(outDir, "t1");
    settleAttempt(outDir, "t1", { passed: true });

    expect(fs.readFileSync(fileOf("shared"), "utf8")).toBe("someone else's bytes");
  });

  /** Catches identical bytes from two tests (both projects failed the same way) letting one delete the
   *  other's capture. */
  it("never deletes a file another test still lists, even with the same bytes", () => {
    for (const testId of ["a", "b"]) {
      beginAttempt(outDir, testId);
      write(testId, "shared");
      settleAttempt(outDir, testId, { passed: false, message: "boom" });
    }
    beginAttempt(outDir, "a");
    settleAttempt(outDir, "a", { passed: true });

    expect(failureOf("shared")).toEqual({ message: "boom" });
  });

  /** Catches the failed attempt's bytes losing their marker once its retry passes. Two projects sharing a
   *  snapshot id keep one file, and here it holds the failed attempt's capture, so it stays flagged. */
  it("keeps the marker on a file another test still lists once its own retry passes without it", () => {
    beginAttempt(outDir, "a");
    write("a", "shared");
    settleAttempt(outDir, "a", { passed: true });
    beginAttempt(outDir, "b");
    write("b", "shared");
    settleAttempt(outDir, "b", { passed: false, message: "boom" });
    beginAttempt(outDir, "b");
    settleAttempt(outDir, "b", { passed: true });

    expect(failureOf("shared")).toEqual({ message: "boom" });
  });

  /** Catches a test that is still failing losing its failure when another test overwrites the file. */
  it("keeps a failure when another test overwrites the file with a pass", () => {
    beginAttempt(outDir, "b");
    write("b", "shared");
    settleAttempt(outDir, "b", { passed: false, message: "boom" });
    beginAttempt(outDir, "a");
    write("a", "shared");
    settleAttempt(outDir, "a", { passed: true });

    finalizeArchive(outDir);
    expect(JSON.parse(fs.readFileSync(path.join(outDir, "index.json"), "utf8")).entries.shared?.testFailure).toEqual({
      message: "boom",
    });
  });

  /** Catches a half-written snapshot (a killed worker, a writer mid-write) failing every later test's setup,
   *  or its failure being lost once the file is complete. */
  it("never throws on a half-written snapshot, and still lists it as failed", () => {
    beginAttempt(outDir, "t1");
    write("t1", "half");
    const whole = fs.readFileSync(fileOf("half"), "utf8");
    fs.writeFileSync(fileOf("half"), whole.slice(0, whole.length / 2));
    expect(() => flagAttempt(outDir, "t1", "boom")).not.toThrow();
    expect(() => settleAttempt(outDir, "t1", { passed: false, message: "boom" })).not.toThrow();
    beginAttempt(outDir, "t1");
    write("t1", "half");
    fs.writeFileSync(fileOf("half"), whole.slice(0, 10));
    expect(() => beginAttempt(outDir, "t1")).not.toThrow();

    fs.writeFileSync(fileOf("half"), whole);
    finalizeArchive(outDir);
    expect(JSON.parse(fs.readFileSync(path.join(outDir, "index.json"), "utf8")).entries.half?.testFailure).toBeDefined();
  });

  /** Catches a new repetition of a passing test flagging what the earlier, passing repetition wrote. */
  it("goes on with a passed attempt's files when the next one continues it", () => {
    beginAttempt(outDir, "t1");
    write("t1", "first");
    beginAttempt(outDir, "t1", { continuesPassed: true });
    write("t1", "second");
    settleAttempt(outDir, "t1", { passed: true });

    expect(failureOf("first")).toBeUndefined();
    expect(failureOf("second")).toBeUndefined();
  });

  it("is cleared with the archive", () => {
    beginAttempt(outDir, "t1");
    clearArchive(outDir);
    expect(fs.existsSync(path.join(outDir, "attempts"))).toBe(false);
  });
});

describe("finalizeArchive", () => {
  const index = (): ArchiveIndex => JSON.parse(fs.readFileSync(path.join(outDir, "index.json"), "utf8"));

  /** Catches the marker staying in the snapshot file, where UI Verify (which reads only the manifest) misses it. */
  it("lifts a failed test's marker into the manifest", () => {
    beginAttempt(outDir, "t1");
    write("t1", "failed");
    settleAttempt(outDir, "t1", { passed: false, message: "boom" });
    beginAttempt(outDir, "t2");
    write("t2", "passed");
    settleAttempt(outDir, "t2", { passed: true });
    finalizeArchive(outDir);

    expect(index().entries.failed?.testFailure).toEqual({ message: "boom" });
    expect(index().entries.passed).not.toHaveProperty("testFailure");
  });

  it("lists an attempt that never got a verdict as a failed test", () => {
    beginAttempt(outDir, "t1");
    write("t1", "unsettled");
    finalizeArchive(outDir);

    expect(index().entries.unsettled?.testFailure).toEqual({ message: "The test did not finish." });
  });
});

describe("testFailureMessage", () => {
  it("keeps the message only, without colours, Playwright's call log or control characters", () => {
    const error = {
      message: "\u001b[31mexpect(received).toBe(expected)\u001b[39m\r\n\nExpected: 1\u0007\tReceived: 2\n\nCall log:\n  - waiting for locator",
      stack: "Error: at /Users/someone/app.spec.ts:1:1",
    };
    expect(testFailureMessage(error)).toBe("expect(received).toBe(expected)\n\nExpected: 1\tReceived: 2");
  });

  it("caps the message", () => {
    expect(testFailureMessage(new Error("x".repeat(5000)))).toHaveLength(4000);
  });

  /** Catches the cap cutting an emoji in half, which leaves a lone surrogate in the manifest. */
  it("caps the message without splitting a character", () => {
    expect(testFailureMessage(new Error(`${"x".repeat(3999)}\u{1F600}`))).toBe("x".repeat(3999));
  });

  it("falls back to a fixed sentence when there is no message", () => {
    expect(testFailureMessage(undefined)).toBe("The test failed.");
    expect(testFailureMessage({ message: " \u001b[0m " })).toBe("The test failed.");
  });

  it("reads a thrown string", () => {
    expect(testFailureMessage("boom")).toBe("boom");
  });
});
