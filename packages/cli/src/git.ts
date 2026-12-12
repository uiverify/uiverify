import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { CommitAuthor, GitHubAccount, PushFacts } from "./client";
import { localPushForced, pushFactsFromCi } from "./push";
import { RefusalError } from "./refusal";

/**
 * Git metadata for a build. The parsing helpers are pure (unit-tested); `collectGitMeta` runs git +
 * reads CI env. Env overrides win so CI can supply the true PR head branch / number, which a
 * detached-HEAD checkout doesn't know.
 */
export interface GitMeta {
  commitSha: string;
  branch: string;
  prNumber: number | null;
  parentShas: string[];
  /** The repo's full name — `owner/repo` (GitHub) or `workspace/repo_slug` (Bitbucket) — learned from
   *  CI env or the git remote. The remote parse works for any host; `repoHost` says which. Empty only when it
   *  can't be determined (no remote) — the server keeps whatever it already had. */
  repoFullName: string;
  /** The git host `repoFullName` came from (`github.com`, `gitlab.com`, ...), taken from the same source as the
   *  name. `null` when it can't be told. The server decides whether to treat the repo as GitHub's. */
  repoHost: string | null;
  /** The PR head commit the checked-out tree was built from, when it can be proven (see
   *  {@link prHeadShaFromCi}); the server posts the PR's check there. Null otherwise. */
  prHeadSha: string | null;
  /** The facts of the CI push this build is the tip of, when CI env proves them (`pushFactsFromCi`). */
  push?: PushFacts;
  /** The fork pull request run whose capture this `workflow_run` upload carries (`forkRunFromCi`). */
  forkRun?: ForkRunFacts;
  /** `owner/repo` of the `upstream` remote, when the checkout has one (a fork's checkout names the repo it
   *  forked from there). Only the remote, never CI env: the server tries it for a login upload when
   *  `repoFullName` matches no project. */
  upstreamRepoFullName?: string;
  /** {@link commitAuthorFromGit} */
  author?: CommitAuthor;
  /** {@link ciActorFromEnv} */
  ciActor?: GitHubAccount;
  /** {@link prAuthorFromCi} */
  prAuthor?: GitHubAccount;
  /** {@link detectDefaultBranch} */
  detectedDefaultBranch?: string;
}

/** The environment of every git command run in the customer's checkout. On a partial clone git would
 *  otherwise fetch a missing object on demand, writing a pack into their `.git` (and spending the network). */
export function checkoutGitEnv(): NodeJS.ProcessEnv {
  return { ...process.env, GIT_NO_LAZY_FETCH: "1" };
}

function git(args: string[], cwd: string): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", env: checkoutGitEnv() }).trim();
}

/** The repository's top-level directory, or null outside a git checkout. Quiet: git's own error never
 *  reaches the user's output. */
export function repoRoot(cwd: string): string | null {
  try {
    return execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env: checkoutGitEnv() }).trim();
  } catch {
    return null;
  }
}

/** Like {@link gitOrNull}, but git's own error never reaches the user's output: for a read that is expected to
 *  fail on some checkouts, such as an object a shallow clone doesn't have. */
function gitQuietOrNull(args: string[], cwd: string): string | null {
  try {
    return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env: checkoutGitEnv() });
  } catch {
    return null;
  }
}

/** Run git, swallowing a non-zero exit (e.g. no `origin` remote) into null instead of throwing. */
function gitOrNull(args: string[], cwd: string): string | null {
  try {
    return git(args, cwd);
  } catch {
    return null;
  }
}

/** Parents from `git log -1 --format=%P` ("sha1 sha2" for a merge). */
export function parseParents(raw: string): string[] {
  return raw.split(/\s+/).filter(Boolean);
}

/** Why no branch could be named: nothing names one (`host-none` on a host whose `/docs` section says how it names
 *  its branch);
 *  a host names a branch but at another commit; the build is a tag build, which no branch value is safe for; or it
 *  is a host's PR/MR build, which needs `BRANCH` and `PR_NUMBER` together (`BRANCH` alone would register its merge
 *  tree as a branch build). */
export type BranchRefusal = "none" | "host-none" | "mismatch" | "tag" | ChangeRequestRefusal;
type ChangeRequestRefusal = "gitlab-mr" | "jenkins-change" | "buildkite-pr";

/** What `branchFor` reads from the checkout. */
export interface BranchGit {
  /** The attached local branch, null on a detached HEAD. */
  attached: string | null;
  /** The checked-out commit (`git rev-parse HEAD`). */
  head: string | null;
}

/** A CI host's own branch variable, read only on that host (`marker`) and only when the host shows the branch's
 *  commit is the checked-out one, so a job that built other code than its branch names never registers on it. */
interface CiBranchSource {
  marker: string;
  /** Whether a "none" refusal on this host links its `/docs` section. */
  documented?: boolean;
  /** Absent on a host whose branch variable the CLI doesn't read here, which still needs its tag builds told apart. */
  branch?: (env: NodeJS.ProcessEnv, git: BranchGit) => CiBranch;
  /** A tag build: its variables name no branch. */
  tag: (env: NodeJS.ProcessEnv) => boolean;
  /** The host's PR/MR build, which the CLI reads no PR number for. */
  changeRequest?: { refusal: ChangeRequestRefusal; test: (env: NodeJS.ProcessEnv) => boolean };
}

/** A host row's answer: its branch, `"mismatch"` when it names a branch at a full sha other than the checkout, or
 *  undefined when it names none. */
type CiBranch = { branch: string } | "mismatch" | undefined;

/** `branch` when the host's commit variable names the checkout. A missing or short value is no answer; `unresolved`
 *  is a value the host sets before it resolves the ref, accepted without comparing. */
function atCommit(branch: string | undefined, commit: string | undefined, head: string | null, unresolved?: string): CiBranch {
  const name = named(branch);
  if (!name || commit === undefined) return undefined;
  if (commit === unresolved || (FULL_SHA.test(commit) && commit === head)) return { branch: name };
  return FULL_SHA.test(commit) && head !== null ? "mismatch" : undefined;
}

/** The job name Jenkins' branch-api gives a multibranch branch job (`NameEncoder.encode`). */
export function jenkinsJobName(branch: string): string {
  if (branch === "") return "%00";
  if (branch === ".") return "%2E";
  if (branch === "..") return "%2E.";
  return branch.replace(/[#%/?[\]\\]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

const CI_BRANCH_SOURCES: readonly CiBranchSource[] = [
  {
    marker: "GITHUB_ACTIONS",
    branch: (env, git) => atCommit(env.GITHUB_REF?.match(/^refs\/heads\/(.+)$/)?.[1], env.GITHUB_SHA, git.head),
    tag: (env) => Boolean(env.GITHUB_REF?.startsWith("refs/tags/")),
  },
  {
    marker: "GITLAB_CI",
    documented: true,
    branch: (env, git) => atCommit(env.CI_COMMIT_REF_NAME, env.CI_COMMIT_SHA, git.head),
    tag: (env) => Boolean(env.CI_COMMIT_TAG),
    changeRequest: { refusal: "gitlab-mr", test: (env) => Boolean(env.CI_MERGE_REQUEST_IID) },
  },
  {
    marker: "JENKINS_URL",
    documented: true,
    // A multibranch job's own `BRANCH_NAME`, not the git plugin's `GIT_BRANCH`, which describes what the plugin
    // checked out (`origin/`-prefixed, `detached`, or the target of a "Merge before build"). Any job can carry a
    // `BRANCH_NAME` build parameter; only a multibranch branch job is named after its branch.
    branch: (env, git) =>
      env.BRANCH_NAME !== undefined && env.JOB_BASE_NAME === jenkinsJobName(env.BRANCH_NAME)
        ? atCommit(env.BRANCH_NAME, env.GIT_COMMIT, git.head)
        : undefined,
    tag: (env) => Boolean(env.TAG_NAME),
    changeRequest: { refusal: "jenkins-change", test: (env) => Boolean(env.CHANGE_ID) },
  },
  {
    marker: "BUILDKITE",
    documented: true,
    branch: (env, git) => atCommit(env.BUILDKITE_BRANCH, env.BUILDKITE_COMMIT, git.head, "HEAD"),
    tag: (env) => Boolean(env.BUILDKITE_TAG),
    changeRequest: {
      refusal: "buildkite-pr",
      test: (env) => Boolean(env.BUILDKITE_PULL_REQUEST) && env.BUILDKITE_PULL_REQUEST !== "false",
    },
  },
  // Their tag builds name no branch, and the "none" line's "set BRANCH" would invite `BRANCH=main` on a release
  // pipeline that auto-accepts.
  { marker: "BITBUCKET_BUILD_NUMBER", tag: (env) => Boolean(env.BITBUCKET_TAG) },
  { marker: "CIRCLECI", tag: (env) => Boolean(env.CIRCLE_TAG) },
];

/** Which refusal wins when several rows stop: the one whose fix is most specific. */
const REFUSAL_RANK: Record<BranchRefusal, number> = {
  none: 0,
  "host-none": 0,
  mismatch: 1,
  tag: 2,
  "gitlab-mr": 3,
  "jenkins-change": 3,
  "buildkite-pr": 3,
};

/** A branch name worth registering: the literal `HEAD` (what `git rev-parse --abbrev-ref HEAD` prints when detached)
 *  is no answer. */
function named(value: string | null | undefined): string | null {
  return value && value !== "HEAD" ? value : null;
}

/**
 * The branch a build registers on. First answer wins: an explicit `BRANCH`, the PR head branch GitHub Actions
 * (`GITHUB_HEAD_REF`) or Bitbucket Pipelines (`BITBUCKET_BRANCH`) exposes, the attached local branch, and only on
 * a detached checkout each CI host's own branch variable ({@link CI_BRANCH_SOURCES}). Never `HEAD`.
 */
export function branchFor(
  env: NodeJS.ProcessEnv,
  git: BranchGit,
): { branch: string } | { refused: BranchRefusal } {
  const direct = named(env.BRANCH) ?? named(env.GITHUB_HEAD_REF) ?? named(env.BITBUCKET_BRANCH) ?? named(git.attached);
  if (direct) return { branch: direct };
  let refused: BranchRefusal = "none";
  const stop = (reason: BranchRefusal) => {
    if (REFUSAL_RANK[reason] > REFUSAL_RANK[refused]) refused = reason;
  };
  for (const source of CI_BRANCH_SOURCES) {
    if (!env[source.marker]) continue;
    if (source.documented && refused === "none") refused = "host-none";
    if (source.changeRequest?.test(env)) {
      stop(source.changeRequest.refusal);
      continue;
    }
    if (source.tag(env)) {
      stop("tag");
      continue;
    }
    const answer = source.branch?.(env, git);
    if (answer === "mismatch") stop("mismatch");
    else if (answer) return answer;
  }
  return { refused };
}

const CHANGE_REQUEST_BUILD: Record<ChangeRequestRefusal, string> = {
  "gitlab-mr": "GitLab merge request",
  "jenkins-change": "Jenkins change request",
  "buildkite-pr": "Buildkite pull request",
};

const HOST_PR_RECIPES_URL = "https://uiverify.ai/docs/cli-reference#pull-request-builds-on-gitlab-jenkins-and-buildkite";
const OUTSIDE_ACTIONS_URL = "https://uiverify.ai/docs/cli-reference#how-do-i-run-uiverify-outside-github-actions";

/** The line a run that can't name its branch stops with. */
export function branchRefusalMessage(refused: BranchRefusal): string {
  const lead = "can't tell which branch this build is for";
  if (refused === "none" || refused === "host-none") {
    const line = `${lead}: the checkout is a detached HEAD and nothing names a branch. Check out a branch, or set BRANCH to the branch name (and PR_NUMBER for a pull request build).`;
    return refused === "none" ? line : `${line} See ${OUTSIDE_ACTIONS_URL}`;
  }
  // Copying the host's branch into BRANCH would register this other commit on it.
  if (refused === "mismatch") {
    return `${lead}: the CI names a branch, but the checkout is a different commit. Set BRANCH to the branch this commit belongs to (and PR_NUMBER for a pull request build).`;
  }
  // A guessed `BRANCH=main` with --auto-accept-changes still on would write main's baseline from a tag commit.
  if (refused === "tag") {
    return `${lead}: this is a tag build. Skip the upload on tag builds, or set BRANCH to the branch the tag was cut from and drop --auto-accept-changes.`;
  }
  return `${lead}: this is a ${CHANGE_REQUEST_BUILD[refused]} build. Set BRANCH and PR_NUMBER from its variables: ${HOST_PR_RECIPES_URL}`;
}

/**
 * PR number from an explicit `PR_NUMBER` override, else the host's PR-pipeline env: GitHub Actions'
 * ref (`refs/pull/<n>/merge`) or Bitbucket Pipelines' `BITBUCKET_PR_ID`. `null` off a PR (both are
 * only set on PR-triggered runs), so the build posts against a branch, not a PR.
 */
export function prNumberFromEnv(env: NodeJS.ProcessEnv): number | null {
  const explicit = env.PR_NUMBER;
  if (explicit) {
    const n = Number(explicit);
    return Number.isFinite(n) ? n : null;
  }
  const gh = (env.GITHUB_REF ?? "").match(/^refs\/pull\/(\d+)\//);
  if (gh) return Number(gh[1]);
  if (env.BITBUCKET_PR_ID) {
    const n = Number(env.BITBUCKET_PR_ID);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/**
 * The command to watch this PR's checks to completion — what an agent that opened the PR should run
 * instead of hand-rolling a `gh pr checks … | jq` poll. GitHub Actions only (`gh pr checks --watch` is a
 * GitHub CLI feature) and only on a PR-triggered run; `null` otherwise, so the caller prints nothing when
 * there's no PR to watch. `--watch` blocks until every check is terminal and exits non-zero if any failed.
 */
export function ciWatchCommand(env: NodeJS.ProcessEnv): string | null {
  if (env.GITHUB_ACTIONS !== "true") return null;
  const pr = prNumberFromEnv(env);
  return pr !== null ? `gh pr checks ${pr} --watch` : null;
}

/**
 * Extract `owner/repo` from a git remote URL. Handles the SSH (`git@github.com:owner/repo.git`),
 * HTTPS (`https://github.com/owner/repo.git`), and `ssh://` forms — the host/port/scheme are dropped
 * and the last two path segments win. Returns null when there aren't two segments to take.
 */
export function parseRepoFromRemote(remoteUrl: string): string | null {
  const cleaned = remoteUrl.trim().replace(/\.git$/, "").replace(/\/+$/, "");
  if (!cleaned) return null;
  const parts = cleaned.replace(/:/g, "/").split("/").filter(Boolean);
  if (parts.length < 2) return null;
  const [owner, repo] = parts.slice(-2);
  return owner && repo ? `${owner}/${repo}` : null;
}

/** The repo full name, preferring an explicit override, then each host's CI env (GitHub Actions
 *  `GITHUB_REPOSITORY`, Bitbucket Pipelines `BITBUCKET_REPO_FULL_NAME`), then the git remote. */
export function repoFullNameFromEnv(env: NodeJS.ProcessEnv, remoteUrl: string | null): string {
  return repoFromCiEnv(env) || (remoteUrl && parseRepoFromRemote(remoteUrl)) || "";
}

function repoFromCiEnv(env: NodeJS.ProcessEnv): string | undefined {
  return env.UIVERIFY_REPO || env.GITHUB_REPOSITORY || env.BITBUCKET_REPO_FULL_NAME || undefined;
}

const SSH_PROTOCOLS = new Set(["ssh:", "git+ssh:", "ssh+git:"]);
const GITHUB_SSH_HOSTS = new Set(["github.com", "ssh.github.com"]);

function bareHost(host: string): string | null {
  const cleaned = host.trim().toLowerCase().replace(/^\[(.*)\]$/, "$1").replace(/\.$/, "");
  return cleaned || null;
}

/**
 * The hostname of a git remote URL, never anything else of it: the userinfo (`https://user:token@host/...`), port
 * and path stay on the machine. Handles the URL forms and scp-like ssh (`git@host:owner/repo`); a local path or
 * `file://` URL names no host (`null`). An ssh remote's host may be an alias from `~/.ssh/config`, so
 * `resolveSshAlias` maps it to the real one, and isn't asked about GitHub's own ssh hosts.
 */
export function parseHostFromRemote(remoteUrl: string, resolveSshAlias: (host: string) => string = (h) => h): string | null {
  const url = remoteUrl.trim();
  const viaSsh = (host: string): string | null => {
    const bare = bareHost(host);
    return bare === null || GITHUB_SSH_HOSTS.has(bare) ? bare : bareHost(resolveSshAlias(bare));
  };
  if (url.includes("://")) {
    try {
      const parsed = new URL(url);
      if (parsed.protocol === "file:") return null;
      return SSH_PROTOCOLS.has(parsed.protocol) ? viaSsh(parsed.hostname) : bareHost(parsed.hostname);
    } catch {
      return null;
    }
  }
  const scp = /^(?:[^@/:]*@)?([^@/:]+):/.exec(url);
  // A single letter before the colon is a Windows drive (`C:\repo`), not a host.
  return scp?.[1] && scp[1].length > 1 ? viaSsh(scp[1]) : null;
}

/** The host an `~/.ssh/config` alias really connects to (`ssh -G`'s `hostname`), or `host` itself when `ssh` is
 *  missing, fails, or takes over a second. */
export function resolveSshHostAlias(host: string): string {
  if (host.startsWith("-")) return host;
  try {
    const out = execFileSync("ssh", ["-G", "--", host], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 1000 });
    return /^hostname (\S+)/m.exec(out)?.[1] ?? host;
  } catch {
    return host;
  }
}

/** The host CI env or the remote says `repoFullName` is on: GitHub Actions names its server, Bitbucket Pipelines is
 *  Bitbucket Cloud, and an explicit `UIVERIFY_REPO` has no host of its own, so it takes the `origin` remote's when
 *  that remote names the same repo. */
function repoHostOf(
  env: NodeJS.ProcessEnv,
  repoFullName: string,
  originUrl: string | null,
  resolveSshAlias: (host: string) => string,
): string | null {
  if (!repoFullName) return null;
  const fromOrigin = () => (originUrl ? parseHostFromRemote(originUrl, resolveSshAlias) : null);
  if (env.UIVERIFY_REPO) return sameRepo(parseRepoFromRemote(originUrl ?? ""), repoFullName) ? fromOrigin() : null;
  if (env.GITHUB_REPOSITORY) {
    try {
      return env.GITHUB_SERVER_URL ? bareHost(new URL(env.GITHUB_SERVER_URL).hostname) : "github.com";
    } catch {
      return null;
    }
  }
  if (env.BITBUCKET_REPO_FULL_NAME) return "bitbucket.org";
  return fromOrigin();
}

/** Whether two `owner/repo` names mean one repository, compared as the server compares them. */
function sameRepo(name: string | null, repoFullName: string): boolean {
  return name?.toLowerCase() === repoFullName.toLowerCase();
}

export type RemoteRepos = Pick<GitMeta, "repoFullName" | "upstreamRepoFullName">;

/** The repository, its host and its `upstream`, as register names them. `readGit` runs one git command, null on
 *  any failure; `origin` isn't asked when GitHub Actions or Bitbucket CI env already names the repository (an
 *  explicit `UIVERIFY_REPO` still reads it, for the host). `originIsRepo`: `origin` was read and is that
 *  repository. */
export function remoteRepos(
  env: NodeJS.ProcessEnv,
  readGit: (args: string[]) => string | null,
  resolveSshAlias: (host: string) => string = (h) => h,
): RemoteRepos & Pick<GitMeta, "repoHost"> & { originIsRepo: boolean } {
  const ciNamesRepo = Boolean(env.GITHUB_REPOSITORY || env.BITBUCKET_REPO_FULL_NAME);
  const originUrl = ciNamesRepo && !env.UIVERIFY_REPO ? null : readGit(["remote", "get-url", "origin"]);
  const repoFullName = repoFullNameFromEnv(env, originUrl);
  return {
    repoFullName,
    repoHost: repoHostOf(env, repoFullName, originUrl, resolveSshAlias),
    originIsRepo: sameRepo(parseRepoFromRemote(originUrl ?? ""), repoFullName),
    // `config --get` exits 1 silently when there is no such remote, where `remote get-url` prints an error.
    upstreamRepoFullName: parseRepoFromRemote(readGit(["config", "--get", "remote.upstream.url"]) ?? "") ?? undefined,
  };
}

/** A git read that must not hold up the run: quiet, cut off after 1 s, null on any failure. */
function gitBoundedOrNull(args: string[], cwd: string): string | null {
  try {
    return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 1000, env: checkoutGitEnv() }).trim();
  } catch {
    return null;
  }
}

/** {@link remoteRepos} for a failure report, on the way to an exit: git's output never reaches the user, each
 *  call is cut off after 1 s, and nothing throws. The report names no host (the server only looks a project up). */
export function reportRemoteRepos(cwd: string, env: NodeJS.ProcessEnv): RemoteRepos {
  const { repoFullName, upstreamRepoFullName } = remoteRepos(env, (args) => gitBoundedOrNull(args, cwd));
  return { repoFullName, upstreamRepoFullName };
}

function usableBranch(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const name = value.trim();
  return name && name !== "HEAD" && name.length <= 255 && !/[\s\p{Cc}]/u.test(name) ? name : null;
}

/** Each CI host's name for a repository and that repository's default branch, read only on that host. */
function ciDefaultBranches(env: NodeJS.ProcessEnv, readEvent: () => unknown): [repo: string | null, branch: unknown][] {
  const found: [string | null, unknown][] = [];
  if (env.GITHUB_ACTIONS === "true") {
    const event = readEvent();
    const repository = isRecord(event) ? event.repository : null;
    if (isRecord(repository) && typeof repository.full_name === "string") found.push([repository.full_name, repository.default_branch]);
  }
  if (env.GITLAB_CI) found.push([parseRepoFromRemote(env.CI_PROJECT_URL ?? ""), env.CI_DEFAULT_BRANCH]);
  if (env.BUILDKITE) found.push([parseRepoFromRemote(env.BUILDKITE_REPO ?? ""), env.BUILDKITE_PIPELINE_DEFAULT_BRANCH]);
  return found;
}

/**
 * The default branch of the repository register names (`repoFullName`): the CI host's, else what the clone recorded
 * in `origin/HEAD` when `origin` is that repository. Null when neither says, or on any error; never guessed.
 */
export function detectDefaultBranch(
  env: NodeJS.ProcessEnv,
  readEvent: () => unknown,
  readGit: (args: string[]) => string | null,
  { repoFullName, originIsRepo }: { repoFullName: string; originIsRepo: boolean },
): string | null {
  if (!repoFullName) return null;
  try {
    for (const [repo, branch] of ciDefaultBranches(env, readEvent)) {
      const name = sameRepo(repo, repoFullName) ? usableBranch(branch) : null;
      if (name) return name;
    }
    if (!originIsRepo) return null;
    // The full ref, not `--short`: a branch name may hold slashes.
    const prefix = "refs/remotes/origin/";
    const ref = readGit(["symbolic-ref", "--quiet", `${prefix}HEAD`]);
    return ref?.startsWith(prefix) ? usableBranch(ref.slice(prefix.length)) : null;
  } catch {
    return null;
  }
}

export function isShallowRepo(cwd: string): boolean {
  return gitOrNull(["rev-parse", "--is-shallow-repository"], cwd) === "true";
}

/** The parents a commit object lists (`git cat-file -p` output), which a depth-1 checkout still has where
 *  `git log --format=%P` shows none. */
export function parseCommitParents(commitObject: string): string[] {
  const header = commitObject.split("\n\n", 1)[0] ?? "";
  return header
    .split("\n")
    .map((line) => /^parent ([0-9a-f]{40,64})$/.exec(line)?.[1])
    .filter((sha): sha is string => sha !== undefined);
}

/** The `author` line of a commit object (`git cat-file commit` output). Null when it names no email. */
export function parseCommitAuthor(commitObject: string): CommitAuthor | null {
  const header = commitObject.split("\n\n", 1)[0] ?? "";
  for (const line of header.split("\n")) {
    const match = /^author (.*)<([^<>]*)> -?\d+ [+-]\d{4}$/.exec(line);
    if (!match) continue;
    const email = (match[2] ?? "").trim();
    return email ? { name: (match[1] ?? "").trim(), email } : null;
  }
  return null;
}

/** One base commit's changed-file delta against the head, as sent on the uploaded call. A
 *  `truncated` entry means "I could not read this base" (never "nothing changed") and carries a reason. */
export interface ClientDeltaEntry {
  files: string[];
  truncated: boolean;
  reason?: DeltaReason;
  /** The base was absent locally and fetched by SHA. */
  fetched?: boolean;
}

type DeltaReason = "not-fetched" | "fetch-failed" | "head-missing" | "git-error" | "budget" | "cap";

const DELTA_STEP_BUDGET_MS = 60_000;
const DELTA_CALL_TIMEOUT_MS = 20_000;
const DELTA_MAX_FETCHES = 4;
const DELTA_MAX_PATHS_PER_BASE = 10_000;
const DELTA_MAX_PATH_LEN = 4_096;
const DELTA_MAX_TOTAL_BYTES = 1_048_576; // 1 MiB — keep the request body small
// Above DELTA_MAX_TOTAL_BYTES so a genuinely huge delta overflows into the `cap` branch below rather
// than surfacing as Node's ENOBUFS (which would be filed under `git-error`, the undiagnosable bucket).
const DELTA_MAXBUFFER = 64 * 1024 * 1024;

/** Run git for the delta step: never prompt (fail fast on a missing credential), never lazy-fetch trees
 *  from a promisor remote (that network I/O would burn the step budget), bounded output. Returns null on
 *  any non-zero exit / timeout so the caller classifies it. */
function gitDeltaOrNull(args: string[], cwd: string, timeoutMs: number): string | null {
  try {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      timeout: Math.max(1, timeoutMs),
      maxBuffer: DELTA_MAXBUFFER,
      env: { ...checkoutGitEnv(), GIT_TERMINAL_PROMPT: "0" },
    });
  } catch {
    return null;
  }
}

/** Whether this runs in CI. `CI` covers most hosts; Azure Pipelines, Jenkins and TeamCity don't set it by
 *  default. */
export function isCi(env: NodeJS.ProcessEnv): boolean {
  return Boolean(env.CI || env.TF_BUILD || env.JENKINS_URL || env.TEAMCITY_VERSION);
}

/** Whether this run's output may end up in a log other people can read. Broader than {@link isCi}, which
 *  decides what counts as an uncommitted change and must not move: it adds the hosts that set their own
 *  variable, and deliberately has no container check, since devcontainers, Codespaces and cloud agent
 *  sandboxes are the edit loop that should see review comments. */
export function outputMayBePublic(env: NodeJS.ProcessEnv): boolean {
  return (
    isCi(env) ||
    Boolean(
      env.GITHUB_ACTIONS ||
        env.GITLAB_CI ||
        env.BUILDKITE ||
        env.CIRCLECI ||
        env.BITBUCKET_BUILD_NUMBER ||
        env.CODEBUILD_BUILD_ID ||
        (env.BUILD_ID && env.PROJECT_ID),
    )
  );
}

/** The pathspec that scopes a delta git call to the repo, minus the upload dir (an untracked
 *  `storybook-static/` would otherwise list every built file as an uncommitted change). */
function deltaPathspec(root: string, exclude: string | undefined): string[] {
  // Real paths on both sides: git reports the resolved root, and a symlinked checkout or temp dir would
  // otherwise read the upload dir as outside the repo.
  const real = (p: string): string => (fs.existsSync(p) ? fs.realpathSync(p) : p);
  const rel = exclude ? path.relative(real(root), real(exclude)) : "";
  const inside = rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
  return inside ? ["--", ".", `:(exclude,literal)${rel.split(path.sep).join("/")}`] : ["--", "."];
}

/**
 * Files where the working tree differs from `head`: staged and unstaged edits to tracked files, plus,
 * when `untracked`, untracked files that aren't ignored. Null when git can't say. An empty index with
 * nothing on disk means nothing is checked out (the fork-PR upload fetches commits as objects and points
 * HEAD at them), so there are no edits, where a diff against the tree would report every tracked file as
 * deleted. An empty index WITH untracked files on disk (a checkout unstaged wholesale) can't say what was
 * deleted, so it is null too.
 */
function uncommittedFiles(
  root: string,
  head: string,
  pathspec: string[],
  timeout: () => number,
  untracked: boolean,
): string[] | null {
  const index = gitDeltaOrNull(["ls-files", "-z"], root, timeout());
  if (index === null) return null;
  const untrackedRaw = untracked
    ? gitDeltaOrNull(["ls-files", "--others", "--exclude-standard", "-z", ...pathspec], root, timeout())
    : "";
  if (untrackedRaw === null) return null;
  const untrackedFiles = untrackedRaw.split("\0").filter(Boolean);
  if (index === "") return untrackedFiles.length === 0 ? [] : null;
  const tracked = gitDeltaOrNull(
    // prettier-ignore
    ["-c", "diff.ignoreSubmodules=none", "-c", "diff.renames=false", "diff", "--name-only", "--no-renames", "--ignore-submodules=none", "-z", head, ...pathspec],
    root,
    timeout(),
  );
  if (tracked === null) return null;
  return [...new Set([...tracked.split("\0").filter(Boolean), ...untrackedFiles])];
}

/**
 * The files where the checkout differs from `head`, which the bundle was built from as surely as from
 * the commit. Null when git can't say (including a `head` that isn't here). Outside CI that is every
 * edited tracked file plus untracked files that aren't ignored; in CI ({@link isCi}) only edited tracked
 * files, since an agent or a CI step can rewrite those, while an untracked file there is something a step
 * left behind (a failed test's screenshot, an un-ignored report) that never went into the bundle, and
 * listing it would force a full render through an unmapped asset. `exclude` is the upload dir.
 */
export function workingTreeChanges(
  head: string,
  cwd: string,
  opts: { exclude?: string; env?: NodeJS.ProcessEnv } = {},
): string[] | null {
  const root = gitOrNull(["rev-parse", "--show-toplevel"], cwd) ?? cwd;
  const start = Date.now();
  const callTimeout = (): number => Math.min(DELTA_CALL_TIMEOUT_MS, DELTA_STEP_BUDGET_MS - (Date.now() - start));
  if (gitDeltaOrNull(["cat-file", "-e", `${head}^{commit}`], root, callTimeout()) === null) return null;
  const untracked = !isCi(opts.env ?? process.env);
  return uncommittedFiles(root, head, deltaPathspec(root, opts.exclude), callTimeout, untracked);
}

/**
 * Compute each base commit's changed-file delta against `head` with local git, for skip-unchanged. The
 * server names the base commits to diff against in the register response; the CLI diffs them here and
 * sends the raw file lists with the upload (the render decision stays server-side — this client only
 * reports what git says changed). Every base's list also carries `uncommitted` (the checkout's
 * {@link workingTreeChanges}), so an edit that isn't committed yet is compared like a committed one, and
 * when there are any, an entry keyed by `head` itself lists just those: a story already verified at
 * `head` can only have moved through them. A null `uncommitted` (git couldn't say) makes every entry
 * unreadable. Never throws: every failure becomes a per-base `{ truncated: true, reason }` entry, so the
 * upload can't be failed by the diff step. Diffs local bases first, then fetches up to
 * {@link DELTA_MAX_FETCHES} absent ones by SHA, under a {@link DELTA_STEP_BUDGET_MS} step budget (each git
 * call capped to the smaller of 20s and the budget remaining, so the step never overruns; `workingTreeChanges`
 * runs before it under a budget of its own).
 */
export function deltaFor(
  bases: string[],
  head: string,
  cwd: string,
  uncommitted: string[] | null,
): Record<string, ClientDeltaEntry> {
  const out: Record<string, ClientDeltaEntry> = {};
  const dirty = uncommitted === null || uncommitted.length > 0;
  if (bases.length === 0 && !dirty) return out;
  // Run from the repo root so paths are root-relative on every git version (no dependency on --no-relative).
  const root = gitOrNull(["rev-parse", "--show-toplevel"], cwd) ?? cwd;
  const start = Date.now();
  const callTimeout = (): number => Math.min(DELTA_CALL_TIMEOUT_MS, DELTA_STEP_BUDGET_MS - (Date.now() - start));

  const headPresent = gitDeltaOrNull(["cat-file", "-e", `${head}^{commit}`], root, callTimeout()) !== null;
  const hasOrigin = gitOrNull(["remote", "get-url", "origin"], root) !== null;
  const shallow = isShallowRepo(root);
  let fetches = 0;
  let totalBytes = 0;

  /** The entry for `files`, or a `cap` truncation once it would push the body past its limits. */
  const sized = (files: string[], fetched: boolean): ClientDeltaEntry => {
    const bytes = files.reduce((n, f) => n + f.length + 1, 0);
    if (files.length > DELTA_MAX_PATHS_PER_BASE || files.some((f) => f.length > DELTA_MAX_PATH_LEN) || totalBytes + bytes > DELTA_MAX_TOTAL_BYTES) {
      return fetched ? { files: [], truncated: true, reason: "cap", fetched } : { files: [], truncated: true, reason: "cap" };
    }
    totalBytes += bytes;
    return fetched ? { files, truncated: false, fetched: true } : { files, truncated: false };
  };

  // First, so a server capping the entry count drops a base (which then renders) rather than this one.
  if (dirty) out[head] = uncommitted === null ? { files: [], truncated: true, reason: "git-error" } : sized(uncommitted, false);

  for (const base of bases) {
    const trunc = (reason: DeltaReason, fetched?: boolean): void => {
      out[base] = fetched ? { files: [], truncated: true, reason, fetched } : { files: [], truncated: true, reason };
    };
    if (!headPresent) {
      trunc("head-missing");
      continue;
    }
    // Without the uncommitted list a delta can't vouch for what the bundle was built from.
    if (uncommitted === null) {
      trunc("git-error");
      continue;
    }
    if (callTimeout() <= 0) {
      trunc("budget");
      continue;
    }

    let fetched = false;
    const present = gitDeltaOrNull(["cat-file", "-e", `${base}^{commit}`], root, callTimeout()) !== null;
    if (!present) {
      if (!hasOrigin || fetches >= DELTA_MAX_FETCHES) {
        trunc("not-fetched");
        continue;
      }
      fetches += 1;
      // A --depth=1 fetch into a full clone turns it shallow, so only shallow clones pass --depth (a full
      // clone fetches the SHA plain and stays full); GitHub serves a commit by SHA whether or not a ref
      // still reaches it, so this is also the force-push recovery path.
      const fetchArgs = shallow ? ["fetch", "--depth=1", "origin", base] : ["fetch", "origin", base];
      if (gitDeltaOrNull(fetchArgs, root, callTimeout()) === null) {
        trunc("fetch-failed");
        continue;
      }
      fetched = true;
    }

    if (callTimeout() <= 0) {
      trunc("budget", fetched);
      continue;
    }
    // Pinned so nothing in the customer's repo/runner can narrow the diff: a `.gitmodules` `ignore = all`
    // or a runner-global `diff.ignoreSubmodules = all` would silently drop a submodule pointer bump — the
    // one shape that would be a false "nothing changed". --no-renames makes a rename a delete + add. The
    // trailing `--` keeps a root file named like a sha from being read as a path.
    const raw = gitDeltaOrNull(
      // prettier-ignore
      ["-c", "diff.ignoreSubmodules=none", "-c", "diff.renames=false", "diff", "--name-only", "--no-renames", "--ignore-submodules=none", "-z", base, head, "--"],
      root,
      callTimeout(),
    );
    if (raw === null) {
      trunc(callTimeout() <= 0 ? "budget" : "git-error", fetched);
      continue;
    }
    out[base] = sized([...new Set([...raw.split("\0").filter(Boolean), ...uncommitted])], fetched);
  }
  return out;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object";
}

export const FULL_SHA = /^[0-9a-f]{40}$/;

/**
 * The PR head commit the checkout at `head` (the real `git rev-parse HEAD`) was provably built from, from
 * whichever CI names one. Naming a head the tree wasn't built from would put this build's verdict on code it
 * never rendered, so anything unproven is null, as is a `COMMIT_SHA` override that is not the checked-out
 * commit. `readEvent` is only called once the env qualifies.
 *
 * GitHub Actions: see {@link githubPrHead}. Bitbucket PR pipelines name the source commit
 * (`BITBUCKET_COMMIT`), GitLab merged-results and merge-train pipelines `CI_MERGE_REQUEST_SOURCE_BRANCH_SHA`;
 * that commit C is proven when HEAD is C, or HEAD is a merge (two or more `headParents`) with C among its
 * parents: the CI's merge of C with its target. A single-parent child of C is not proof, since a job that
 * commits on top before uploading renders code C never had.
 */
export function prHeadShaFromCi(
  env: NodeJS.ProcessEnv,
  head: string | null,
  headParents: string[],
  prNumber: number | null,
  readEvent: () => unknown,
): string | null {
  if (env.GITHUB_ACTIONS === "true") return githubPrHead(env, head, prNumber, readEvent);
  if (head === null) return null;
  if (env.COMMIT_SHA && env.COMMIT_SHA !== head) return null;
  const candidate = env.BITBUCKET_PR_ID
    ? env.BITBUCKET_COMMIT
    : env.GITLAB_CI === "true" &&
        (env.CI_MERGE_REQUEST_EVENT_TYPE === "merged_result" || env.CI_MERGE_REQUEST_EVENT_TYPE === "merge_train")
      ? env.CI_MERGE_REQUEST_SOURCE_BRANCH_SHA
      : undefined;
  if (!candidate || !FULL_SHA.test(candidate)) return null;
  const proven = head === candidate || (headParents.length >= 2 && headParents.includes(candidate));
  return proven ? candidate : null;
}

/**
 * `pull_request.head.sha` of the GitHub Actions event payload, when `head` is the PR head itself, or, on
 * `pull_request`, the event's own test merge commit (`GITHUB_SHA`), which GitHub built from that head when
 * it wrote the payload. Not a `pull_request_target` default checkout (the base tip), a ref checked out by
 * name that has since moved past the payload, or a payload for another PR.
 */
function githubPrHead(
  env: NodeJS.ProcessEnv,
  head: string | null,
  prNumber: number | null,
  readEvent: () => unknown,
): string | null {
  const eventName = env.GITHUB_EVENT_NAME;
  if (eventName !== "pull_request" && eventName !== "pull_request_target") return null;
  if (head === null || prNumber === null) return null;
  if (env.COMMIT_SHA && env.COMMIT_SHA !== head) return null;
  const event = readEvent();
  const pr = isRecord(event) ? event.pull_request : null;
  if (!isRecord(pr) || pr.number !== prNumber || !isRecord(pr.head)) return null;
  const sha = pr.head.sha;
  if (typeof sha !== "string" || !FULL_SHA.test(sha)) return null;
  if (head === sha) return sha;
  if (eventName === "pull_request" && head === env.GITHUB_SHA) return sha;
  return null;
}

/**
 * Who wrote the commit under test, on CI only: off CI the uploader is the person at the keyboard, and the checkout
 * may hold their uncommitted edits on top of someone else's commit. Then the PR head the checkout was proven to be
 * built from (`prHeadSha`), else the build's own commit, unless:
 * - the run is a GitHub Actions `pull_request` or `pull_request_target` run, whose unproven checkout is GitHub's
 *   test merge or the base tip;
 * - the commit is a merge: a CI's merge of a pull request with its target (GitHub's `refs/pull/N/merge` on any
 *   event that checks it out, Azure Pipelines, GitLab merged results, Jenkins) can't be told from a person's.
 * Null too when the commit isn't in the checkout (a shallow clone of GitHub's test merge lacks the PR head it
 * merged) or names no email. `readCommit` returns the commit object, or null.
 */
export function commitAuthorFromGit(
  env: NodeJS.ProcessEnv,
  build: Pick<GitMeta, "commitSha" | "prHeadSha">,
  readCommit: (sha: string) => string | null,
): CommitAuthor | null {
  if (!isCi(env)) return null;
  if (build.prHeadSha !== null) {
    const head = readCommit(build.prHeadSha);
    return head === null ? null : parseCommitAuthor(head);
  }
  const githubPrRun = env.GITHUB_ACTIONS === "true" && (env.GITHUB_EVENT_NAME === "pull_request" || env.GITHUB_EVENT_NAME === "pull_request_target");
  if (githubPrRun) return null;
  const object = readCommit(build.commitSha);
  return object === null || parseCommitParents(object).length >= 2 ? null : parseCommitAuthor(object);
}

const GITHUB_USER_ID = /^[1-9]\d*$/;

/** github.com, whose user ids are the ones people link. A GitHub Enterprise Server (`GITHUB_SERVER_URL`) numbers
 *  its users separately, so its ids would name the wrong people. */
function onGithubCom(env: NodeJS.ProcessEnv): boolean {
  return env.GITHUB_ACTIONS === "true" && (env.GITHUB_SERVER_URL === undefined || env.GITHUB_SERVER_URL === "https://github.com");
}

/** Events whose actor is whoever set up the automation, not the person behind the build: a scheduled run's is
 *  whoever last edited the workflow, a `repository_dispatch`'s the owner of the token that sent it. */
const AUTOMATED_EVENTS = new Set(["schedule", "repository_dispatch"]);

/**
 * The github.com account that started this GitHub Actions run (`GITHUB_ACTOR_ID`, `GITHUB_ACTOR`). Null on an
 * automated event ({@link AUTOMATED_EVENTS}). A `workflow_run` inherits the actor of the run that triggered it, so
 * it sends none when its payload names no trigger, an automated one, or another `workflow_run` (whose own trigger
 * it doesn't name). `readEvent` is only called on a `workflow_run`.
 */
export function ciActorFromEnv(env: NodeJS.ProcessEnv, readEvent: () => unknown): GitHubAccount | null {
  const eventName = env.GITHUB_EVENT_NAME ?? "";
  if (!onGithubCom(env) || AUTOMATED_EVENTS.has(eventName)) return null;
  if (eventName === "workflow_run") {
    const event = readEvent();
    const run = isRecord(event) ? event.workflow_run : null;
    if (!isRecord(run) || typeof run.event !== "string" || AUTOMATED_EVENTS.has(run.event) || run.event === "workflow_run") return null;
  }
  const id = env.GITHUB_ACTOR_ID;
  const login = env.GITHUB_ACTOR;
  if (!id || !GITHUB_USER_ID.test(id) || !login) return null;
  return { id, login };
}

/** The github.com author of the pull request a GitHub Actions run is for (`pull_request.user` of the event
 *  payload), when the payload is for the PR this build reports. `readEvent` is only called once the env qualifies. */
export function prAuthorFromCi(env: NodeJS.ProcessEnv, prNumber: number | null, readEvent: () => unknown): GitHubAccount | null {
  if (!onGithubCom(env) || prNumber === null) return null;
  const event = readEvent();
  const pr = isRecord(event) ? event.pull_request : null;
  if (!isRecord(pr) || pr.number !== prNumber || !isRecord(pr.user)) return null;
  const { id, login } = pr.user;
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0 || typeof login !== "string" || !login) return null;
  return { id: String(id), login };
}

/** A fork pull request's `pull_request` run, as the `workflow_run` upload that carries its capture sees it. */
export interface ForkRunFacts {
  pr: number;
  /** When GitHub created the run (`workflow_run.created_at`), which it keeps on a re-run. */
  createdAt: Date;
}

/**
 * The run a `workflow_run` upload's capture came from, when it is a fork's `pull_request` run (the /docs fork
 * recipe): that run rendered GitHub's test merge of the PR, not the head the upload is for. Null for any other
 * upload, or when the payload doesn't say.
 */
export function forkRunFromCi(env: NodeJS.ProcessEnv, prNumber: number | null, readEvent: () => unknown): ForkRunFacts | null {
  if (env.GITHUB_EVENT_NAME !== "workflow_run" || prNumber === null) return null;
  const event = readEvent();
  const run = isRecord(event) ? event.workflow_run : null;
  const repository = isRecord(event) ? event.repository : null;
  if (!isRecord(run) || !isRecord(repository) || run.event !== "pull_request") return null;
  const head = isRecord(run.head_repository) ? run.head_repository.full_name : null;
  if (typeof head !== "string" || typeof repository.full_name !== "string" || head === repository.full_name) return null;
  const createdAt = typeof run.created_at === "string" ? new Date(run.created_at) : null;
  if (createdAt === null || Number.isNaN(createdAt.getTime())) return null;
  return { pr: prNumber, createdAt };
}

function readJsonFile(file: string | undefined): unknown {
  if (!file) return null;
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    return parsed;
  } catch {
    return null;
  }
}

export function collectGitMeta(cwd: string, env: NodeJS.ProcessEnv = process.env): GitMeta {
  const commitSha = env.COMMIT_SHA || git(["rev-parse", "HEAD"], cwd);
  const head = env.COMMIT_SHA ? gitOrNull(["rev-parse", "HEAD"], cwd) : commitSha;
  const answer = branchFor(env, {
    attached: git(["rev-parse", "--abbrev-ref", "HEAD"], cwd),
    head,
  });
  if ("refused" in answer) throw new RefusalError(branchRefusalMessage(answer.refused), { stage: "git", errorClass: "no_branch" });
  const prNumber = prNumberFromEnv(env);
  const { branch } = answer;
  const headParents = head === null ? [] : parseCommitParents(gitOrNull(["cat-file", "-p", head], cwd) ?? "");
  const readEvent = (): unknown => readJsonFile(env.GITHUB_EVENT_PATH);
  const push = pushFactsFromCi(env, { branch, commitSha, head }, readEvent, (before) => localPushForced(cwd, before, commitSha));
  const forkRun = forkRunFromCi(env, prNumber, readEvent);
  const prHeadSha = prHeadShaFromCi(env, head, headParents, prNumber, readEvent);
  const author = commitAuthorFromGit(env, { commitSha, prHeadSha }, (sha) => gitQuietOrNull(["cat-file", "commit", sha], cwd));
  const ciActor = ciActorFromEnv(env, readEvent);
  const prAuthor = prAuthorFromCi(env, prNumber, readEvent);
  const { originIsRepo, ...repos } = remoteRepos(env, (args) => gitOrNull(args, cwd), resolveSshHostAlias);
  const detectedDefaultBranch = detectDefaultBranch(env, readEvent, (args) => gitBoundedOrNull(args, cwd), {
    repoFullName: repos.repoFullName,
    originIsRepo,
  });
  return {
    commitSha,
    branch,
    prNumber,
    parentShas: parseParents(git(["log", "-1", "--format=%P"], cwd)),
    prHeadSha,
    ...(push ? { push } : {}),
    ...(forkRun ? { forkRun } : {}),
    ...(author ? { author } : {}),
    ...(ciActor ? { ciActor } : {}),
    ...(prAuthor ? { prAuthor } : {}),
    ...(detectedDefaultBranch ? { detectedDefaultBranch } : {}),
    ...repos,
  };
}
