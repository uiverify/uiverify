/**
 * @uiverify/archive-core — the runner-agnostic pieces shared by the UI Verify capture SDKs
 * (@uiverify/playwright, @uiverify/vitest, @uiverify/bun): the archive format types, the deterministic snapshot
 * filename, the per-snapshot writer, the manifest builder, and the output-dir resolution.
 *
 * This package is INTERNAL: it is bundled into each SDK at build time and never published on its own.
 * It carries no runner (Playwright/Vitest/Bun) dependency — only the archive format and Node fs helpers. The
 * code that runs in the page is the separate, Node-free `./browser` entry.
 */
export type {
  ArchivedResource,
  ArchivedSnapshot,
  CapturedResource,
  CapturedSnapshot,
  ArchivedSnapshotParams,
  ArchiveIndex,
  ArchiveIndexEntry,
  TestFailure,
} from "./archive-types";
export { ARCHIVE_FORMAT_VERSION } from "./archive-types";
export { snapshotFileName } from "./snapshot-file";
export { resolveOutDir } from "./out-dir";
export { UI_VERIFY_GLOBAL, UI_VERIFY_MARKER_SCRIPT, UI_VERIFY_UA_MARKER, uiVerifyUserAgent } from "./ui-verify";
export { clearArchive, writeSnapshot } from "./write";
export { finalizeArchive } from "./finalize";
export { beginAttempt, flagAttempt, settleAttempt } from "./attempts";
export { testFailureMessage, TEST_FAILED_FALLBACK } from "./test-failure";
export { stillAnimatingWarning } from "./browser/messages";
