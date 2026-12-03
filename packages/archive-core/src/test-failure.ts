/** The longest message a snapshot's `testFailure` carries. UI Verify applies the same cap on its side. */
export const MAX_TEST_FAILURE_MESSAGE = 4000;
export const TEST_FAILED_FALLBACK = "The test failed.";

// oxlint-disable-next-line no-control-regex -- stripping terminal escapes is the point of this pattern
const ANSI_ESCAPE = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)|[@-Z\\-_])/g;
// oxlint-disable-next-line no-control-regex -- removing control characters is the point of this pattern
const CONTROL_CHARS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;

/** The text a failed test's snapshots carry: the error's message only (a stack names the user's machine),
 *  without terminal colours, Playwright's `Call log:` trailer or control characters, capped. */
export function testFailureMessage(error: unknown): string {
  const raw =
    typeof error === "string"
      ? error
      : typeof error === "object" && error !== null && typeof Reflect.get(error, "message") === "string"
        ? String(Reflect.get(error, "message"))
        : "";
  const clean = raw
    .replace(ANSI_ESCAPE, "")
    .replace(/\n\s*Call log:[\s\S]*$/, "")
    .replace(CONTROL_CHARS, "")
    .trim();
  if (clean === "") return TEST_FAILED_FALLBACK;
  const capped = clean.slice(0, MAX_TEST_FAILURE_MESSAGE);
  // A cut between the two halves of a surrogate pair would leave half a character.
  return /[\uD800-\uDBFF]$/.test(capped) ? capped.slice(0, -1) : capped;
}
