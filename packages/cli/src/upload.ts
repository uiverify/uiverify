import os from "node:os";
import path from "node:path";
import type { ArchiveProducer } from "./bundle";
import type { CaptureShape, IngestClient, RegisteredProject, UploadedBody } from "./client";
import type { UploadProgress } from "./failure-report";
import { type ClientDeltaEntry, type ForkRunFacts, type GitMeta, outputMayBePublic } from "./git";
import { type ForkRun, type ForkRunMissed, type HistoryOutcome, type HistoryStepInput, fitUploadedBody } from "./history";
import { RefusalError } from "./refusal";
import { type BundleGraph, type SkipMode, planSkip } from "./skip";
import { formatOpenComments, formatVerdictSummary } from "./summary";

/**
 * The `uiverify upload` flow: collect git metadata, zip the static bundle, register the build, PUT the
 * bundle, mark it uploaded, print the build URL, then **wait**: poll the build status every ~2s, stream
 * a live "Rendered X / N" progress line until the build finishes, and reflect the gate verdict
 * (changed/failed) in the exit code. Collaborators are injected so the flow is unit-tested with a fake
 * client (no network/git).
 */
export interface UploadOptions {
  staticDir: string;
  /** Dashboard base URL (UI Verify's origin) — used to print the build's permalink. */
  appUrl?: string;
  /** Auto-accept this build's changed snapshots as the new baseline (pass on merges to main). */
  autoAcceptChanges?: boolean;
  /**
   * Skip-unchanged: render only the stories this commit's changed files could affect and carry the rest
   * forward. `default` (no flag) asks for it whenever the bundle carries a dependency graph, `render-all`
   * never asks. The decision itself runs server-side off the uploaded graph. Ignored for a preview check,
   * which renders its targets.
   */
  skip?: SkipMode;
  /** A `--screenshots` upload: finished PNGs, which never carry a graph. */
  screenshots?: boolean;
  /** Run as an interactive preview check (`uiverify check`): the build renders only `previewTargets`,
   *  diffs against the real CI baseline, posts no GitHub check, and never advances a CI baseline. */
  preview?: boolean;
  /** The exact command to watch this PR's checks to completion (`ciWatchCommand`), printed once while the
   *  build renders so an agent watching from outside CI copies it instead of hand-rolling a poll. Absent
   *  off a GitHub PR run. */
  watchHint?: string;
  /** The agent's explicit render targets for a preview check (story-id globs / exact ids). Replaces the
   *  dep-graph closure server-side; only meaningful with `preview: true`. */
  previewTargets?: string[];
  /** `--project` verbatim (`slug` or `team/slug`). */
  project?: string;
  /** `--confirm-new`: the code a signed-in upload's "is one of these your project?" refusal printed, answering
   *  "none of them": the upload then creates the `--project` it names. */
  confirmNew?: string;
  /** What is being uploaded (`--screenshots`, a Storybook dir, or an archive), sent so the server can tell
   *  which kind of project a signed-in upload belongs to. */
  captureShape?: CaptureShape;
  /** Signed in with `uiverify login` rather than a project key. The MCP handoff then points at the
   *  browser-login MCP endpoint and names the project, since that login spans every team you're in. */
  signedIn?: boolean;
}

export interface UploadDeps {
  client: IngestClient;
  gitMeta: () => GitMeta;
  /** Read the build commit's git history against the server's offered baseline commits (`historyStep`) —
   *  injected so the upload flow is unit-tested without a real repo. */
  history: (input: HistoryStepInput) => Promise<HistoryOutcome>;
  /** The test merge a fork run's PR names now, or why it names none (`forkRunMerge`), read before register reads
   *  the PR. */
  forkRunMerge: (run: ForkRunFacts) => Promise<ForkRun | ForkRunMissed>;
  /** The files where the checkout differs from the head commit (`workingTreeChanges`), null when git can't
   *  say. Injected like `history` so the upload flow is unit-tested without a real repo. */
  workingTreeChanges: (headSha: string) => string[] | null;
  /** Compute the skip-unchanged changed-file delta for the server's offered `deltaBases` with local git,
   *  given the checkout's uncommitted list. */
  deltaFor: (bases: string[], headSha: string, uncommitted: string[] | null) => Record<string, ClientDeltaEntry>;
  createBundle: (dir: string, out: string) => Promise<void>;
  /** Whether the static dir is a built Storybook (`isStorybookStaticDir`), read before bundling so the log
   *  names what it bundles. Injected so the flow is unit-tested without a real dir. */
  isStorybook: (staticDir: string) => boolean;
  /** The deterministic content hash of the built `.tgz`, computed after `createBundle`. Sent at register
   *  so the server can skip the rebuild of an already-passed commit. Injected so the flow is unit-tested
   *  without hashing a real archive. */
  bundleContentHash: (tgzPath: string) => Promise<string>;
  /** The capture SDK that produced the bundle, read from the finalized manifest after `createBundle`.
   *  Injected so the flow is unit-tested without a real archive; null for a Storybook upload. */
  readProducer: (staticDir: string) => ArchiveProducer | null;
  /** The line naming the archive's captures from failed tests (`failedTestsLine`), or null when it has none,
   *  read after `createBundle`. */
  failedTestsLine: (staticDir: string) => string | null;
  /** What the built bundle offers skip-unchanged (`bundleGraph`), read after `createBundle`. */
  bundleGraph: (staticDir: string, producer: ArchiveProducer | null) => BundleGraph;
  tmpFile: () => string;
  log: (msg: string) => void;
  sleep?: (ms: number) => Promise<void>;
  /** Updated as the run moves through its steps, so a failure can be reported with the step it failed at. */
  progress?: UploadProgress;
  /** The environment the run reads (default `process.env`), injected so tests don't inherit the CI they run in. */
  env?: NodeJS.ProcessEnv;
}

// `blocked` (paused at the snapshot allowance or billing check) never renders and never advances, so from the poll's
// vantage it is terminal — including it stops a blocked build from polling to the timeout below.
const TERMINAL = new Set(["passed", "changed", "failed", "blocked"]);

const POLL_INTERVAL_MS = 2000;
const MAX_WAIT_MS = 60 * 60 * 1000;

/** Where a signed-in upload landed, and what this run created to get there. */
export function projectLine(project: RegisteredProject): string {
  const name = `${project.team}/${project.slug}`;
  const what = !project.created
    ? `Project ${name}`
    : project.teamCreated
      ? `Created team ${project.team} and project ${name}`
      : `Created project ${name}`;
  return project.url ? `${what}: ${project.url}` : what;
}

/** The first three files, then how many more. */
function fileList(files: string[]): string {
  const more = files.length > 3 ? `, and ${files.length - 3} more` : "";
  return `${files.slice(0, 3).join(", ")}${more}`;
}

/** Why a local `--auto-accept-changes` stops: what it would accept isn't the commit it records. The full sha,
 *  so it reads as a sha wherever it is shown. */
function dirtyRefusal(uncommitted: string[] | null, commitSha: string): string {
  const lead = "--auto-accept-changes needs a clean checkout";
  if (uncommitted === null) return `${lead}, and git couldn't say whether this one is clean`;
  const count = uncommitted.length === 1 ? "1 file differs" : `${uncommitted.length} files differ`;
  return `${lead}: ${count} from commit ${commitSha} (${fileList(uncommitted)})`;
}

export async function runUpload(opts: UploadOptions, deps: UploadDeps): Promise<{ buildId: string; status?: string }> {
  // The story list is no longer read here — the server enumerates it (and the per-story render
  // params) from the uploaded bundle.
  const progress: UploadProgress = deps.progress ?? { stage: "git", producer: null, project: null };
  progress.stage = "git";
  const meta = deps.gitMeta();
  const pr = meta.prNumber ? ` · PR #${meta.prNumber}` : "";
  deps.log(`Commit ${meta.commitSha.slice(0, 7)} on ${meta.branch}${pr}`);
  if (opts.preview) {
    const targets = opts.previewTargets ?? [];
    deps.log(`Preview check - rendering ${targets.length} target(s): ${targets.join(", ")}`);
  }

  // Read before bundling, which can't change the answer: the upload dir is outside the pathspec.
  const env = deps.env ?? process.env;
  const reportsCheckout = !opts.preview && !opts.screenshots;
  const refusesDirty = Boolean(opts.autoAcceptChanges) && !outputMayBePublic(env);
  const uncommitted = reportsCheckout || refusesDirty ? deps.workingTreeChanges(meta.commitSha) : [];
  if (refusesDirty && (uncommitted === null || uncommitted.length > 0)) {
    const review = "Without --auto-accept-changes the build waits for a person to review it.";
    // Not "stash and rerun": the bundle on disk was built from the dirty tree, so it would still upload the edits.
    deps.log(uncommitted === null ? review : `Commit the changes and rerun, or stash them (\`git stash -u\`, which takes untracked files too) and rebuild before rerunning. ${review}`);
    throw new RefusalError(dirtyRefusal(uncommitted, meta.commitSha), null);
  }

  const tgz = deps.tmpFile();
  const bundled = opts.screenshots ? "screenshots" : deps.isStorybook(opts.staticDir) ? "Storybook" : "capture archive";
  deps.log(`Bundling ${bundled}…`);
  progress.stage = "archive";
  await deps.createBundle(opts.staticDir, tgz);

  // Read after createBundle: it finalizes the archive manifest (index.json), which carries the producer.
  const producer = deps.readProducer(opts.staticDir);
  progress.producer = producer;
  const failedTests = deps.failedTestsLine(opts.staticDir);
  if (failedTests) deps.log(failedTests);
  const skipMode = opts.preview ? "render-all" : (opts.skip ?? "default");
  const plan = planSkip(skipMode, opts.screenshots ? null : deps.bundleGraph(opts.staticDir, producer));
  if (plan.notice) deps.log(plan.notice);

  // The checkout's edits that aren't in the commit went into the bundle as surely as the commit did. The
  // server diffs from them, and doesn't record a build made with them as a reference point for skipping.
  // A preview never becomes a reference point and a screenshot upload has no graph to skip with, so
  // neither reports them (a local auto-accept still read them above, to refuse a dirty checkout).
  const uncommittedChanges = reportsCheckout ? uncommitted === null || uncommitted.length > 0 : undefined;
  if (reportsCheckout && uncommitted === null) {
    deps.log("Could not read uncommitted changes from git, so later builds won't skip stories based on this one.");
  } else if (reportsCheckout && uncommitted !== null && uncommitted.length > 0) {
    deps.log(
      `${uncommitted.length} file(s) differ from commit ${meta.commitSha.slice(0, 7)} (${fileList(uncommitted)}): what they affect renders, and later builds won't skip stories based on this one.`,
    );
  }

  // Hash the finalized bundle so the server can skip the rebuild of an already-passed commit when this is
  // a byte-identical re-upload of one it already rendered + accepted (computed after createBundle so the
  // finalized index.json is included). The hash is a pure optimization hint: if hashing somehow fails,
  // omit it and upload normally (the server just won't consider the skip) rather than failing the upload
  // over an optimization. This is why the wire field is optional. `--render-all` sends none, so it renders
  // even a commit that already passed. The server also reads a missing hash as `--render-all` (it then
  // shows no "no dependency graph" hint), so every other upload keeps sending one.
  let bundleContentHash: string | undefined;
  if (opts.skip !== "render-all") {
    try {
      bundleContentHash = await deps.bundleContentHash(tgz);
    } catch (e) {
      deps.log(`Could not hash the bundle (${e instanceof Error ? e.message : String(e)}); uploading without the rebuild-skip hint.`);
    }
  }

  // Before register: its read of the PR can make GitHub remake the PR's test merge on the base's current tip.
  const forkRun = meta.forkRun && !opts.preview ? await deps.forkRunMerge(meta.forkRun) : null;

  deps.log("Registering build…");
  progress.stage = "register";
  // A preview never becomes a push's record of the branch.
  const push = opts.preview ? undefined : meta.push;
  const reg = await deps.client.register({
    commitSha: meta.commitSha,
    branch: meta.branch,
    prNumber: meta.prNumber,
    parentShas: meta.parentShas,
    prHeadSha: meta.prHeadSha ?? undefined,
    autoAcceptChanges: opts.autoAcceptChanges ?? false,
    onlyChanged: plan.onlyChanged,
    uncommittedChanges,
    // Preview check: the agent's targets replace the graph closure server-side (empty/absent on a
    // normal upload). Sent only when this is a preview run so the body stays the normal contract otherwise.
    preview: opts.preview ?? false,
    previewTargets: opts.preview ? (opts.previewTargets ?? []) : undefined,
    repoFullName: meta.repoFullName || undefined,
    repoHost: meta.repoFullName ? meta.repoHost : undefined,
    upstreamRepoFullName: meta.upstreamRepoFullName,
    detectedDefaultBranch: meta.detectedDefaultBranch,
    project: opts.project,
    confirmNew: opts.confirmNew,
    captureShape: opts.captureShape,
    sdkName: producer?.name,
    sdkVersion: producer?.version,
    bundleContentHash,
    ci: outputMayBePublic(env),
    push,
    // A preview renders the agent's uncommitted edits, not the commit's author's work.
    author: opts.preview ? undefined : meta.author,
    ciActor: meta.ciActor,
    prAuthor: meta.prAuthor,
  });

  // The server skipped the rebuild of an already-passed commit: this exact commit already has a green
  // check + a dashboard build from the prior run, so there is nothing to upload, mark, or poll. Print and
  // exit clean (status `passed`). A build only reaches here on a byte-identical re-upload of a
  // fully-accepted build at the same commit; the dashboard's Re-run button forces a fresh capture.
  if (reg.outcome === "skipped") {
    progress.stage = "done";
    for (const line of formatOpenComments(reg.openComments)) deps.log(line);
    const buildUrl = opts.appUrl ? `${opts.appUrl.replace(/\/$/, "")}/builds/${reg.buildId}` : reg.buildId;
    deps.log(`Skipping rebuild of already-passed build #${reg.buildNumber} (same commit, nothing changed): ${buildUrl}`);
    return { buildId: reg.buildId, status: "passed" };
  }
  const { buildId, uploadUrl, baselineCommits, fetchHistory, deltaBases, warnings, project } = reg;
  if (project) {
    progress.project = `${project.team}/${project.slug}`;
    deps.log(projectLine(project));
  }
  // Advisory, non-blocking — e.g. the GitHub App isn't installed on the repo. Print loudly so the
  // "it did nothing on my PR" case is explained right in the CI log; never affects the exit code.
  for (const w of warnings) deps.log(`⚠ ${w}`);
  // Printed before anything renders, so an agent starting work on the branch reads its open notes first.
  for (const line of formatOpenComments(reg.openComments)) deps.log(line);

  // Which candidate baselines this commit contains, so a branch behind the default branch doesn't inherit
  // the default branch's drifted baseline. `ancestorShas` stays empty for a shallow checkout (the server then
  // resolves the legacy way, and CI should use fetch-depth: 0); a history fetched for it is sent apart.
  const history = await deps.history({
    offered: baselineCommits,
    commit: meta.commitSha,
    fetchHistory,
    pushBefore: push && push.forced === null ? push.before : null,
    forkRun,
  });
  const { ancestorShas } = history;
  if (baselineCommits.length > 0) {
    deps.log(`Confirmed ${ancestorShas.length} / ${baselineCommits.length} baseline commits in git ancestry`);
  }

  // Skip-unchanged: for an upload that asked to skip and carries a graph, diff the base commits the server
  // named against this build's commit and the working tree with local git, and send the file lists with
  // the upload. `UIVERIFY_NO_DELTA=1` sends none, and then nothing is carried from an earlier commit. Never
  // fails the upload — `deltaFor` turns every git error into a truncated entry.
  let changedFiles: Record<string, ClientDeltaEntry> | undefined;
  if (plan.onlyChanged && (deltaBases.length > 0 || uncommittedChanges === true)) {
    if (process.env.UIVERIFY_NO_DELTA === "1") {
      deps.log("Skipping changed-file delta (UIVERIFY_NO_DELTA=1): nothing will be carried from earlier commits");
    } else {
      changedFiles = deps.deltaFor(deltaBases, meta.commitSha, uncommitted);
      const entries = deltaBases.flatMap((b) => changedFiles?.[b] ?? []);
      const fetched = entries.filter((e) => e.fetched).length;
      const unreadable = entries.filter((e) => e.truncated).length;
      deps.log(`Diffed HEAD against ${entries.length} baseline commit(s) (${fetched} fetched, ${unreadable} unreadable)`);
    }
  }

  deps.log(`Registered build ${buildId} — uploading bundle…`);
  progress.stage = "upload";
  await deps.client.upload(uploadUrl, tgz);
  const body = fitUploadedBody({
    ancestorShas,
    ...(changedFiles ? { changedFiles } : {}),
    ...(history.history ? { history: history.history } : {}),
    ...(history.historyRead ? { historyRead: history.historyRead } : {}),
    ...(history.pushForced !== undefined ? { push: { forced: history.pushForced } } : {}),
  });
  for (const line of historyLines(body, history)) deps.log(line);
  await deps.client.markUploaded(buildId, body);
  progress.stage = "done";
  const buildUrl = opts.appUrl ? `${opts.appUrl.replace(/\/$/, "")}/builds/${buildId}` : buildId;
  deps.log(`Build uploaded: ${buildUrl}`);

  deps.log(`Waiting for build ${buildId} to render and diff…`);
  // This step already blocks until the verdict (its exit code is the result), so an agent that opened the
  // PR need only wait on this job — not invent a `gh pr checks … | jq` poll. Hand it the canonical
  // watch command once, up front, where it's visible while the build is still rendering.
  if (opts.watchHint) {
    deps.log(`This check blocks until the verdict — its exit code is the result.`);
    deps.log(`Watching from your terminal or coding agent? Run: ${opts.watchHint}`);
  }
  const sleep = deps.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));
  let lastProcessed = -1;
  for (let i = 0; i < MAX_WAIT_MS / POLL_INTERVAL_MS; i++) {
    const s = await deps.client.getStatus(buildId);
    // Stream a "Rendered X / N" line, but only when the count advances — so a slow
    // 2s poll on a large build doesn't spam an identical line into the CI log every tick.
    if (s.total > 0 && s.processed !== lastProcessed) {
      lastProcessed = s.processed;
      deps.log(`Rendered ${s.processed} / ${s.total}…`);
    }
    if (TERMINAL.has(s.status)) {
      // A blocked build rendered nothing, so its 0/0 counts would read as a misleading "all clear" —
      // say why it stopped and point at the dashboard instead.
      if (s.status === "blocked") {
        for (const line of blockedLines(buildId, s.blocked?.message ?? null)) deps.log(line);
        deps.log(`Review: ${buildUrl}`);
        return { buildId, status: s.status };
      }
      const detail = s.total > 0 ? ` — ${s.changed} changed, ${s.failed} failed of ${s.total}` : "";
      deps.log(`Build ${buildId} finished: ${s.status}${detail}`);
      if (s.status === "failed" && s.failureReason) deps.log(`Reason: ${s.failureReason}`);
      // On a red verdict, print the per-story summary AND the agent MCP handoff so an agent reading the
      // CI log sees what changed and exactly how to resolve it. UI Verify's PR check is a bare commit
      // status now (no body), so this log is the agent's only recipe. `passed` prints nothing;
      // `summary` is absent on an older server, so this no-ops there. Exit code is unchanged.
      if (s.summary && (s.status === "changed" || s.status === "failed")) {
        const signedIn = opts.signedIn ?? false;
        const agent = opts.appUrl
          ? {
              mcpUrl: `${opts.appUrl.replace(/\/$/, "")}${signedIn ? "/mcp" : "/api/mcp"}`,
              signedIn,
              selector: agentSelector(meta, buildId, opts.preview ?? false, signedIn ? project?.id : undefined),
            }
          : undefined;
        for (const line of formatVerdictSummary(s.summary, buildUrl, agent)) deps.log(line);
      }
      // Again at the end, where an agent reading the log's tail sees it: the first one is minutes of
      // progress lines up. Not after a build that failed as a whole, whose reason is the thing to fix.
      const failedAsWhole = s.status === "failed" && Boolean(s.failureReason);
      if (plan.notice && !failedAsWhole) deps.log(plan.notice);
      return { buildId, status: s.status };
    }
    await sleep(POLL_INTERVAL_MS);
  }
  throw new Error(`timed out waiting for build ${buildId}`);
}

/** What the log says about the history read beyond the confirmed count, which is what today's resolver uses. */
export function historyLines(body: UploadedBody, outcome: HistoryOutcome): string[] {
  const sent = body.history;
  if (!sent) return [];
  if ("unavailable" in sent) {
    const advice = outcome.shallow ? " Set `fetch-depth: 0` on your checkout so baselines follow your branch's commits." : "";
    return [`Couldn't record this build's git history for baseline matching (${sent.unavailable}).${advice}`];
  }
  if (outcome.runBase && "missed" in outcome.runBase) {
    return [
      `Couldn't tell which base this fork pull request's capture was built on (${outcome.runBase.missed}), so its baselines are picked from its head's history`,
    ];
  }
  if (outcome.runBase && outcome.fetchedCommits !== undefined) {
    return [`Recorded ${outcome.fetchedCommits} commits of git history for baseline matching, with the base this fork pull request's capture was built on`];
  }
  if (outcome.fetchedCommits === undefined) return [];
  const how = sent.truncated ? "fetched the newest part into a temporary repository" : "fetched into a temporary repository";
  return [`Recorded ${outcome.fetchedCommits} commits of git history for baseline matching (shallow checkout: ${how})`];
}

/** What to print for a blocked build. The server's `message` is already worded for the user and ends by
 *  telling an agent not to retry and to tell the user; an older server sends none, so the fallback says that
 *  last part itself. */
export function blockedLines(buildId: string, message: string | null): string[] {
  if (message === null) {
    return [
      `Build ${buildId} blocked: UI Verify paused it at the team's snapshot allowance or billing check before rendering anything.`,
      "Retrying this build won't help until the block is lifted. Please tell the user.",
    ];
  }
  return [`Build ${buildId} blocked.`, ...message.split("\n")];
}

/** The MCP selector that addresses this build - its PR if it has one, else its commit. A preview build is
 *  addressable only by its id: the server resolves a PR or commit to the CI build, never a preview one. A
 *  browser-login MCP session isn't tied to one project, so a signed-in upload's selector names it. */
function agentSelector(meta: GitMeta, buildId: string, preview: boolean, projectId: string | undefined): string {
  if (preview) return `{ "buildId": "${buildId}" }`;
  const project = projectId ? `"projectId": "${projectId}", ` : "";
  return meta.prNumber !== null
    ? `{ ${project}"prNumber": ${meta.prNumber} }`
    : `{ ${project}"commitSha": "${meta.commitSha}" }`;
}

export function defaultTmpFile(): string {
  return path.join(os.tmpdir(), `uiverify-bundle-${process.pid}-${Date.now()}.tgz`);
}
