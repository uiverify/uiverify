import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, it, expect } from "vitest";
import {
  type BranchGit,
  branchFor,
  jenkinsJobName,
  branchRefusalMessage,
  ciActorFromEnv,
  ciWatchCommand,
  collectGitMeta,
  deltaFor,
  detectDefaultBranch,
  forkRunFromCi,
  outputMayBePublic,
  workingTreeChanges,
  parseCommitAuthor,
  parseCommitParents,
  parseHostFromRemote,
  parseParents,
  parseRepoFromRemote,
  prAuthorFromCi,
  prHeadShaFromCi,
  prNumberFromEnv,
  remoteRepos,
  reportRemoteRepos,
  repoFullNameFromEnv,
  resolveSshHostAlias,
} from "./git";
import { RefusalError } from "./refusal";

/** The delta exactly as the upload computes it: the checkout's uncommitted list first, then the bases. */
function delta(
  bases: string[],
  head: string,
  cwd: string,
  opts: { exclude?: string; env?: NodeJS.ProcessEnv } = { env: {} },
): ReturnType<typeof deltaFor> {
  return deltaFor(bases, head, cwd, workingTreeChanges(head, cwd, opts));
}

describe("outputMayBePublic", () => {
  it.each([
    { CI: "true" },
    { TF_BUILD: "True" },
    { JENKINS_URL: "https://ci" },
    { TEAMCITY_VERSION: "2024.1" },
    { GITHUB_ACTIONS: "true" },
    { GITLAB_CI: "true" },
    { BUILDKITE: "true" },
    { CIRCLECI: "true" },
    { BITBUCKET_BUILD_NUMBER: "12" },
    { CODEBUILD_BUILD_ID: "proj:abc" },
    { BUILD_ID: "b-1", PROJECT_ID: "my-project" },
  ])("is true on a CI host (%o)", (env) => {
    expect(outputMayBePublic(env)).toBe(true);
  });

  /** Would catch a container check creeping in, or Cloud Build's generic BUILD_ID matching alone (Jenkins and
   *  plenty of local tools set it): both would withhold review text from the edit loop that needs it. */
  it.each([
    {},
    { BUILD_ID: "b-1" },
    { PROJECT_ID: "my-project" },
    { REMOTE_CONTAINERS: "true", CODESPACES: "true", container: "docker", HOME: "/home/node" },
  ])("is false for a local or devcontainer-like environment (%o)", (env) => {
    expect(outputMayBePublic(env)).toBe(false);
  });
});

describe("git", () => {
  it("parseParents splits the %P output and drops blanks", () => {
    expect(parseParents("abc def")).toEqual(["abc", "def"]);
    expect(parseParents("only")).toEqual(["only"]);
    expect(parseParents("   ")).toEqual([]);
  });

  describe("branchFor", () => {
    const H = "a".repeat(40);
    const P = "b".repeat(40);
    const checkout = (attached: string | null, head: string | null): BranchGit => ({ attached, head });
    const detached = checkout(null, H);
    const none = { refused: "none" };
    const tag = { refused: "tag" };
    const hostNone = { refused: "host-none" };
    const mismatch = { refused: "mismatch" };

    it("prefers BRANCH, then GITHUB_HEAD_REF, then BITBUCKET_BRANCH, then the attached local branch", () => {
      const at = checkout("local", H);
      expect(branchFor({ BRANCH: "feat", GITHUB_HEAD_REF: "gh" }, at)).toEqual({ branch: "feat" });
      expect(branchFor({ GITHUB_HEAD_REF: "pr-branch", BITBUCKET_BRANCH: "bb" }, at)).toEqual({ branch: "pr-branch" });
      expect(branchFor({ BITBUCKET_BRANCH: "bb-branch" }, at)).toEqual({ branch: "bb-branch" });
      expect(branchFor({}, at)).toEqual({ branch: "local" });
    });

    /** Would catch: a CI source read ahead of the attached branch, changing the branch of a run that works today. */
    it("keeps the attached branch over every CI source", () => {
      const env = { GITHUB_ACTIONS: "true", GITHUB_REF: "refs/heads/other", GITHUB_SHA: H, GITLAB_CI: "true", CI_COMMIT_REF_NAME: "gl", CI_COMMIT_SHA: H };
      expect(branchFor(env, checkout("local", H))).toEqual({ branch: "local" });
    });

    /** Would catch: the literal HEAD from a `BRANCH=$(git rev-parse --abbrev-ref HEAD)` template registered as a branch. */
    it("reads the literal HEAD from any source as no answer", () => {
      expect(branchFor({ BRANCH: "HEAD", GITHUB_HEAD_REF: "gh" }, detached)).toEqual({ branch: "gh" });
      expect(branchFor({ GITHUB_HEAD_REF: "HEAD", BITBUCKET_BRANCH: "HEAD", BRANCH: "HEAD" }, { ...detached, attached: "local" })).toEqual({ branch: "local" });
      expect(branchFor({}, checkout("HEAD", H))).toEqual(none);
      expect(branchFor({ GITHUB_ACTIONS: "true", GITHUB_REF: "refs/heads/HEAD", GITHUB_SHA: H }, detached)).toEqual(none);
      expect(branchFor({ JENKINS_URL: "https://ci/", BRANCH_NAME: "HEAD", JOB_BASE_NAME: "HEAD", GIT_COMMIT: H }, detached)).toEqual(hostNone);
    });

    it("reads GitHub's GITHUB_REF on a detached checkout of its own commit", () => {
      expect(branchFor({ GITHUB_ACTIONS: "true", GITHUB_REF: "refs/heads/x", GITHUB_SHA: H }, detached)).toEqual({ branch: "x" });
    });

    /** Would catch: a workflow_run/schedule job (GITHUB_SHA is the default-branch tip) registering its checkout on
     *  that branch, a missing commit variable passing the check, or a mismatch worded as "nothing names a branch"
     *  (which invites copying the host's branch into BRANCH, registering the other commit on it). */
    it("skips a branch variable whose commit variable isn't the checkout, saying so when it names another commit", () => {
      expect(branchFor({ GITHUB_ACTIONS: "true", GITHUB_REF: "refs/heads/main", GITHUB_SHA: P }, detached)).toEqual(mismatch);
      expect(branchFor({ GITHUB_ACTIONS: "true", GITHUB_REF: "refs/heads/main" }, detached)).toEqual(none);
      expect(branchFor({ GITHUB_ACTIONS: "true", GITHUB_REF: "refs/heads/main", GITHUB_SHA: H.slice(0, 7) }, detached)).toEqual(none);
      expect(branchFor({ GITHUB_ACTIONS: "true", GITHUB_REF: "refs/heads/main", GITHUB_SHA: H }, checkout(null, null))).toEqual(none);
      expect(branchFor({ GITLAB_CI: "true", CI_COMMIT_REF_NAME: "feat", CI_COMMIT_SHA: P }, detached)).toEqual(mismatch);
      expect(branchFor({ JENKINS_URL: "https://ci/", BRANCH_NAME: "feat", JOB_BASE_NAME: "feat", GIT_COMMIT: P }, detached)).toEqual(mismatch);
      expect(branchFor({ JENKINS_URL: "https://ci/", BRANCH_NAME: "feat", JOB_BASE_NAME: "feat" }, detached)).toEqual(hostNone);
      expect(branchFor({ BUILDKITE: "true", BUILDKITE_BRANCH: "feat", BUILDKITE_COMMIT: P }, detached)).toEqual(mismatch);
      expect(branchFor({ GITHUB_ACTIONS: "true", GITHUB_REF: "refs/pull/7/merge", GITHUB_SHA: P }, detached)).toEqual(none);
    });

    it("reads a tag or pull ref as no answer, a tag with its own reason", () => {
      expect(branchFor({ GITHUB_ACTIONS: "true", GITHUB_REF: "refs/tags/v1", GITHUB_SHA: H }, detached)).toEqual(tag);
      expect(branchFor({ GITHUB_ACTIONS: "true", GITHUB_REF: "refs/pull/7/merge", GITHUB_SHA: H }, detached)).toEqual(none);
    });

    it("reads GitLab's ref name, but not on a tag pipeline", () => {
      const gl = { GITLAB_CI: "true", CI_COMMIT_REF_NAME: "feat", CI_COMMIT_SHA: H };
      expect(branchFor(gl, detached)).toEqual({ branch: "feat" });
      expect(branchFor({ ...gl, CI_COMMIT_TAG: "v1" }, detached)).toEqual(tag);
    });

    it("reads a Jenkins multibranch job's BRANCH_NAME, but not on a tag build", () => {
      const jk = { JENKINS_URL: "https://ci/", BRANCH_NAME: "feature/x", JOB_BASE_NAME: "feature%2Fx", GIT_COMMIT: H };
      expect(branchFor(jk, detached)).toEqual({ branch: "feature/x" });
      expect(branchFor({ ...jk, BRANCH_NAME: "v1", JOB_BASE_NAME: "v1", TAG_NAME: "v1" }, detached)).toEqual(tag);
    });

    /** Would catch: a freestyle or classic Pipeline job's `BRANCH_NAME` build parameter (Jenkins exports parameters
     *  to the environment) read as a multibranch branch, so a job named `web-ci` building `origin/main` or a local
     *  "Merge before build" registers on that branch. */
    it("reads BRANCH_NAME only when the job is named after it, as a multibranch branch job is", () => {
      const param = { JENKINS_URL: "https://ci/", JOB_BASE_NAME: "web-ci", GIT_COMMIT: H };
      expect(branchFor({ ...param, BRANCH_NAME: "feature" }, detached)).toEqual(hostNone);
      expect(branchFor({ ...param, BRANCH_NAME: "origin/main" }, detached)).toEqual(hostNone);
      expect(branchFor({ JENKINS_URL: "https://ci/", BRANCH_NAME: "main", GIT_COMMIT: H }, detached)).toEqual(hostNone);
      expect(branchFor({ JENKINS_URL: "https://ci/", BRANCH_NAME: "feature/x", JOB_BASE_NAME: "feature/x", GIT_COMMIT: H }, detached)).toEqual(hostNone);
    });

    it("names a branch job the way Jenkins' branch-api does", () => {
      expect(jenkinsJobName("main")).toBe("main");
      expect(jenkinsJobName("feature/x")).toBe("feature%2Fx");
      expect(jenkinsJobName("a#b%c?d[e]f\\g")).toBe("a%23b%25c%3Fd%5Be%5Df%5Cg");
      expect(jenkinsJobName(".")).toBe("%2E");
      expect(jenkinsJobName("..")).toBe("%2E.");
      expect(jenkinsJobName("")).toBe("%00");
      expect(jenkinsJobName("a.b")).toBe("a.b");
    });

    /** Would catch: the git plugin's GIT_BRANCH read, which names the target branch of a "Merge before build" PR
     *  job (so its merge tree would register as a build of main) and is `origin/`-prefixed or `detached` elsewhere. */
    it("ignores Jenkins' GIT_BRANCH: a freestyle or classic Pipeline job with no BRANCH_NAME names no branch", () => {
      expect(branchFor({ JENKINS_URL: "https://ci/", GIT_BRANCH: "origin/main", GIT_COMMIT: H }, detached)).toEqual(hostNone);
      expect(branchFor({ JENKINS_URL: "https://ci/", GIT_BRANCH: "main", GIT_COMMIT: H }, detached)).toEqual(hostNone);
    });

    it("reads Buildkite's branch, not comparing its unresolved literal HEAD commit, but not on a tag build", () => {
      const bk = { BUILDKITE: "true", BUILDKITE_BRANCH: "feat", BUILDKITE_COMMIT: H };
      expect(branchFor(bk, detached)).toEqual({ branch: "feat" });
      expect(branchFor({ ...bk, BUILDKITE_COMMIT: "HEAD" }, detached)).toEqual({ branch: "feat" });
      expect(branchFor({ ...bk, BUILDKITE_PULL_REQUEST: "false" }, detached)).toEqual({ branch: "feat" });
      expect(branchFor({ ...bk, BUILDKITE_TAG: "v1" }, detached)).toEqual(tag);
    });

    /** Would catch: a Bitbucket or CircleCI tag build getting the "none" line, whose "set BRANCH" invites
     *  `BRANCH=main` on a release pipeline that auto-accepts main's baseline from the tag commit. */
    it("gives a Bitbucket or CircleCI tag build the tag line, and their other detached builds the none line", () => {
      expect(branchFor({ BITBUCKET_BUILD_NUMBER: "7", BITBUCKET_TAG: "v1", BITBUCKET_COMMIT: H }, detached)).toEqual(tag);
      expect(branchFor({ CIRCLECI: "true", CIRCLE_TAG: "v1", CIRCLE_SHA1: H }, detached)).toEqual(tag);
      expect(branchFor({ BITBUCKET_BUILD_NUMBER: "7", BITBUCKET_COMMIT: H }, detached)).toEqual({ refused: "none" });
      expect(branchFor({ CIRCLE_TAG: "v1" }, detached)).toEqual({ refused: "none" });
      expect(branchFor({ BITBUCKET_BUILD_NUMBER: "7", BITBUCKET_BRANCH: "feat", BITBUCKET_TAG: "v1" }, detached)).toEqual({ branch: "feat" });
    });

    /** Would catch: a host's PR/MR build (often a merge of the branch with its target) registered as a plain branch
     *  build with no PR number, which stamps the branch's skip-unchanged checkpoints at a throwaway merge commit. */
    it("refuses a host's PR/MR build with its own reason, unless BRANCH names it", () => {
      expect(branchFor({ GITLAB_CI: "true", CI_COMMIT_REF_NAME: "feat", CI_COMMIT_SHA: H, CI_MERGE_REQUEST_IID: "3" }, detached)).toEqual({ refused: "gitlab-mr" });
      expect(branchFor({ JENKINS_URL: "https://ci/", BRANCH_NAME: "PR-12", JOB_BASE_NAME: "PR-12", GIT_COMMIT: H, CHANGE_ID: "12" }, detached)).toEqual({ refused: "jenkins-change" });
      expect(branchFor({ BUILDKITE: "true", BUILDKITE_BRANCH: "feat", BUILDKITE_COMMIT: H, BUILDKITE_PULL_REQUEST: "12" }, detached)).toEqual({ refused: "buildkite-pr" });
      expect(branchFor({ BRANCH: "feat", GITLAB_CI: "true", CI_MERGE_REQUEST_IID: "3" }, detached)).toEqual({ branch: "feat" });
    });

    /** Would catch: a tag reason from one host hiding another host's PR/MR reason, whose fix differs. */
    it("keeps a PR/MR build's reason over a tag's, whichever host is read first", () => {
      const ghTag = { GITHUB_ACTIONS: "true", GITHUB_REF: "refs/tags/v1", GITHUB_SHA: H };
      expect(branchFor({ ...ghTag, BUILDKITE: "true", BUILDKITE_BRANCH: "feat", BUILDKITE_COMMIT: H, BUILDKITE_PULL_REQUEST: "12" }, detached)).toEqual({ refused: "buildkite-pr" });
      expect(branchFor({ GITLAB_CI: "true", CI_MERGE_REQUEST_IID: "3", BUILDKITE: "true", BUILDKITE_TAG: "v1" }, detached)).toEqual({ refused: "gitlab-mr" });
    });

    /** Would catch: the reasons ranked by which host is read first rather than by whose fix is most specific (a
     *  PR/MR build, then a tag, then a mismatch, then nothing). */
    it("keeps a tag's reason over a mismatch's, and a PR/MR build's over both", () => {
      const ghMismatch = { GITHUB_ACTIONS: "true", GITHUB_REF: "refs/heads/main", GITHUB_SHA: P };
      expect(branchFor({ ...ghMismatch, BUILDKITE: "true", BUILDKITE_TAG: "v1" }, detached)).toEqual(tag);
      expect(branchFor({ GITHUB_ACTIONS: "true", GITHUB_REF: "refs/tags/v1", GITHUB_SHA: H, GITLAB_CI: "true", CI_COMMIT_REF_NAME: "feat", CI_COMMIT_SHA: P }, detached)).toEqual(tag);
      expect(branchFor({ ...ghMismatch, GITLAB_CI: "true", CI_MERGE_REQUEST_IID: "3" }, detached)).toEqual({ refused: "gitlab-mr" });
      expect(branchFor({ ...ghMismatch, JENKINS_URL: "https://ci/" }, detached)).toEqual(mismatch);
    });

    /** Would catch: a GitLab, Jenkins or Buildkite job that names no branch left without the link to the section
     *  that says how it names one (a freestyle job would then hand-write BRANCH=$GIT_BRANCH, registering
     *  `origin/main`), or the link
     *  printed on a host whose section doesn't exist. */
    it("points a documented host's unnamed build at its /docs section", () => {
      expect(branchFor({ GITLAB_CI: "true" }, detached)).toEqual(hostNone);
      expect(branchFor({ BUILDKITE: "true" }, detached)).toEqual(hostNone);
      expect(branchFor({ GITHUB_ACTIONS: "true" }, detached)).toEqual(none);
      expect(branchFor({ CI: "true" }, detached)).toEqual(none);
    });

    /** Would catch: a generic BRANCH_NAME from a Makefile or direnv read on a laptop. */
    it("ignores a host's variables without its marker", () => {
      expect(branchFor({ BRANCH_NAME: "feat", GIT_COMMIT: H }, detached)).toEqual(none);
      expect(branchFor({ CI_COMMIT_REF_NAME: "feat", CI_COMMIT_SHA: H }, detached)).toEqual(none);
      expect(branchFor({ BUILDKITE_BRANCH: "feat", BUILDKITE_COMMIT: H }, detached)).toEqual(none);
      expect(branchFor({ GITHUB_REF: "refs/heads/x", GITHUB_SHA: H }, detached)).toEqual(none);
    });

    it("tries the next source when one is skipped", () => {
      const env = { GITHUB_ACTIONS: "true", GITHUB_REF: "refs/heads/main", GITHUB_SHA: P, BUILDKITE: "true", BUILDKITE_BRANCH: "feat", BUILDKITE_COMMIT: H };
      expect(branchFor(env, detached)).toEqual({ branch: "feat" });
    });

    it("refuses a detached checkout nothing names", () => {
      expect(branchFor({}, detached)).toEqual(none);
      expect(branchFor({}, checkout(null, null))).toEqual(none);
    });

    it("words each refusal", () => {
      expect(branchRefusalMessage("none")).toBe(
        "can't tell which branch this build is for: the checkout is a detached HEAD and nothing names a branch. Check out a branch, or set BRANCH to the branch name (and PR_NUMBER for a pull request build).",
      );
      expect(branchRefusalMessage("host-none")).toBe(
        "can't tell which branch this build is for: the checkout is a detached HEAD and nothing names a branch. Check out a branch, or set BRANCH to the branch name (and PR_NUMBER for a pull request build). See https://uiverify.ai/docs/cli-reference#how-do-i-run-uiverify-outside-github-actions",
      );
      expect(branchRefusalMessage("mismatch")).toBe(
        "can't tell which branch this build is for: the CI names a branch, but the checkout is a different commit. Set BRANCH to the branch this commit belongs to (and PR_NUMBER for a pull request build).",
      );
      expect(branchRefusalMessage("tag")).toBe(
        "can't tell which branch this build is for: this is a tag build. Skip the upload on tag builds, or set BRANCH to the branch the tag was cut from and drop --auto-accept-changes.",
      );
      expect(branchRefusalMessage("gitlab-mr")).toBe(
        "can't tell which branch this build is for: this is a GitLab merge request build. Set BRANCH and PR_NUMBER from its variables: https://uiverify.ai/docs/cli-reference#pull-request-builds-on-gitlab-jenkins-and-buildkite",
      );
      expect(branchRefusalMessage("jenkins-change")).toBe(
        "can't tell which branch this build is for: this is a Jenkins change request build. Set BRANCH and PR_NUMBER from its variables: https://uiverify.ai/docs/cli-reference#pull-request-builds-on-gitlab-jenkins-and-buildkite",
      );
      expect(branchRefusalMessage("buildkite-pr")).toBe(
        "can't tell which branch this build is for: this is a Buildkite pull request build. Set BRANCH and PR_NUMBER from its variables: https://uiverify.ai/docs/cli-reference#pull-request-builds-on-gitlab-jenkins-and-buildkite",
      );
    });
  });

  it("prNumberFromEnv reads the override, the GitHub pull ref, or the Bitbucket PR id", () => {
    expect(prNumberFromEnv({ PR_NUMBER: "42" })).toBe(42);
    expect(prNumberFromEnv({ GITHUB_REF: "refs/pull/7/merge" })).toBe(7);
    expect(prNumberFromEnv({ BITBUCKET_PR_ID: "9" })).toBe(9);
    expect(prNumberFromEnv({ GITHUB_REF: "refs/pull/7/merge", BITBUCKET_PR_ID: "9" })).toBe(7);
    expect(prNumberFromEnv({ BITBUCKET_PR_ID: "nope" })).toBeNull();
    expect(prNumberFromEnv({ GITHUB_REF: "refs/heads/main" })).toBeNull();
    expect(prNumberFromEnv({})).toBeNull();
  });

  it("ciWatchCommand returns the gh watch command only on a GitHub Actions PR run", () => {
    expect(ciWatchCommand({ GITHUB_ACTIONS: "true", GITHUB_REF: "refs/pull/1900/merge" })).toBe(
      "gh pr checks 1900 --watch",
    );
    expect(ciWatchCommand({ GITHUB_ACTIONS: "true", PR_NUMBER: "42" })).toBe("gh pr checks 42 --watch");
    // Not GitHub Actions (e.g. a Bitbucket PR, or a local run) — `gh pr checks` doesn't apply.
    expect(ciWatchCommand({ BITBUCKET_PR_ID: "9" })).toBeNull();
    expect(ciWatchCommand({ GITHUB_ACTIONS: "true", GITHUB_REF: "refs/pull/1900/merge", BITBUCKET_PR_ID: "9" })).toBe(
      "gh pr checks 1900 --watch",
    );
    // On GitHub Actions but a branch push (no PR) — nothing to watch.
    expect(ciWatchCommand({ GITHUB_ACTIONS: "true", GITHUB_REF: "refs/heads/main" })).toBeNull();
    expect(ciWatchCommand({})).toBeNull();
  });

  it("parseRepoFromRemote handles ssh, https, and trailing .git/slash forms", () => {
    expect(parseRepoFromRemote("git@github.com:acme/web.git")).toBe("acme/web");
    expect(parseRepoFromRemote("https://github.com/acme/web.git")).toBe("acme/web");
    expect(parseRepoFromRemote("https://github.com/acme/web")).toBe("acme/web");
    expect(parseRepoFromRemote("ssh://git@github.com/acme/web.git")).toBe("acme/web");
    expect(parseRepoFromRemote("https://github.com/acme/web/")).toBe("acme/web");
    expect(parseRepoFromRemote("not-a-url")).toBeNull();
    expect(parseRepoFromRemote("")).toBeNull();
  });

  it("parseRepoFromRemote handles a Bitbucket remote too (host-agnostic)", () => {
    expect(parseRepoFromRemote("git@bitbucket.org:acme/web.git")).toBe("acme/web");
    expect(parseRepoFromRemote("https://user@bitbucket.org/acme/web.git")).toBe("acme/web");
  });

  it("repoFullNameFromEnv prefers UIVERIFY_REPO, then GITHUB_REPOSITORY, then BITBUCKET_REPO_FULL_NAME, then remote", () => {
    expect(repoFullNameFromEnv({ UIVERIFY_REPO: "o/override" }, "git@github.com:o/remote.git")).toBe("o/override");
    expect(repoFullNameFromEnv({ GITHUB_REPOSITORY: "o/actions" }, "git@github.com:o/remote.git")).toBe("o/actions");
    expect(repoFullNameFromEnv({ BITBUCKET_REPO_FULL_NAME: "acme/web" }, "git@bitbucket.org:o/remote.git")).toBe(
      "acme/web",
    );
    expect(repoFullNameFromEnv({}, "git@bitbucket.org:acme/web.git")).toBe("acme/web");
    expect(repoFullNameFromEnv({}, null)).toBe("");
  });
});

// deltaFor talks to a real local git repo (it IS the git seam — no point faking git here).
describe("deltaFor (real git)", () => {
  let dir: string;
  let base: string;
  let head: string;
  const sha = (rev: string): string => execFileSync("git", ["rev-parse", rev], { cwd: dir, encoding: "utf8" }).trim();
  const git = (...args: string[]): void => {
    execFileSync("git", args, { cwd: dir, stdio: "ignore" });
  };
  const write = (name: string, content: string): void => fs.writeFileSync(path.join(dir, name), content);

  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "uiverify-delta-test-"));
    git("init", "-q", "-b", "main");
    git("config", "user.email", "t@t.t");
    git("config", "user.name", "t");
    write("foo.txt", "1");
    write("keep.txt", "k");
    git("add", "-A");
    git("commit", "-q", "-m", "base");
    base = sha("HEAD");
    // head: rename foo.txt -> renamed.txt (a real rename), modify keep.txt, add bar.txt.
    fs.rmSync(path.join(dir, "foo.txt"));
    write("renamed.txt", "1");
    write("keep.txt", "k2");
    write("bar.txt", "new");
    git("add", "-A");
    git("commit", "-q", "-m", "head");
    head = sha("HEAD");
  });
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("lists changed/added/deleted files for a local base, treating a rename as delete + add", () => {
    const out = delta([base], head, dir);
    const entry = out[base];
    expect(entry?.truncated).toBe(false);
    expect(entry?.fetched).toBeUndefined();
    expect([...(entry?.files ?? [])].sort()).toEqual(["bar.txt", "foo.txt", "keep.txt", "renamed.txt"]);
  });

  it("reports an absent base with no origin as not-fetched, never an error", () => {
    const out = delta(["b".repeat(40)], head, dir);
    expect(out["b".repeat(40)]).toEqual({ files: [], truncated: true, reason: "not-fetched" });
  });

  it("reports every base head-missing when the head commit is not present", () => {
    const missingHead = "f".repeat(40);
    const out = delta([base], missingHead, dir);
    expect(out[base]).toEqual({ files: [], truncated: true, reason: "head-missing" });
  });

  it("treats a base/head as revisions even when a working-tree file is named like the base sha", () => {
    // The trailing `--` in the diff argv keeps `git` from reading a sha-named path as ambiguous.
    write(base, "decoy");
    git("add", "-A");
    git("commit", "-q", "-m", "sha-named file");
    const head2 = sha("HEAD");
    const out = delta([base], head2, dir);
    expect(out[base]?.truncated).toBe(false);
    expect(out[base]?.files).toContain(base);
  });

  it("returns nothing for an empty base list on a clean checkout without touching git", () => {
    expect(deltaFor([], head, dir, [])).toEqual({});
  });

  /** A clean checkout holds exactly the commit, so a story verified at `head` has nothing to be checked
   *  against, and an entry for it would only cost a slot. */
  it("sends no entry for the head when the checkout is clean", () => {
    const current = sha("HEAD");
    expect(Object.keys(delta([base], current, dir))).toEqual([base]);
  });
});

describe("deltaFor uncommitted edits (real git)", () => {
  let dir: string;
  let base: string;
  let head: string;
  const sha = (rev: string): string => execFileSync("git", ["rev-parse", rev], { cwd: dir, encoding: "utf8" }).trim();
  const git = (...args: string[]): void => {
    execFileSync("git", args, { cwd: dir, stdio: "ignore" });
  };
  const write = (name: string, content: string): void => {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), content);
  };

  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "uiverify-dirty-test-"));
    git("init", "-q", "-b", "main");
    git("config", "user.email", "t@t.t");
    git("config", "user.name", "t");
    write(".gitignore", "ignored.log\n");
    write("Button.tsx", "1");
    write("Card.tsx", "1");
    write("staged.tsx", "1");
    git("add", "-A");
    git("commit", "-q", "-m", "base");
    base = sha("HEAD");
    write("committed.tsx", "1");
    git("add", "-A");
    git("commit", "-q", "-m", "head");
    head = sha("HEAD");
    // Uncommitted on top of head: an unstaged edit, a staged edit, an untracked file, an ignored file, and
    // an untracked upload dir.
    write("Button.tsx", "2");
    write("staged.tsx", "2");
    git("add", "staged.tsx");
    write("New.tsx", "1");
    write("ignored.log", "x");
    write("storybook-static/iframe.html", "<html>");
  });
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  /** Would catch: the delta diffing commit against commit only, so a story changed by an edit that isn't
   *  committed yet is carried forward from a baseline that predates the edit. */
  it("adds staged, unstaged and untracked edits to every base's list", () => {
    const out = delta([base, head], head, dir, { exclude: path.join(dir, "storybook-static"), env: {} });
    expect(out[base]?.truncated).toBe(false);
    expect([...(out[base]?.files ?? [])].sort()).toEqual(["Button.tsx", "New.tsx", "committed.tsx", "staged.tsx"]);
    expect([...(out[head]?.files ?? [])].sort()).toEqual(["Button.tsx", "New.tsx", "staged.tsx"]);
  });

  it("leaves out ignored files and the upload dir", () => {
    const files = delta([base], head, dir, { exclude: path.join(dir, "storybook-static"), env: {} })[base]?.files ?? [];
    expect(files).not.toContain("ignored.log");
    expect(files.some((f) => f.startsWith("storybook-static/"))).toBe(false);
  });

  /** Would catch: the upload dir excluded as a glob, so a bracket in its name would also drop unrelated
   *  edits (`dist[prod]` matching a root file named `distp`). */
  it("excludes the upload dir literally, not as a pattern", () => {
    write("dist[prod]/iframe.html", "<html>");
    write("distp", "1");
    try {
      const files = delta([base], head, dir, { exclude: path.join(dir, "dist[prod]"), env: {} })[base]?.files ?? [];
      expect(files).toContain("distp");
      expect(files.some((f) => f.startsWith("dist[prod]/"))).toBe(false);
    } finally {
      fs.rmSync(path.join(dir, "dist[prod]"), { recursive: true, force: true });
      fs.rmSync(path.join(dir, "distp"), { force: true });
    }
  });

  it("lists an untracked upload dir when no exclude is given", () => {
    expect(delta([base], head, dir, { env: {} })[base]?.files).toContain("storybook-static/iframe.html");
  });

  /** Would catch two opposite mistakes. Listing what a CI step left behind (an un-ignored failure
   *  screenshot) makes the server answer with a full render on every build; dropping an edit an agent or a
   *  CI step made to a tracked file carries forward a story the bundle shows changed. */
  it.each([{ CI: "true" }, { TF_BUILD: "True" }, { JENKINS_URL: "https://ci" }, { TEAMCITY_VERSION: "2024.1" }])(
    "adds edited tracked files but no untracked ones in CI (%o)",
    (env) => {
      const out = delta([base], head, dir, { exclude: path.join(dir, "storybook-static"), env });
      expect(out[base]?.truncated).toBe(false);
      expect([...(out[base]?.files ?? [])].sort()).toEqual(["Button.tsx", "committed.tsx", "staged.tsx"]);
    },
  );

  /** Would catch `isCi` widened to the hosts `outputMayBePublic` adds: skip-unchanged would then stop counting
   *  untracked files on those hosts. */
  it.each([{ GITHUB_ACTIONS: "true" }, { GITLAB_CI: "true" }, { BUILDKITE: "true" }, { CIRCLECI: "true" }])(
    "still lists untracked files when only a host-specific variable is set (%o)",
    (env) => {
      const out = delta([base], head, dir, { exclude: path.join(dir, "storybook-static"), env });
      expect(out[base]?.files).toContain("New.tsx");
    },
  );

  /** Re-uploading a commit whose stories are already verified at it. The server decides that group
   *  from an entry keyed by the head, so it must hold the uncommitted edits, and only those. */
  it("sends the uncommitted edits as an entry keyed by the head, ahead of the bases", () => {
    const out = delta([base], head, dir, { exclude: path.join(dir, "storybook-static"), env: {} });
    expect(Object.keys(out)).toEqual([head, base]);
    expect([...(out[head]?.files ?? [])].sort()).toEqual(["Button.tsx", "New.tsx", "staged.tsx"]);
    expect(out[head]?.truncated).toBe(false);
  });

  it("sends the head entry even when the server offered no bases", () => {
    const out = delta([], head, dir, { exclude: path.join(dir, "storybook-static"), env: {} });
    expect(Object.keys(out)).toEqual([head]);
  });

  /** Would catch: a checkout git can't read being sent as clean, which carries the at-head group blind. */
  it("marks every entry, the head's too, unreadable when the uncommitted list can't be read", () => {
    expect(deltaFor([base], head, dir, null)).toEqual({
      [head]: { files: [], truncated: true, reason: "git-error" },
      [base]: { files: [], truncated: true, reason: "git-error" },
    });
  });

  /** Would catch: the working tree compared to HEAD rather than to `head`, so with a `COMMIT_SHA` that names
   *  an earlier commit, what changed between that commit and the checkout was in neither list. */
  it("covers what changed between `head` and the checked-out commit", () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "uiverify-override-"));
    const g = (...args: string[]): string => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
    try {
      g("init", "-q", "-b", "main");
      g("config", "user.email", "t@t.t");
      g("config", "user.name", "t");
      fs.writeFileSync(path.join(repo, "a.ts"), "1");
      g("add", "-A");
      g("commit", "-q", "-m", "base");
      const b = g("rev-parse", "HEAD");
      fs.writeFileSync(path.join(repo, "named.ts"), "1");
      g("add", "-A");
      g("commit", "-q", "-m", "the commit COMMIT_SHA names");
      const named = g("rev-parse", "HEAD");
      fs.writeFileSync(path.join(repo, "later.ts"), "1");
      g("add", "-A");
      g("commit", "-q", "-m", "the checked-out commit");
      expect([...(delta([b], named, repo, { env: {} })[b]?.files ?? [])].sort()).toEqual(["later.ts", "named.ts"]);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe("deltaFor without a checkout (real git)", () => {
  let src: string;
  let dir: string;
  let base: string;
  let head: string;
  const run = (cwd: string, ...args: string[]): string => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

  beforeAll(() => {
    src = fs.mkdtempSync(path.join(os.tmpdir(), "uiverify-nocheckout-src-"));
    run(src, "init", "-q", "-b", "main");
    run(src, "config", "user.email", "t@t.t");
    run(src, "config", "user.name", "t");
    fs.writeFileSync(path.join(src, "a.ts"), "1");
    fs.writeFileSync(path.join(src, "package.json"), "{}");
    run(src, "add", "-A");
    run(src, "commit", "-q", "-m", "base");
    base = run(src, "rev-parse", "HEAD");
    fs.writeFileSync(path.join(src, "y.ts"), "1");
    run(src, "add", "-A");
    run(src, "commit", "-q", "-m", "head");
    head = run(src, "rev-parse", "HEAD");
    // The documented fork-PR upload: commits fetched as objects, HEAD pointed at them, nothing checked out.
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "uiverify-nocheckout-"));
    run(dir, "init", "-q");
    run(dir, "fetch", "-q", src, "main");
    run(dir, "update-ref", "HEAD", head);
  });
  afterAll(() => {
    fs.rmSync(src, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /** Would catch: an empty index read as "every tracked file deleted", which put the whole repo (and its
   *  lockfile) into every base's list and made every fork PR render in full. */
  it("adds nothing for an empty index, where no checkout exists to have edits", () => {
    expect(delta([base], head, dir, { env: {} })[base]).toEqual({ files: ["y.ts"], truncated: false });
  });

  /** Would catch: an empty index read as "no edits" when files are on disk — a checkout unstaged wholesale
   *  (`git rm -r --cached .`), where a file deleted since can't be seen at all. */
  it("reports every base unreadable for an empty index with files on disk", () => {
    const unstaged = fs.mkdtempSync(path.join(os.tmpdir(), "uiverify-unstaged-"));
    try {
      run(unstaged, "init", "-q");
      run(unstaged, "fetch", "-q", src, "main");
      run(unstaged, "update-ref", "HEAD", head);
      run(unstaged, "reset", "-q", "--hard", "HEAD");
      run(unstaged, "rm", "-r", "-q", "--cached", ".");
      fs.rmSync(path.join(unstaged, "a.ts"));
      expect(delta([base], head, unstaged, { env: {} })[base]).toEqual({ files: [], truncated: true, reason: "git-error" });
    } finally {
      fs.rmSync(unstaged, { recursive: true, force: true });
    }
  });
});

describe("prHeadShaFromCi on GitHub Actions", () => {
  const H = "a".repeat(40);
  const M = "b".repeat(40);
  const env = { GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "pull_request", GITHUB_SHA: M };
  const event = { pull_request: { number: 7, head: { sha: H } } };
  const prHeadShaFromEvent = (e: NodeJS.ProcessEnv, head: string, pr: number | null, read: () => unknown): string | null =>
    prHeadShaFromCi(e, head, [], pr, read);

  it("reads the payload only on a GitHub Actions pull_request or pull_request_target run", () => {
    let reads = 0;
    const read = (): unknown => {
      reads += 1;
      return event;
    };
    expect(prHeadShaFromEvent({ ...env, GITHUB_ACTIONS: undefined }, M, 7, read)).toBeNull();
    expect(prHeadShaFromEvent({ ...env, GITHUB_EVENT_NAME: "push" }, M, 7, read)).toBeNull();
    expect(prHeadShaFromEvent(env, M, null, read)).toBeNull();
    expect(reads).toBe(0);
    expect(prHeadShaFromEvent(env, M, 7, read)).toBe(H);
  });

  it("rejects a payload without a full lowercase head sha", () => {
    const at = (sha: unknown): string | null =>
      prHeadShaFromEvent(env, M, 7, () => ({ pull_request: { number: 7, head: { sha } } }));
    expect(at(H.toUpperCase())).toBeNull();
    expect(at(H.slice(0, 39))).toBeNull();
    expect(at(42)).toBeNull();
    expect(prHeadShaFromEvent(env, M, 7, () => ({ pull_request: { number: 7 } }))).toBeNull();
    expect(prHeadShaFromEvent(env, M, 7, () => null)).toBeNull();
  });
});

describe("forkRunFromCi", () => {
  const env = { GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "workflow_run" };
  const created = "2026-11-20T10:00:00Z";
  const payload = (run: Record<string, unknown> = {}, repository: unknown = { full_name: "acme/web" }) => ({
    workflow_run: { event: "pull_request", created_at: created, head_repository: { full_name: "someone/web" }, ...run },
    repository,
  });

  /** Would catch: the merge ref read for a `workflow_run` upload whose capture didn't render GitHub's test merge
   *  (a same-repo run, a `pull_request_target` run, a push), lending its build a base it never rendered. */
  it("names a fork's pull_request run, and nothing else", () => {
    expect(forkRunFromCi(env, 7, () => payload())).toEqual({ pr: 7, createdAt: new Date(created) });
    expect(forkRunFromCi(env, 7, () => payload({ head_repository: { full_name: "acme/web" } }))).toBeNull();
    expect(forkRunFromCi(env, 7, () => payload({ event: "pull_request_target" }))).toBeNull();
    expect(forkRunFromCi(env, 7, () => payload({ event: "push" }))).toBeNull();
    expect(forkRunFromCi(env, 7, () => payload({ head_repository: null }))).toBeNull();
    expect(forkRunFromCi(env, 7, () => payload({}, null))).toBeNull();
  });

  /** Would catch: a missing or unreadable run time taken as "now", which would pass any merge GitHub remade. */
  it("names nothing without the run's creation time", () => {
    expect(forkRunFromCi(env, 7, () => payload({ created_at: undefined }))).toBeNull();
    expect(forkRunFromCi(env, 7, () => payload({ created_at: "yesterday" }))).toBeNull();
    expect(forkRunFromCi(env, 7, () => payload({ created_at: 1_800_000_000 }))).toBeNull();
  });

  it("reads the payload only on a workflow_run upload for a pull request", () => {
    let reads = 0;
    const read = (): unknown => {
      reads += 1;
      return payload();
    };
    expect(forkRunFromCi({ ...env, GITHUB_EVENT_NAME: "pull_request" }, 7, read)).toBeNull();
    expect(forkRunFromCi(env, null, read)).toBeNull();
    expect(reads).toBe(0);
    expect(forkRunFromCi(env, 7, () => null)).toBeNull();
  });
});

describe("prHeadShaFromCi on Bitbucket and GitLab", () => {
  const C = "c".repeat(40);
  const T = "d".repeat(40);
  const MERGE = "e".repeat(40);
  const CHILD = "f".repeat(40);
  const bitbucket = { BITBUCKET_PR_ID: "12", BITBUCKET_COMMIT: C };
  const gitlab = { GITLAB_CI: "true", CI_MERGE_REQUEST_EVENT_TYPE: "merged_result", CI_MERGE_REQUEST_SOURCE_BRANCH_SHA: C };
  const never = (): unknown => {
    throw new Error("only GitHub Actions has an event payload");
  };

  /** Would catch: the proof dropped (any env-named commit sent), a single-parent child of C accepted as proof
   *  (a job that commits on top renders code C never had), or the COMMIT_SHA override check skipped. */
  it.each([
    { name: "Bitbucket, HEAD is the PR commit", env: bitbucket, head: C, parents: [T], want: C },
    { name: "Bitbucket, HEAD is a merge of it", env: bitbucket, head: MERGE, parents: [T, C], want: C },
    { name: "Bitbucket, HEAD is a plain child of it", env: bitbucket, head: CHILD, parents: [C], want: null },
    { name: "Bitbucket, a merge without it", env: bitbucket, head: MERGE, parents: [T, CHILD], want: null },
    { name: "Bitbucket off a PR", env: { BITBUCKET_COMMIT: C }, head: C, parents: [T], want: null },
    { name: "GitLab merged result", env: gitlab, head: MERGE, parents: [T, C], want: C },
    { name: "GitLab merge train", env: { ...gitlab, CI_MERGE_REQUEST_EVENT_TYPE: "merge_train" }, head: MERGE, parents: [T, C], want: C },
    { name: "GitLab detached MR pipeline", env: { ...gitlab, CI_MERGE_REQUEST_EVENT_TYPE: "detached" }, head: C, parents: [T], want: null },
    { name: "GitLab, a plain child", env: gitlab, head: CHILD, parents: [C], want: null },
    { name: "GitLab vars outside GitLab CI", env: { ...gitlab, GITLAB_CI: undefined }, head: C, parents: [T], want: null },
    { name: "a COMMIT_SHA override that isn't HEAD", env: { ...bitbucket, COMMIT_SHA: C }, head: MERGE, parents: [T, C], want: null },
    { name: "a short commit", env: { ...bitbucket, BITBUCKET_COMMIT: "c".repeat(12) }, head: "c".repeat(12), parents: [], want: null },
    { name: "no HEAD", env: bitbucket, head: null, parents: [], want: null },
  ])("$name", ({ env, head, parents, want }) => {
    expect(prHeadShaFromCi(env, head, parents, 12, never)).toBe(want);
  });

  it("parseCommitParents reads the parent lines of the header only", () => {
    const object = `tree ${T}\nparent ${C}\nparent ${MERGE}\nauthor a <a> 1 +0000\n\nparent ${CHILD} in the message\n`;
    expect(parseCommitParents(object)).toEqual([C, MERGE]);
    expect(parseCommitParents(`tree ${T}\nauthor a <a> 1 +0000\n\nroot`)).toEqual([]);
  });
});

/** Would catch: the parents read with `git log --format=%P`, which a depth-1 checkout leaves empty, so a
 *  CI merge on a shallow Bitbucket checkout could never prove its PR head. */
describe("collectGitMeta prHeadSha on a depth-1 merge checkout (real git)", () => {
  let root: string;
  beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "uiverify-bbmerge-"));
    const g = (cwd: string, ...args: string[]): string => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
    fs.mkdirSync(path.join(root, "src"));
    const src = path.join(root, "src");
    g(src, "init", "-q", "-b", "main");
    g(src, "config", "user.email", "t@t.t");
    g(src, "config", "user.name", "t");
    g(src, "commit", "--allow-empty", "-q", "-m", "base");
    g(src, "checkout", "-q", "-b", "feat");
    g(src, "commit", "--allow-empty", "-q", "-m", "pr head");
    g(src, "checkout", "-q", "main");
    g(src, "commit", "--allow-empty", "-q", "-m", "target");
    g(src, "merge", "-q", "--no-ff", "-m", "ci merge", "feat");
    g(root, "clone", "-q", "--depth=1", `file://${src}`, "co");
  });
  afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

  it("proves the PR head from the merge's own commit object", () => {
    const co = path.join(root, "co");
    const head = execFileSync("git", ["rev-parse", "feat"], { cwd: path.join(root, "src"), encoding: "utf8" }).trim();
    const meta = collectGitMeta(co, { BITBUCKET_PR_ID: "3", BITBUCKET_COMMIT: head, BITBUCKET_BRANCH: "feat" });
    expect(meta.parentShas).toEqual([]);
    expect(meta.prHeadSha).toBe(head);
  });
});

// The checkout shapes a real runner produces, over a real repo: B is the base tip, H the PR head, M
// GitHub's test merge of H into B, N a commit pushed onto the PR after the event was written.
describe("collectGitMeta prHeadSha (real git)", () => {
  let dir: string;
  let eventFile: string;
  let B: string;
  let H: string;
  let M: string;
  let N: string;
  const g = (...args: string[]): string => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
  const at = (sha: string, env: NodeJS.ProcessEnv): string | null => {
    g("checkout", "-q", "--detach", sha);
    return collectGitMeta(dir, env).prHeadSha;
  };
  const pr = (over: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
    GITHUB_ACTIONS: "true",
    GITHUB_EVENT_NAME: "pull_request",
    GITHUB_REF: "refs/pull/7/merge",
    GITHUB_HEAD_REF: "feat",
    GITHUB_SHA: M,
    GITHUB_EVENT_PATH: eventFile,
    ...over,
  });

  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "uiverify-prhead-"));
    g("init", "-q", "-b", "main");
    g("config", "user.email", "t@t.t");
    g("config", "user.name", "t");
    g("remote", "add", "origin", "https://github.com/acme/web.git");
    g("commit", "--allow-empty", "-q", "-m", "fork point");
    g("checkout", "-q", "-b", "feat");
    g("commit", "--allow-empty", "-q", "-m", "pr head");
    H = g("rev-parse", "HEAD");
    g("checkout", "-q", "main");
    g("commit", "--allow-empty", "-q", "-m", "base tip");
    B = g("rev-parse", "HEAD");
    g("merge", "-q", "--no-ff", "-m", "test merge", "feat");
    M = g("rev-parse", "HEAD");
    g("checkout", "-q", "feat");
    g("commit", "--allow-empty", "-q", "-m", "pushed after the event");
    N = g("rev-parse", "HEAD");
    eventFile = path.join(dir, "..", `${path.basename(dir)}-event.json`);
    fs.writeFileSync(eventFile, JSON.stringify({ pull_request: { number: 7, head: { sha: H } } }));
  });
  afterAll(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(eventFile, { force: true });
  });

  /** Would catch: the `HEAD === GITHUB_SHA` clause dropped, so the default pull_request checkout (the
   *  event's own test merge) reports no head and its check lands on the merge commit. */
  it("sends the head on the event's merge-ref checkout", () => {
    expect(at(M, pr())).toBe(H);
  });

  /** Would catch: the `HEAD === head.sha` clause dropped (a workflow that checks out the PR head). */
  it("sends the head on a head checkout", () => {
    expect(at(H, pr())).toBe(H);
    expect(at(H, pr({ COMMIT_SHA: H }))).toBe(H);
  });

  /** Would catch: the merge-commit clause applied to pull_request_target, whose GITHUB_SHA is the base tip
   *  the default checkout renders, so the check would name a head that was never rendered. */
  it("sends nothing on a pull_request_target base-tip checkout, even with PR_NUMBER set", () => {
    const target = pr({ GITHUB_EVENT_NAME: "pull_request_target", GITHUB_REF: "refs/heads/main", GITHUB_SHA: B, PR_NUMBER: "7" });
    expect(at(B, target)).toBeNull();
  });

  /** Would catch: the override clause dropped, or the commit match read from COMMIT_SHA instead of HEAD:
   *  here COMMIT_SHA names H while the tree on disk is the merge commit. */
  it("sends nothing when COMMIT_SHA differs from HEAD", () => {
    expect(at(M, pr({ COMMIT_SHA: H }))).toBeNull();
  });

  /** Would catch: accepting the payload's head whatever is checked out, after the PR moved past it. */
  it("sends nothing when the checkout is newer than the payload's head", () => {
    expect(at(N, pr())).toBeNull();
  });

  it("sends nothing when a COMMIT_SHA override matches neither the head nor the merge commit", () => {
    expect(at(N, pr({ COMMIT_SHA: N }))).toBeNull();
  });

  /** Would catch: the payload's PR number not compared with the PR the build reports. */
  it("sends nothing when the payload is for another PR", () => {
    expect(at(M, pr({ GITHUB_REF: "refs/pull/8/merge" }))).toBeNull();
  });

  it("sends nothing when the event file is missing or not JSON", () => {
    expect(at(M, pr({ GITHUB_EVENT_PATH: path.join(dir, "missing.json") }))).toBeNull();
    const bad = path.join(dir, "..", `${path.basename(dir)}-bad.json`);
    fs.writeFileSync(bad, "{not json");
    try {
      expect(at(M, pr({ GITHUB_EVENT_PATH: bad }))).toBeNull();
    } finally {
      fs.rmSync(bad, { force: true });
    }
    expect(at(M, pr({ GITHUB_EVENT_PATH: undefined }))).toBeNull();
  });

  /** Would catch: the GITHUB_ACTIONS gate dropped, so any CI that exports a stray event path reports a head. */
  it("sends nothing off GitHub Actions", () => {
    expect(at(M, pr({ GITHUB_ACTIONS: undefined }))).toBeNull();
  });

  /** Would catch: a detached checkout that names no branch registering `HEAD`, the refusal reported as a
   *  generic git failure, or the host's commit compared with `COMMIT_SHA` instead of the checkout. */
  it("refuses a detached checkout that nothing names a branch for", () => {
    g("checkout", "-q", "--detach", M);
    const refuse = (): unknown => collectGitMeta(dir, { GITHUB_ACTIONS: "true", GITHUB_REF: "refs/pull/7/merge", GITHUB_SHA: M });
    expect(refuse).toThrow(RefusalError);
    expect(refuse).toThrow("can't tell which branch this build is for");
    try {
      refuse();
    } catch (e) {
      expect(e instanceof RefusalError ? e.report : undefined).toEqual({ stage: "git", errorClass: "no_branch" });
    }
    expect(collectGitMeta(dir, { GITHUB_ACTIONS: "true", GITHUB_REF: "refs/heads/main", GITHUB_SHA: M }).branch).toBe("main");
    expect(() =>
      collectGitMeta(dir, { GITHUB_ACTIONS: "true", GITHUB_REF: "refs/heads/main", GITHUB_SHA: N, COMMIT_SHA: N }),
    ).toThrow("the checkout is a different commit");
  });
});

describe("collectGitMeta remotes (real git)", () => {
  let dir: string;
  const git = (...args: string[]): void => {
    execFileSync("git", args, { cwd: dir, stdio: "ignore" });
  };

  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "uiverify-git-remotes-"));
    git("init", "-q", "-b", "main");
    git("config", "user.email", "t@t.t");
    git("config", "user.name", "t");
    git("commit", "--allow-empty", "-q", "-m", "c0");
    git("remote", "add", "origin", "git@github.com:me/web.git");
  });
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  /** Would catch: a fork checkout never telling the server which repo it forked from. */
  it("reports the upstream remote's repo beside origin's, and nothing when there is no upstream", () => {
    expect(collectGitMeta(dir, {}).upstreamRepoFullName).toBeUndefined();
    git("remote", "add", "upstream", "https://github.com/acme/web.git");
    const meta = collectGitMeta(dir, {});
    expect(meta.repoFullName).toBe("me/web");
    expect(meta.upstreamRepoFullName).toBe("acme/web");
    expect(reportRemoteRepos(dir, {})).toEqual({ repoFullName: "me/web", upstreamRepoFullName: "acme/web" });
  });

  /** Would catch: the server treating a private GitLab or Bitbucket repo as GitHub's because the CLI sent no host,
   *  or a remote's token / port / path leaking into the host. */
  it.each<[string, string | null]>([
    ["git@github.com:me/web.git", "github.com"],
    ["ssh://git@ssh.github.com:443/me/web.git", "ssh.github.com"],
    ["https://gitlab-ci-token:SECRET@gitlab.com/me/web.git", "gitlab.com"],
    ["https://GitLab.com:8443/me/web", "gitlab.com"],
    ["http://proxy@127.0.0.1:41234/git/me/web", "127.0.0.1"],
    ["ssh://git@[::1]:2222/me/web.git", "::1"],
    ["git@bitbucket.org:me/web.git", "bitbucket.org"],
    ["/home/me/web", null],
    ["file:///home/me/web", null],
    ["file://127.0.0.1/srv/acme/web", null],
    ["file://fileserver/repos/web", null],
    ["C:\\src\\web", null],
    ["", null],
  ])("reads the host of the remote %s as %s", (remote, host) => {
    expect(parseHostFromRemote(remote)).toBe(host);
  });

  /** Would catch: a GitHub maintainer's `Host github-work` ssh alias reading as a non-GitHub host (it would lose the
   *  plan), or the resolver running for the common github.com remote or an https one. */
  it("resolves an ssh alias, but not for GitHub's own hosts or an https remote", () => {
    const asked: string[] = [];
    const resolve = (h: string) => {
      asked.push(h);
      return h === "github-work" ? "github.com" : h;
    };
    expect(parseHostFromRemote("git@github-work:me/web.git", resolve)).toBe("github.com");
    expect(parseHostFromRemote("ssh://git@github-work/me/web.git", resolve)).toBe("github.com");
    expect(parseHostFromRemote("git@github.com:me/web.git", resolve)).toBe("github.com");
    expect(parseHostFromRemote("https://gitlab.com/me/web.git", resolve)).toBe("gitlab.com");
    expect(asked).toEqual(["github-work", "github-work"]);
    expect(parseHostFromRemote("git@lab:me/web.git", (h) => h)).toBe("lab");
  });

  /** Runs `fn` with a stub `ssh` first on PATH, which maps `github-work` to github.com, fails for `broken`, and
   *  answers any other host as `<host>.via-ssh`; `fn` gets the stub's path. */
  function withStubSsh(fn: (ssh: string) => void): void {
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), "vt-ssh-"));
    const ssh = path.join(bin, "ssh");
    fs.writeFileSync(
      ssh,
      '#!/bin/sh\n[ "$3" = broken ] && exit 255\nh="$3.via-ssh"; [ "$3" = github-work ] && h=github.com\nprintf "user git\\nhostname %s\\nport 22\\n" "$h"\n',
      { mode: 0o755 },
    );
    const savedPath = process.env.PATH;
    process.env.PATH = `${bin}${path.delimiter}${savedPath ?? ""}`;
    try {
      fn(ssh);
    } finally {
      process.env.PATH = savedPath;
      fs.rmSync(bin, { recursive: true, force: true });
    }
  }

  /** Would catch: `ssh -G`'s `hostname` line misread, a missing or failing `ssh` throwing out of the upload instead of
   *  falling back to the alias, or a host that reads as an ssh option reaching `ssh`. */
  it("resolves an alias through ssh -G and falls back to it when ssh can't", () => {
    withStubSsh((ssh) => {
      expect(resolveSshHostAlias("github-work")).toBe("github.com");
      expect(resolveSshHostAlias("broken")).toBe("broken");
      expect(resolveSshHostAlias("-oProxyCommand=x")).toBe("-oProxyCommand=x");
      fs.rmSync(ssh);
      const savedPath = process.env.PATH;
      process.env.PATH = path.dirname(ssh);
      try {
        expect(resolveSshHostAlias("github-work")).toBe("github-work");
      } finally {
        process.env.PATH = savedPath;
      }
    });
  });

  /** Would catch: the upload no longer resolving an ssh alias (a GitHub maintainer's `git@github-work:` remote would
   *  then be sent as a non-GitHub host and lose the plan), or the failure report starting to send the host. */
  it("resolves origin's ssh alias for the upload, and the failure report names no host", () => {
    git("remote", "set-url", "origin", "git@github-work:me/web.git");
    try {
      withStubSsh(() => {
        expect(collectGitMeta(dir, {})).toMatchObject({ repoFullName: "me/web", repoHost: "github.com" });
        expect(reportRemoteRepos(dir, {})).not.toHaveProperty("repoHost");
      });
    } finally {
      git("remote", "set-url", "origin", "git@github.com:me/web.git");
    }
  });

  /** Would catch: the host coming from a different source than the repo name (a GitHub Actions run on GHES sent as
   *  github.com, an explicit UIVERIFY_REPO taking a mismatched origin's host), or the CI-named repos reading origin. */
  it("takes the host from the same source as the repo name", () => {
    const origin = "git@gitlab.com:me/web.git";
    const asked: string[][] = [];
    const read = (args: string[]): string | null => {
      asked.push(args);
      return args[0] === "remote" ? origin : null;
    };
    const host = (env: NodeJS.ProcessEnv) => remoteRepos(env, read).repoHost;
    expect(host({})).toBe("gitlab.com");
    expect(host({ UIVERIFY_REPO: "ME/web" })).toBe("gitlab.com");
    expect(host({ UIVERIFY_REPO: "other/repo" })).toBeNull();
    asked.length = 0;
    expect(host({ GITHUB_REPOSITORY: "acme/web" })).toBe("github.com");
    expect(host({ GITHUB_REPOSITORY: "acme/web", GITHUB_SERVER_URL: "https://ghe.acme.com" })).toBe("ghe.acme.com");
    expect(host({ BITBUCKET_REPO_FULL_NAME: "acme/web" })).toBe("bitbucket.org");
    expect(asked.filter((a) => a[0] === "remote")).toEqual([]);
    expect(remoteRepos({}, () => null)).toMatchObject({ repoFullName: "", repoHost: null });
  });

  /** Would catch: `origin/HEAD` of another repository being reported for the one register names. */
  it("says whether origin is the repository register names", () => {
    const read = (args: string[]): string | null => (args[0] === "remote" ? "git@github.com:me/web.git" : null);
    const originIsRepo = (env: NodeJS.ProcessEnv) => remoteRepos(env, read).originIsRepo;
    expect(originIsRepo({})).toBe(true);
    expect(originIsRepo({ UIVERIFY_REPO: "ME/web" })).toBe(true);
    expect(originIsRepo({ UIVERIFY_REPO: "other/repo" })).toBe(false);
    expect(originIsRepo({ GITHUB_REPOSITORY: "me/web" })).toBe(false);
    expect(remoteRepos({}, () => null).originIsRepo).toBe(false);
  });

  /** Would catch: a failure report naming a different repository than register would have (the server would
   *  then look for the wrong project). */
  it("names the repository the way register does, CI env first, without asking git for origin then", () => {
    const asked: string[][] = [];
    const read = (args: string[]): string | null => {
      asked.push(args);
      return args[0] === "remote" ? "git@github.com:me/web.git" : null;
    };
    expect(remoteRepos({ GITHUB_REPOSITORY: "acme/web" }, read)).toMatchObject({ repoFullName: "acme/web", upstreamRepoFullName: undefined });
    expect(asked).toEqual([["config", "--get", "remote.upstream.url"]]);
    expect(remoteRepos({}, read).repoFullName).toBe("me/web");
  });

  /** Would catch: the report's git read losing its timeout (a hung git would hold the exit up without limit)
   *  or its quiet stderr (git's own error printed into the user's output). */
  it.skipIf(process.platform === "win32")("gives up on a hung git within its timeout, printing nothing", () => {
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), "uiverify-fake-git-"));
    try {
      fs.writeFileSync(path.join(bin, "git"), "#!/bin/sh\necho 'fatal: hung' >&2\nsleep 5\n", { mode: 0o755 });
      const script = `import { reportRemoteRepos } from ${JSON.stringify(path.resolve(__dirname, "git.ts"))};
process.stdout.write(JSON.stringify(reportRemoteRepos(process.argv[1], {})));`;
      const started = Date.now();
      const child = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script, bin], {
        cwd: __dirname,
        env: { PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`, HOME: os.homedir() },
        encoding: "utf8",
      });
      expect(Date.now() - started).toBeLessThan(4500);
      expect(child.stderr).toBe("");
      expect(JSON.parse(child.stdout)).toEqual({ repoFullName: "" });
    } finally {
      fs.rmSync(bin, { recursive: true, force: true });
    }
  }, 20_000);

  it("reads nothing outside a checkout, without throwing", () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "uiverify-no-git-"));
    try {
      expect(reportRemoteRepos(outside, {})).toEqual({ repoFullName: "", upstreamRepoFullName: undefined });
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });
});

describe("detectDefaultBranch", () => {
  const origin = { repoFullName: "acme/web", originIsRepo: true };
  const event = (repository: unknown) => () => ({ repository });
  const noEvent = () => null;
  const originHead = (ref: string | null) => () => ref;
  const trunkHead = originHead("refs/remotes/origin/from-git");

  /** Would catch: a CI host's own answer lost to git's, or git run when CI already answered. */
  it.each<[string, NodeJS.ProcessEnv, () => unknown, string]>([
    ["GitHub Actions", { GITHUB_ACTIONS: "true" }, event({ full_name: "Acme/Web", default_branch: "master" }), "master"],
    ["GitLab", { GITLAB_CI: "true", CI_DEFAULT_BRANCH: "develop", CI_PROJECT_URL: "https://gitlab.com/group/acme/web" }, noEvent, "develop"],
    ["Buildkite", { BUILDKITE: "true", BUILDKITE_PIPELINE_DEFAULT_BRANCH: "trunk", BUILDKITE_REPO: "git@github.com:acme/web.git" }, noEvent, "trunk"],
  ])("takes %s's default branch without asking git", (_host, env, readEvent, branch) => {
    const asked: string[][] = [];
    const found = detectDefaultBranch(env, readEvent, (args) => (asked.push(args), "refs/remotes/origin/from-git"), origin);
    expect(found).toBe(branch);
    expect(asked).toEqual([]);
  });

  /** Would catch: a job uploading from a clone of another repository reporting that other repository's branch, or a
   *  CI variable exported off its host being believed. */
  it.each<[string, NodeJS.ProcessEnv, () => unknown]>([
    ["a GitHub event for another repository", { GITHUB_ACTIONS: "true" }, event({ full_name: "other/lib", default_branch: "master" })],
    ["a GitHub event with no repository", { GITHUB_ACTIONS: "true" }, noEvent],
    ["an event file off GitHub Actions", {}, event({ full_name: "acme/web", default_branch: "master" })],
    ["a GitLab project for another repository", { GITLAB_CI: "true", CI_DEFAULT_BRANCH: "develop", CI_PROJECT_URL: "https://gitlab.com/other/lib" }, noEvent],
    ["GitLab variables off GitLab", { CI_DEFAULT_BRANCH: "develop", CI_PROJECT_URL: "https://gitlab.com/acme/web" }, noEvent],
    ["a Buildkite pipeline for another repository", { BUILDKITE: "true", BUILDKITE_PIPELINE_DEFAULT_BRANCH: "trunk", BUILDKITE_REPO: "git@github.com:other/lib.git" }, noEvent],
    ["Buildkite variables off Buildkite", { BUILDKITE_PIPELINE_DEFAULT_BRANCH: "trunk", BUILDKITE_REPO: "git@github.com:acme/web.git" }, noEvent],
  ])("skips %s", (_case, env, readEvent) => {
    expect(detectDefaultBranch(env, readEvent, trunkHead, origin)).toBe("from-git");
  });

  /** Would catch: junk, or the literal `HEAD`, being sent as a branch name. */
  it.each(["", "   ", "HEAD", "two words", "bell\u0007", "x".repeat(256)])("treats %j as no answer", (value) => {
    const env = { GITLAB_CI: "true", CI_DEFAULT_BRANCH: value, CI_PROJECT_URL: "https://gitlab.com/acme/web" };
    expect(detectDefaultBranch(env, noEvent, originHead(null), origin)).toBeNull();
    expect(detectDefaultBranch({}, noEvent, originHead(`refs/remotes/origin/${value}`), origin)).toBeNull();
  });

  /** Would catch: a slashed branch name cut short, another remote's ref read as origin's, git asked about an origin
   *  that isn't the reported repository, or a branch reported with no repository named. */
  it("reads origin/HEAD only for the reported repository", () => {
    expect(detectDefaultBranch({}, noEvent, originHead("refs/remotes/origin/release/v2"), origin)).toBe("release/v2");
    expect(detectDefaultBranch({}, noEvent, originHead("refs/remotes/upstream/main"), origin)).toBeNull();
    expect(detectDefaultBranch({}, noEvent, originHead(null), origin)).toBeNull();
    expect(detectDefaultBranch({}, noEvent, trunkHead, { ...origin, originIsRepo: false })).toBeNull();
    const env = { GITLAB_CI: "true", CI_DEFAULT_BRANCH: "develop" };
    expect(detectDefaultBranch(env, noEvent, trunkHead, { repoFullName: "", originIsRepo: true })).toBeNull();
  });

  /** Would catch: a failed read throwing out of the upload. */
  it("answers null when a read throws", () => {
    const boom = () => {
      throw new Error("boom");
    };
    expect(detectDefaultBranch({}, noEvent, boom, origin)).toBeNull();
    expect(detectDefaultBranch({ GITHUB_ACTIONS: "true" }, boom, trunkHead, origin)).toBeNull();
  });
});

describe("collectGitMeta detectedDefaultBranch (real git)", () => {
  let root: string;
  let dir: string;
  const git = (cwd: string, ...args: string[]): void => {
    execFileSync("git", args, { cwd, stdio: "ignore" });
  };
  const eventFile = (event: unknown): string => {
    const file = path.join(root, "event.json");
    fs.writeFileSync(file, JSON.stringify(event));
    return file;
  };

  beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "uiverify-default-branch-"));
    const origin = path.join(root, "acme", "web.git");
    const seed = path.join(root, "seed");
    fs.mkdirSync(origin, { recursive: true });
    fs.mkdirSync(seed);
    git(origin, "init", "-q", "--bare", "-b", "master");
    git(seed, "init", "-q", "-b", "master");
    git(seed, "-c", "user.email=t@t.t", "-c", "user.name=t", "commit", "--allow-empty", "-q", "-m", "c0");
    git(seed, "push", "-q", origin, "master");
    dir = path.join(root, "clone");
    git(root, "clone", "-q", origin, dir);
    // On a feature branch, so the default branch can't come from the checkout's own.
    git(dir, "checkout", "-q", "-b", "feat");
  });
  afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

  it("reads the clone's origin/HEAD, and sends no key without it", () => {
    const meta = collectGitMeta(dir, {});
    expect(meta).toMatchObject({ branch: "feat", repoFullName: "acme/web", detectedDefaultBranch: "master" });
    expect(meta).not.toHaveProperty("originIsRepo");
    git(dir, "remote", "set-head", "origin", "--delete");
    try {
      expect(collectGitMeta(dir, {})).not.toHaveProperty("detectedDefaultBranch");
    } finally {
      git(dir, "remote", "set-head", "origin", "master");
    }
  });

  it("drops origin's answer when UIVERIFY_REPO names another repository", () => {
    expect(collectGitMeta(dir, { UIVERIFY_REPO: "other/repo" })).not.toHaveProperty("detectedDefaultBranch");
    expect(collectGitMeta(dir, { UIVERIFY_REPO: "Acme/Web" }).detectedDefaultBranch).toBe("master");
  });

  /** Would catch: collectGitMeta never handing detection the real event file, or falling back to git on a GitHub
   *  run, whose repository name didn't come from origin. */
  it("takes a GitHub Actions run's default branch from its event file", () => {
    const env = { GITHUB_ACTIONS: "true", GITHUB_REPOSITORY: "acme/web" };
    const named = eventFile({ repository: { full_name: "acme/web", default_branch: "trunk" } });
    expect(collectGitMeta(dir, { ...env, GITHUB_EVENT_PATH: named }).detectedDefaultBranch).toBe("trunk");
    expect(collectGitMeta(dir, { ...env, GITHUB_EVENT_PATH: eventFile({}) })).not.toHaveProperty("detectedDefaultBranch");
  });

  it("takes GitLab's CI_DEFAULT_BRANCH over origin/HEAD", () => {
    const env = { GITLAB_CI: "true", CI_DEFAULT_BRANCH: "develop", CI_PROJECT_URL: "https://gitlab.com/acme/web" };
    expect(collectGitMeta(dir, env).detectedDefaultBranch).toBe("develop");
  });

  /** Would catch: the default-branch read losing its time limit, or a git failure there failing the upload. */
  it.skipIf(process.platform === "win32").each([
    ["hangs", "exec sleep 30"],
    ["fails", "echo 'fatal: broken' >&2; exit 128"],
  ])("leaves the upload working when that one git call %s", (_how, onSymbolicRef) => {
    const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), "uiverify-stub-git-"));
    fs.writeFileSync(path.join(bin, "git"), `#!/bin/sh\nif [ "$1" = symbolic-ref ]; then ${onSymbolicRef}; fi\nexec "${real}" "$@"\n`, {
      mode: 0o755,
    });
    const { detectedDefaultBranch, ...without } = collectGitMeta(dir, {});
    const savedPath = process.env.PATH;
    process.env.PATH = `${bin}${path.delimiter}${savedPath ?? ""}`;
    try {
      const started = Date.now();
      const meta = collectGitMeta(dir, {});
      expect(Date.now() - started).toBeLessThan(20_000);
      expect(detectedDefaultBranch).toBe("master");
      expect(meta).toEqual(without);
    } finally {
      process.env.PATH = savedPath;
      fs.rmSync(bin, { recursive: true, force: true });
    }
  }, 60_000);
});

describe("parseCommitAuthor", () => {
  const T = "a".repeat(40);
  it("reads the author line from the commit header only", () => {
    const object = `tree ${T}\nauthor Pat Doe <pat@example.com> 1700000000 +0100\ncommitter CI <ci@example.com> 1 +0000\n\nauthor Mallory <m@x> 1 +0000\n`;
    expect(parseCommitAuthor(object)).toEqual({ name: "Pat Doe", email: "pat@example.com" });
  });

  it("keeps an empty name and drops an author with no email", () => {
    expect(parseCommitAuthor(`tree ${T}\nauthor <pat@example.com> 1 -0500\n\nm`)).toEqual({ name: "", email: "pat@example.com" });
    expect(parseCommitAuthor(`tree ${T}\nauthor Pat <> 1 +0000\n\nm`)).toBeNull();
    expect(parseCommitAuthor(`tree ${T}\n\nm`)).toBeNull();
  });
});

describe("ciActorFromEnv", () => {
  const gh = { GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "push", GITHUB_ACTOR: "pat", GITHUB_ACTOR_ID: "42" };

  const noEvent = (): unknown => {
    throw new Error("the payload is read only on a workflow_run");
  };
  const triggeredBy = (event: string) => (): unknown => ({ workflow_run: { event } });

  it("reads the actor of a GitHub Actions run", () => {
    expect(ciActorFromEnv(gh, noEvent)).toEqual({ id: "42", login: "pat" });
    expect(ciActorFromEnv({ ...gh, GITHUB_EVENT_NAME: "workflow_run" }, triggeredBy("pull_request"))).toEqual({ id: "42", login: "pat" });
  });

  /** Would catch: a workflow_run chained from a nightly run inheriting its actor, the last person to edit the cron,
   *  directly or through another workflow_run whose own trigger the payload doesn't name. */
  it("sends no actor on a workflow_run an automated run or another workflow_run triggered, or whose payload can't be read", () => {
    const chained = { ...gh, GITHUB_EVENT_NAME: "workflow_run" };
    expect(ciActorFromEnv(chained, triggeredBy("schedule"))).toBeNull();
    expect(ciActorFromEnv(chained, triggeredBy("repository_dispatch"))).toBeNull();
    expect(ciActorFromEnv(chained, triggeredBy("workflow_run"))).toBeNull();
    expect(ciActorFromEnv(chained, () => ({ workflow_run: {} }))).toBeNull();
    expect(ciActorFromEnv(chained, () => null)).toBeNull();
  });

  /** Would catch: the automated-event exclusion dropped, so the last person to edit the cron (or the owner of the
   *  token a scheduler dispatches with) owns every nightly build. */
  it("sends no actor on a scheduled or dispatched run, off GitHub Actions, or without a usable id", () => {
    expect(ciActorFromEnv({ ...gh, GITHUB_EVENT_NAME: "schedule" }, noEvent)).toBeNull();
    expect(ciActorFromEnv({ ...gh, GITHUB_EVENT_NAME: "repository_dispatch" }, noEvent)).toBeNull();
    expect(ciActorFromEnv({ ...gh, GITHUB_ACTIONS: undefined }, noEvent)).toBeNull();
    expect(ciActorFromEnv({ ...gh, GITHUB_ACTOR_ID: undefined }, noEvent)).toBeNull();
    expect(ciActorFromEnv({ ...gh, GITHUB_ACTOR_ID: "pat" }, noEvent)).toBeNull();
    expect(ciActorFromEnv({ ...gh, GITHUB_ACTOR: "" }, noEvent)).toBeNull();
  });

  /** Would catch: a GitHub Enterprise Server's own user ids sent as if they were github.com's. */
  it("sends no actor from a GitHub Enterprise Server", () => {
    expect(ciActorFromEnv({ ...gh, GITHUB_SERVER_URL: "https://github.com" }, noEvent)).toEqual({ id: "42", login: "pat" });
    expect(ciActorFromEnv({ ...gh, GITHUB_SERVER_URL: "https://ghe.acme.example" }, noEvent)).toBeNull();
  });
});

describe("prAuthorFromCi", () => {
  const gh = { GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "pull_request" };
  const event = (user: unknown, number = 7) => (): unknown => ({ pull_request: { number, user } });

  it("reads the PR's author from the event payload", () => {
    expect(prAuthorFromCi(gh, 7, event({ id: 42, login: "pat" }))).toEqual({ id: "42", login: "pat" });
  });

  /** Would catch: the payload's PR number not compared with the PR the build reports. */
  it("sends nothing for another PR's payload, off a PR, off GitHub Actions, or for a malformed user", () => {
    expect(prAuthorFromCi(gh, 8, event({ id: 42, login: "pat" }))).toBeNull();
    expect(prAuthorFromCi(gh, null, event({ id: 42, login: "pat" }))).toBeNull();
    expect(prAuthorFromCi({}, 7, event({ id: 42, login: "pat" }))).toBeNull();
    expect(prAuthorFromCi(gh, 7, event({ id: "42", login: "pat" }))).toBeNull();
    expect(prAuthorFromCi(gh, 7, event({ id: 1.5, login: "pat" }))).toBeNull();
    expect(prAuthorFromCi(gh, 7, event({ id: 42 }))).toBeNull();
    expect(prAuthorFromCi(gh, 7, event(null))).toBeNull();
    expect(prAuthorFromCi(gh, 7, () => null)).toBeNull();
    expect(prAuthorFromCi({ ...gh, GITHUB_SERVER_URL: "https://ghe.acme.example" }, 7, event({ id: 42, login: "pat" }))).toBeNull();
  });
});

// Each commit has its own author, so the test can tell which one was read: B is the base tip, H the PR head,
// M a merge of H into B (GitHub's test merge, or another CI's), P a push to main. Every env but the off-CI test's
// is a CI run (`CI`, or Azure Pipelines' `TF_BUILD`, which `isCi` also reads).
describe("collectGitMeta author, CI actor and PR author (real git)", () => {
  let root: string;
  let dir: string;
  let eventFile: string;
  let B: string;
  let H: string;
  let M: string;
  const g = (cwd: string, ...args: string[]): string => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const as = (name: string, email: string): string[] => ["-c", `user.name=${name}`, "-c", `user.email=${email}`];
  const at = (cwd: string, sha: string, env: NodeJS.ProcessEnv) => {
    g(cwd, "checkout", "-q", "--detach", sha);
    return collectGitMeta(cwd, env);
  };
  const pat = { name: "Pat Head", email: "pat@example.com" };
  const actor = { CI: "true", GITHUB_ACTOR: "sam", GITHUB_ACTOR_ID: "11" };
  const pr = (over: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
    GITHUB_ACTIONS: "true",
    GITHUB_EVENT_NAME: "pull_request",
    GITHUB_REF: "refs/pull/7/merge",
    GITHUB_HEAD_REF: "feat",
    GITHUB_SHA: M,
    GITHUB_EVENT_PATH: eventFile,
    ...actor,
    ...over,
  });

  beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "uiverify-author-"));
    dir = path.join(root, "src");
    fs.mkdirSync(dir);
    g(dir, "init", "-q", "-b", "main");
    g(dir, ...as("Fork Point", "fork@example.com"), "commit", "--allow-empty", "-q", "-m", "fork point");
    g(dir, "checkout", "-q", "-b", "feat");
    g(dir, ...as(pat.name, pat.email), "commit", "--allow-empty", "-q", "-m", "pr head");
    H = g(dir, "rev-parse", "HEAD");
    g(dir, "checkout", "-q", "main");
    g(dir, ...as("Base Tip", "base@example.com"), "commit", "--allow-empty", "-q", "-m", "base tip");
    B = g(dir, "rev-parse", "HEAD");
    g(dir, ...as("Merger", "merge@example.com"), "merge", "-q", "--no-ff", "-m", "test merge", "feat");
    M = g(dir, "rev-parse", "HEAD");
    g(dir, ...as("Pusher", "push@example.com"), "commit", "--allow-empty", "-q", "-m", "push");
    g(dir, "tag", "test-merge", M);
    g(root, "-c", "advice.detachedHead=false", "clone", "-q", "--depth=1", "--branch", "test-merge", `file://${dir}`, "shallow");
    eventFile = path.join(root, "event.json");
    fs.writeFileSync(eventFile, JSON.stringify({ pull_request: { number: 7, head: { sha: H }, user: { id: 22, login: "pat" } } }));
  });
  afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

  it("a push build sends the HEAD commit's author and the actor", () => {
    g(dir, "checkout", "-q", "main");
    const meta = collectGitMeta(dir, { GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "push", GITHUB_REF: "refs/heads/main", ...actor });
    expect(meta.author).toEqual({ name: "Pusher", email: "push@example.com" });
    expect(meta.ciActor).toEqual({ id: "11", login: "sam" });
    expect(meta.prAuthor).toBeUndefined();
  });

  /** Would catch: the author read from HEAD (GitHub's test merge) instead of the proven PR head. */
  it("a pull request run with full history sends the head commit's author, not the merge commit's", () => {
    const meta = at(dir, M, pr());
    expect(meta.prHeadSha).toBe(H);
    expect(meta.author).toEqual(pat);
    expect(meta.prAuthor).toEqual({ id: "22", login: "pat" });
    expect(meta.ciActor).toEqual({ id: "11", login: "sam" });
  });

  /** Would catch: a proven head missing from the checkout failing the collection, or taking the PR author and
   *  the actor down with it. */
  it("a shallow pull request checkout sends no author and still sends the PR author and the actor", () => {
    const meta = at(path.join(root, "shallow"), M, pr());
    expect(meta.prHeadSha).toBe(H);
    expect(meta.author).toBeUndefined();
    expect(meta.prAuthor).toEqual({ id: "22", login: "pat" });
    expect(meta.ciActor).toEqual({ id: "11", login: "sam" });
  });

  it("a scheduled run sends no actor", () => {
    g(dir, "checkout", "-q", "main");
    const meta = collectGitMeta(dir, { GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "schedule", GITHUB_REF: "refs/heads/main", ...actor });
    expect(meta.ciActor).toBeUndefined();
    expect(meta.author).toEqual({ name: "Pusher", email: "push@example.com" });
  });

  /** Would catch: falling back to HEAD on a GitHub pull request run whose head is unproven: here the default
   *  pull_request_target checkout, the base tip someone else wrote. */
  it("a GitHub pull request run with no proven head sends no author", () => {
    const target = pr({ GITHUB_EVENT_NAME: "pull_request_target", GITHUB_REF: "refs/heads/main", GITHUB_SHA: B, PR_NUMBER: "7" });
    const meta = at(dir, B, target);
    expect(meta.prHeadSha).toBeNull();
    expect(meta.author).toBeUndefined();
    expect(meta.prAuthor).toEqual({ id: "22", login: "pat" });
  });

  /** Would catch: another CI's merge of the PR with its target read as the commit under test. */
  it("on another CI's pull request run, a merge it can't prove sends no author, and a proven head sends its author", () => {
    const bitbucket = (commit: string): NodeJS.ProcessEnv => ({ CI: "true", BITBUCKET_PR_ID: "3", BITBUCKET_COMMIT: commit, BITBUCKET_BRANCH: "feat" });
    expect(at(dir, M, bitbucket("f".repeat(40))).author).toBeUndefined();
    expect(at(dir, M, bitbucket(H)).author).toEqual(pat);
    expect(at(dir, H, bitbucket(H)).author).toEqual(pat);
  });

  /** Would catch: the merge check keyed on a PR number, which Azure Pipelines, GitLab and Jenkins never give the
   *  CLI, so their merge of a PR with its target goes out as the author. */
  it("off GitHub Actions, a merge commit sends no author even when nothing names a pull request", () => {
    const azure = { TF_BUILD: "True", BRANCH: "feat" };
    expect(at(dir, M, azure).prNumber).toBeNull();
    expect(at(dir, M, azure).author).toBeUndefined();
    expect(at(dir, H, azure).author).toEqual(pat);
  });

  /** Would catch: the merge check skipped on GitHub Actions events other than pull_request, which still check out
   *  GitHub's test merge (`refs/pull/N/merge`) on a pull request review or a comment-triggered run. */
  it("on GitHub Actions, a merge commit outside a pull_request run sends no author", () => {
    const review = { ...actor, GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "pull_request_review", GITHUB_REF: "refs/pull/7/merge", GITHUB_SHA: M, BRANCH: "feat" };
    expect(at(dir, M, review).prNumber).toBe(7);
    expect(at(dir, M, review).author).toBeUndefined();
    expect(at(dir, M, { ...actor, GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "push", GITHUB_REF: "refs/heads/main", GITHUB_SHA: M }).author).toBeUndefined();
  });

  /** Would catch: collectGitMeta handing ciActorFromEnv a reader that never sees the real event file, so every
   *  workflow_run upload (the fork recipe's included) sends no actor, or a scheduled chain sends the cron's editor. */
  it("on a workflow_run, sends the actor only when the triggering run wasn't scheduled", () => {
    const run = (event: string): NodeJS.ProcessEnv => {
      const file = path.join(root, `workflow-run-${event}.json`);
      fs.writeFileSync(file, JSON.stringify({ workflow_run: { event } }));
      return { GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "workflow_run", GITHUB_REF: "refs/heads/main", GITHUB_EVENT_PATH: file, BRANCH: "feat", ...actor };
    };
    expect(at(dir, H, run("pull_request")).ciActor).toEqual({ id: "11", login: "sam" });
    expect(at(dir, H, run("schedule")).ciActor).toBeUndefined();
  });

  /** Would catch: an upload from a laptop naming the checked-out commit's author, who may be a colleague under
   *  the uploader's own uncommitted edits. */
  it("off CI, sends no author and no GitHub accounts", () => {
    const meta = at(dir, H, { BRANCH: "feat" });
    expect(meta.author).toBeUndefined();
    expect(meta.ciActor).toBeUndefined();
    expect(meta.prAuthor).toBeUndefined();
  });
});
