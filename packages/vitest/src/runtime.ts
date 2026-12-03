import type { CapturedSnapshot } from "@uiverify/archive-core";
import { commands } from "vitest/browser";
import { capture, writeCaptured } from "./capture";
import type { SnapshotOptions } from "./snapshot-options";
import { snapshotIds, type TaskLike } from "./snapshot-id";
import { testWaitLimit } from "./wait-limit";

/** A running test: a Vitest task, with the id its attempts record is kept under. */
export type RunningTask = TaskLike & { id: string; fails?: boolean; result?: { state?: string; repeatCount?: number } };

/**
 * Per-test capture state, shared between the public `takeSnapshot`/`disableAutoSnapshot` API (called
 * from inside a test) and the setup hooks (which begin each test, take the automatic end-of-test
 * snapshot, and write it once the test has finished). Kept per task, so concurrent tests' automatic
 * snapshots and failures stay their own. The public API can't tell which running test called it, so it acts
 * on the one that began last, and while several run concurrently a manual snapshot is listed under each of
 * them that is still running when it is written: it is flagged if any of them fails. A test that finished
 * meanwhile is not the caller, which awaits its capture; if none is left running (the capture wasn't
 * awaited), every test listed at the call keeps it.
 */
interface TestState {
  task: RunningTask;
  /** When this attempt began (a retry starts its own timeout). */
  attemptStartedAt: number;
  manualCount: number;
  autoDisabled: boolean;
  pendingCaptures: Set<Promise<unknown>>;
  /** How many manual snapshots of the test used each id, so a repeat gets its own. */
  idUses: Map<string, number>;
  /** The automatic snapshot, held until every hook has run, or what went wrong taking it; and a mistake in
   *  the test itself to report then. */
  endOfTest: { snapshot?: CapturedSnapshot; captureError?: unknown; testError?: Error };
}

/** The running tests, in the order they began. */
const states = new Map<object, TestState>();
/** The repetition (`repeats`) each test's last attempt belonged to. */
const lastRepetition = new WeakMap<object, number>();

/** The real clock, captured before a test can install fake timers. */
const realDateNow: () => number = Date.now.bind(Date);

/** The test the public API acts on: the running one that began last. */
function latestTest(): TestState | undefined {
  return [...states.values()].at(-1);
}

/** Reset `task`'s state. Called by the setup hook before each test (and each retry and repetition). */
export async function beginTest(task: RunningTask): Promise<void> {
  const repetition = task.result?.repeatCount ?? 0;
  // A new repetition of a test that has passed so far goes on with what the earlier ones wrote. `test.fails`
  // flips the verdict only at the very end, so there an earlier pass may be a failure.
  const continuesPassed = repetition > (lastRepetition.get(task) ?? 0) && task.result?.state === "pass" && !task.fails;
  lastRepetition.set(task, repetition);
  states.delete(task);
  states.set(task, {
    task,
    attemptStartedAt: realDateNow(),
    manualCount: 0,
    autoDisabled: false,
    pendingCaptures: new Set(),
    idUses: new Map(),
    endOfTest: {},
  });
  await commands.__uiverifyBeginAttempt(task.id, continuesPassed);
}

/** Archive the page's current DOM as a named snapshot mid-test. Counts as a manual snapshot, so the
 *  automatic end-of-test snapshot is suppressed (the test is capturing deliberately). A test that takes two
 *  snapshots with the same name gets `#2`, `#3`… on the later ones rather than replacing the first.
 *  `baselineImage` is a design PNG to compare against until a render is accepted: an image import (`import
 *  design from "./home.png"`, passed as-is) or a PNG data URI. `takeSnapshot("", { baselineImage })` keeps
 *  the auto-snapshot's id. */
export async function takeSnapshot(name = "", options: SnapshotOptions = {}): Promise<string> {
  const state = latestTest();
  if (!state) {
    throw new Error(
      "@uiverify/vitest: takeSnapshot() was called outside a test. Add uiverifyPlugin() to your vitest.config so the setup hooks run.",
    );
  }
  const owners = [...states.values()];
  state.manualCount++;
  const ids = snapshotIds(state.task, name);
  const uses = (state.idUses.get(ids.id) ?? 0) + 1;
  state.idUses.set(ids.id, uses);
  const id = uses > 1 ? `${ids.id} #${uses}` : ids.id;
  const capturing = capture(state.task, { ...ids, id }, name, {
    ...options,
    waitLimit: testWaitLimit(Reflect.get(state.task, "timeout"), state.attemptStartedAt, realDateNow()),
  }).then((snapshot) => {
    const running = owners.filter((owner) => states.get(owner.task) === owner);
    return writeCaptured(snapshot, (running.length > 0 ? running : owners).map((owner) => owner.task.id));
  });
  state.pendingCaptures.add(capturing);
  try {
    await capturing;
    return id;
  } catch (error) {
    // Nothing was written under the id, so a retry of the same name takes it.
    state.idUses.set(ids.id, uses - 1);
    throw error;
  } finally {
    state.pendingCaptures.delete(capturing);
  }
}

/** Turn off the automatic end-of-test snapshot for the current test only. */
export function disableAutoSnapshot(): void {
  const state = latestTest();
  if (state) state.autoDisabled = true;
}

/** Take the automatic snapshot, unless the test opted out or already captured manually, and hold it for
 *  {@link finishTest}. A failed test is captured too, and reported as a failed test with its error: a story
 *  that vanished from the build would hide the failure. Never throws: it runs among the user's `afterEach`
 *  hooks, and a throw there skips every teardown hook after it, leaving the test's UI mounted under the next
 *  test. */
export async function captureEndOfTest(
  task: object,
  passed: boolean,
  autoEnabled: boolean,
  concurrent = false,
  waitLimit = Number.POSITIVE_INFINITY,
): Promise<void> {
  const state = states.get(task);
  if (!state) return;
  // `takeSnapshot()` can't tell concurrent tests apart, so a capture listed here may be another test's, awaited there.
  if (state.pendingCaptures.size && !concurrent) {
    const count = state.pendingCaptures.size;
    await Promise.allSettled(state.pendingCaptures);
    // A test that failed (a timeout, say) can leave an awaited capture running too; it's already failing.
    if (passed) state.endOfTest.testError = notAwaited(count);
  }
  if (!autoEnabled || state.autoDisabled || state.manualCount > 0) return;
  try {
    state.endOfTest.snapshot = await capture(state.task, snapshotIds(state.task, ""), "", { waitLimit });
  } catch (error) {
    state.endOfTest.captureError = error;
  }
}

/** Once every hook has run: report a mistake in the test (including a `takeSnapshot()` an `afterEach` left
 *  running), then write the automatic snapshot, unless an `afterEach` took a snapshot of its own or turned the
 *  automatic one off. Why it couldn't be taken is reported only for a passing test; a failed one already has
 *  its own failure. Every snapshot the attempt wrote is flagged as a failed test's when the test failed, or
 *  is about to fail here (a `test.fails` test inverts it); the reporter applies Vitest's final verdict.
 *  `error` is the test's first error, when it failed. */
export async function finishTest(
  task: object,
  passed: boolean,
  { concurrent = false, expectedToFail = false, error }: { concurrent?: boolean; expectedToFail?: boolean; error?: string } = {},
): Promise<void> {
  const state = states.get(task);
  if (!state) return;
  states.delete(task);
  if (state.pendingCaptures.size && !concurrent) {
    const count = state.pendingCaptures.size;
    await Promise.allSettled(state.pendingCaptures);
    if (passed) state.endOfTest.testError ??= notAwaited(count);
  }
  const { snapshot, captureError, testError } = state.endOfTest;
  const automatic = state.manualCount === 0 && !state.autoDisabled;
  const thrown = testError ?? (automatic && passed && captureError !== undefined ? captureError : undefined);
  const failure =
    thrown !== undefined
      ? messageOf(thrown)
      : passed !== expectedToFail
        ? undefined
        : expectedToFail
          ? "Expected to fail, but passed."
          : (error ?? "");
  if (snapshot && automatic) {
    await writeCaptured(failure === undefined ? snapshot : { ...snapshot, testFailure: { message: failure } }, [state.task.id]);
  }
  if (failure !== undefined) await commands.__uiverifyFlagAttempt(state.task.id, failure);
  if (thrown !== undefined) throw thrown;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function notAwaited(count: number): Error {
  return new Error(
    `@uiverify/vitest: ${count} takeSnapshot() call${count === 1 ? " was" : "s were"} not awaited. Write \`await takeSnapshot(...)\`.`,
  );
}
