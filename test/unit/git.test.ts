import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { join, sep } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import {
  git,
  isGitRepo,
  gitPull,
  gitStatus,
  gitCommitAndPush,
  gitDiffFiles,
  formatSymlinkAwareDiff,
  renderContentDiff,
  renderSymlinkNotes,
  rewriteDiffPaths,
  type DiffSide,
  isPathIgnored,
  isGitPullNoOp,
  getGitPublishedPaths,
  getGitUnapprovedOutgoingPaths,
  checkGitUnapprovedOutgoingPaths,
} from "../../src/utils/git.js";
import { hashContent } from "../../src/utils/hash.js";

const TMP = join(tmpdir(), "rotunda-git-test");

function initGitRepo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init"], { cwd: dir });
}

function initGitRepoWithUser(dir: string): void {
  initGitRepo(dir);
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@test.com"], { cwd: dir });
}

function initBareRepo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "--bare"], { cwd: dir });
}

function cloneRepo(bare: string, dest: string): void {
  execFileSync("git", ["clone", bare, dest]);
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dest });
  execFileSync("git", ["config", "user.email", "test@test.com"], { cwd: dest });
}

function cleanup(): void {
  rmSync(TMP, { recursive: true, force: true });
}

function tryCreateFileSymlink(linkPath: string, targetPath: string): boolean {
  try {
    symlinkSync(targetPath, linkPath, "file");
    return true;
  } catch {
    return false;
  }
}

// --- isGitRepo ---

describe("isGitRepo", () => {
  beforeEach(() => rmSync(TMP, { recursive: true, force: true }));
  afterEach(cleanup);

  it("returns true for a git repository", async () => {
    const dir = join(TMP, "repo");
    initGitRepo(dir);
    assert.equal(await isGitRepo(dir), true);
  });

  it("returns false for a plain directory outside any repo", async () => {
    // Use OS temp dir to ensure we're outside the rotunda git repo
    const dir = join(tmpdir(), `rotunda-test-plain-${process.pid}`);
    mkdirSync(dir, { recursive: true });
    try {
      assert.equal(await isGitRepo(dir), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("returns false for a nonexistent directory", async () => {
    assert.equal(await isGitRepo(join(TMP, "does-not-exist")), false);
  });

  it("returns false for a subdirectory nested inside another git repo", async () => {
    const outer = join(TMP, "outer-repo");
    initGitRepo(outer);
    const inner = join(outer, "subdir", "deep");
    mkdirSync(inner, { recursive: true });
    assert.equal(await isGitRepo(inner), false);
  });

  // These guard against the historic "passes locally, fails on the GitHub
  // Windows runner" bug where isGitRepo did a raw string compare against
  // `git rev-parse --show-toplevel`. Locally tmpdir() is already the long
  // form; on the runner it returns the 8.3 short path (RUNNER~1\...), so a
  // naive compare fails. These cases reproduce that mismatch on any host.

  it("returns true when dir has a trailing separator", async () => {
    const dir = join(TMP, "trailing-sep-repo");
    initGitRepo(dir);
    assert.equal(await isGitRepo(dir + sep), true);
  });

  if (process.platform === "win32") {
    it("returns true on Windows when dir casing differs from the real path", async () => {
      const dir = join(TMP, "cased-repo");
      initGitRepo(dir);
      assert.equal(await isGitRepo(dir.toUpperCase()), true);
    });
  }
});

// --- gitPull ---

describe("gitPull", () => {
  const BARE = join(TMP, "bare");
  const CLONE_A = join(TMP, "clone-a");
  const CLONE_B = join(TMP, "clone-b");

  function initClones(): void {
    // Create bare remote with an initial commit
    initBareRepo(BARE);
    cloneRepo(BARE, CLONE_A);
    writeFileSync(join(CLONE_A, "seed.txt"), "initial");
    execFileSync("git", ["add", "."], { cwd: CLONE_A });
    execFileSync("git", ["commit", "-m", "initial"], { cwd: CLONE_A });
    execFileSync("git", ["push"], { cwd: CLONE_A });

    // Clone B is the test subject
    cloneRepo(BARE, CLONE_B);
  }

  beforeEach(cleanup);

  afterEach(cleanup);

  it("returns false when already up to date", async () => {
    initClones();
    const result = await gitPull(CLONE_B);
    assert.equal(result, false);
  });

  it("returns true when new changes are pulled", async () => {
    initClones();
    // Push a new commit from clone A
    writeFileSync(join(CLONE_A, "new-file.txt"), "hello");
    execFileSync("git", ["add", "."], { cwd: CLONE_A });
    execFileSync("git", ["commit", "-m", "add file"], { cwd: CLONE_A });
    execFileSync("git", ["push"], { cwd: CLONE_A });

    const result = await gitPull(CLONE_B);
    assert.equal(result, true);

    // Verify the file arrived
    const content = readFileSync(join(CLONE_B, "new-file.txt"), "utf-8");
    assert.equal(content, "hello");
  });

  it("throws when history has diverged (ff-only fails)", async () => {
    initClones();
    // Create divergent commits in both clones
    writeFileSync(join(CLONE_A, "file.txt"), "from A");
    execFileSync("git", ["add", "."], { cwd: CLONE_A });
    execFileSync("git", ["commit", "-m", "commit A"], { cwd: CLONE_A });
    execFileSync("git", ["push"], { cwd: CLONE_A });

    writeFileSync(join(CLONE_B, "file.txt"), "from B");
    execFileSync("git", ["add", "."], { cwd: CLONE_B });
    execFileSync("git", ["commit", "-m", "commit B"], { cwd: CLONE_B });

    await assert.rejects(() => gitPull(CLONE_B));
  });

  it("throws when there is no remote configured", async () => {
    const standalone = join(TMP, "standalone");
    initGitRepoWithUser(standalone);
    writeFileSync(join(standalone, "file.txt"), "x");
    execFileSync("git", ["add", "."], { cwd: standalone });
    execFileSync("git", ["commit", "-m", "init"], { cwd: standalone });

    await assert.rejects(() => gitPull(standalone));
  });
});

describe("isGitPullNoOp", () => {
  it("treats modern git 'Already up to date.' as a no-op", () => {
    assert.equal(isGitPullNoOp("Already up to date."), true);
  });

  it("treats legacy git 'Already up-to-date.' as a no-op", () => {
    assert.equal(isGitPullNoOp("Already up-to-date."), true);
  });

  it("reports changes when git fast-forwards", () => {
    const output = "Updating abc1234..def5678\nFast-forward\n seed.txt | 1 +\n";
    assert.equal(isGitPullNoOp(output), false);
  });
});

// --- gitStatus ---

describe("gitStatus", () => {
  const REPO = join(TMP, "status-repo");

  beforeEach(() => {
    rmSync(TMP, { recursive: true, force: true });
    initGitRepoWithUser(REPO);
    writeFileSync(join(REPO, "tracked.txt"), "original");
    execFileSync("git", ["add", "."], { cwd: REPO });
    execFileSync("git", ["commit", "-m", "init"], { cwd: REPO });
  });

  afterEach(cleanup);

  it("returns empty string for clean working tree", async () => {
    const status = await gitStatus(REPO, ["."]);
    assert.equal(status, "");
  });

  it("reports modified files", async () => {
    writeFileSync(join(REPO, "tracked.txt"), "changed");
    const status = await gitStatus(REPO, ["."]);
    assert.ok(status.includes("tracked.txt"));
    assert.ok(status.includes("M"));
  });

  it("reports untracked files", async () => {
    writeFileSync(join(REPO, "newfile.txt"), "new");
    const status = await gitStatus(REPO, ["."]);
    assert.ok(status.includes("newfile.txt"));
    assert.ok(status.includes("?"));
  });
});

// --- gitCommitAndPush ---

describe("gitCommitAndPush", () => {
  const REPO = join(TMP, "commit-repo");

  function initCommitRepo(): void {
    initGitRepoWithUser(REPO);
    writeFileSync(join(REPO, "init.txt"), "seed");
    execFileSync("git", ["add", "."], { cwd: REPO });
    execFileSync("git", ["commit", "-m", "seed"], { cwd: REPO });
  }

  beforeEach(cleanup);

  afterEach(cleanup);

  it("stages and commits specified files", async () => {
    initCommitRepo();
    writeFileSync(join(REPO, "a.txt"), "aaa");
    writeFileSync(join(REPO, "b.txt"), "bbb");

    await gitCommitAndPush(REPO, ["a.txt", "b.txt"], "add two files", false);

    // Verify commit exists
    const log = execFileSync("git", ["log", "--oneline", "-1"], { cwd: REPO }).toString();
    assert.ok(log.includes("add two files"));

    // Verify working tree is clean
    const status = await gitStatus(REPO, ["."]);
    assert.equal(status, "");
  });

  it("only stages specified paths, not other dirty files", async () => {
    initCommitRepo();
    writeFileSync(join(REPO, "staged.txt"), "yes");
    writeFileSync(join(REPO, "unstaged.txt"), "no");

    await gitCommitAndPush(REPO, ["staged.txt"], "partial commit", false);

    // unstaged.txt should still be untracked
    const status = await gitStatus(REPO, ["."]);
    assert.ok(status.includes("unstaged.txt"), "unstaged.txt should remain untracked");

    // Verify staged.txt is tracked and clean by checking git show
    const show = execFileSync("git", ["show", "--name-only", "--format=", "HEAD"], {
      cwd: REPO,
    }).toString().trim();
    assert.ok(show.includes("staged.txt"), "staged.txt should be in the commit");
  });

  it("recovers from CRLF-safe staging errors with one-off git config only", async () => {
    initCommitRepo();
    execFileSync("git", ["config", "--local", "core.autocrlf", "true"], { cwd: REPO });
    execFileSync("git", ["config", "--local", "core.safecrlf", "true"], { cwd: REPO });
    writeFileSync(join(REPO, "lf-only.txt"), "one\ntwo\n");

    await gitCommitAndPush(REPO, ["lf-only.txt"], "commit lf file", false);

    const log = execFileSync("git", ["log", "--oneline", "-1"], { cwd: REPO }).toString();
    assert.ok(log.includes("commit lf file"));
    const repoAutocrlf = execFileSync("git", ["config", "--local", "--get", "core.autocrlf"], {
      cwd: REPO,
    }).toString().trim();
    const repoSafecrlf = execFileSync("git", ["config", "--local", "--get", "core.safecrlf"], {
      cwd: REPO,
    }).toString().trim();
    assert.equal(repoAutocrlf, "true");
    assert.equal(repoSafecrlf, "true");
  });

  it("scopes commit to requested paths and leaves unrelated staged files staged", async () => {
    initCommitRepo();
    writeFileSync(join(REPO, "unrelated.txt"), "user staged work\n");
    execFileSync("git", ["add", "unrelated.txt"], { cwd: REPO });
    writeFileSync(join(REPO, "managed.txt"), "rotunda work\n");

    const result = await gitCommitAndPush(REPO, ["managed.txt"], "managed commit", false);

    assert.deepEqual(result, { committedPaths: ["managed.txt"], pushed: false });
    const committed = execFileSync("git", ["show", "--name-only", "--format=", "HEAD"], {
      cwd: REPO,
    }).toString().trim().split(/\r?\n/);
    assert.deepEqual(committed, ["managed.txt"]);

    const stillStaged = execFileSync("git", ["diff", "--cached", "--name-only"], {
      cwd: REPO,
    }).toString().trim().split(/\r?\n/);
    assert.deepEqual(stillStaged, ["unrelated.txt"]);
  });

  it("does not treat a missing upstream as a push no-op on retry", async () => {
    initCommitRepo();
    writeFileSync(join(REPO, "local-only.txt"), "v1\n");

    await assert.rejects(
      () => gitCommitAndPush(REPO, ["local-only.txt"], "first try", true),
    );

    // Retry after local commit already landed: still no remote/upstream, so push must still fail.
    await assert.rejects(
      () => gitCommitAndPush(REPO, ["local-only.txt"], "retry", true),
    );
  });

  it("commits both paths of a rename without leaving the deleted source staged", async () => {
    initCommitRepo();
    const content = "line 1\nline 2\nline 3\nline 4\nline 5\n";
    writeFileSync(join(REPO, "old-name.txt"), content);
    execFileSync("git", ["add", "old-name.txt"], { cwd: REPO });
    execFileSync("git", ["commit", "-m", "add old-name"], { cwd: REPO });

    rmSync(join(REPO, "old-name.txt"));
    writeFileSync(join(REPO, "new-name.txt"), content);

    const result = await gitCommitAndPush(REPO, ["old-name.txt", "new-name.txt"], "rename file", false);

    assert.deepEqual(
      [...result.committedPaths].sort(),
      ["new-name.txt", "old-name.txt"],
    );
    assert.equal(await gitStatus(REPO, ["."]), "");
    const staged = execFileSync("git", ["diff", "--cached", "--name-only"], { cwd: REPO }).toString().trim();
    assert.equal(staged, "");
  });

  it("uses literal pathspecs so bracket filenames like [a].md do not commit an unrelated staged a.md", async () => {
    initCommitRepo();
    writeFileSync(join(REPO, "a.md"), "unrelated v1\n");
    writeFileSync(join(REPO, "[a].md"), "bracket v1\n");
    execFileSync("git", ["--literal-pathspecs", "add", "--", "a.md", "[a].md"], { cwd: REPO });
    execFileSync("git", ["commit", "-m", "add literal fixtures"], { cwd: REPO });

    // User edits and stages unrelated a.md; rotunda edits [a].md.
    writeFileSync(join(REPO, "a.md"), "unrelated staged v2\n");
    execFileSync("git", ["add", "--", "a.md"], { cwd: REPO });
    writeFileSync(join(REPO, "[a].md"), "bracket v2\n");

    const result = await gitCommitAndPush(REPO, ["[a].md"], "update bracket file", false);

    assert.deepEqual(result, { committedPaths: ["[a].md"], pushed: false });
    const committed = execFileSync("git", ["show", "--name-only", "--format=", "HEAD"], {
      cwd: REPO,
    }).toString().trim().split(/\r?\n/);
    assert.deepEqual(committed, ["[a].md"]);

    const stillStaged = execFileSync("git", ["diff", "--cached", "--name-only"], {
      cwd: REPO,
    }).toString().trim().split(/\r?\n/);
    assert.deepEqual(stillStaged, ["a.md"]);
  });

  it("getGitPublishedPaths rejects untracked files even when status.showUntrackedFiles is no", async () => {
    const bare = join(TMP, "published-bare.git");
    const clone = join(TMP, "published-clone");
    mkdirSync(bare, { recursive: true });
    execFileSync("git", ["init", "--bare", "-b", "main", bare]);
    execFileSync("git", ["init", "-b", "main", clone]);
    execFileSync("git", ["config", "user.email", "test@rotunda.dev"], { cwd: clone });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: clone });
    execFileSync("git", ["remote", "add", "origin", bare], { cwd: clone });
    writeFileSync(join(clone, "tracked.txt"), "v1\n");
    execFileSync("git", ["add", "tracked.txt"], { cwd: clone });
    execFileSync("git", ["commit", "-m", "init"], { cwd: clone });
    execFileSync("git", ["push", "-u", "origin", "main"], { cwd: clone });

    // Disable untracked files in git config, then add an untracked file.
    execFileSync("git", ["config", "--local", "status.showUntrackedFiles", "no"], { cwd: clone });
    writeFileSync(join(clone, "untracked.txt"), "never committed\n");

    const published = await getGitPublishedPaths(clone, ["tracked.txt", "untracked.txt"]);
    assert.equal(published.has("tracked.txt"), true);
    assert.equal(
      published.has("untracked.txt"),
      false,
      "Untracked file must never be marked published when status.showUntrackedFiles=no",
    );
  });

  it("getGitUnapprovedOutgoingPaths catches side-branch commits hidden behind a merge that keeps approved bytes", async () => {
    const bare = join(TMP, "merge-bare.git");
    const clone = join(TMP, "merge-clone");
    mkdirSync(bare, { recursive: true });
    execFileSync("git", ["init", "--bare", "-b", "main", bare]);
    execFileSync("git", ["init", "-b", "main", clone]);
    execFileSync("git", ["config", "user.email", "test@rotunda.dev"], { cwd: clone });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: clone });
    execFileSync("git", ["remote", "add", "origin", bare], { cwd: clone });
    writeFileSync(join(clone, "a.txt"), "v1\n");
    execFileSync("git", ["add", "a.txt"], { cwd: clone });
    execFileSync("git", ["commit", "-m", "init"], { cwd: clone });
    execFileSync("git", ["push", "-u", "origin", "main"], { cwd: clone });

    // Side branch commits unapproved v3-side; main commits approved v2 and merges side keeping v2.
    execFileSync("git", ["checkout", "-b", "side"], { cwd: clone });
    writeFileSync(join(clone, "a.txt"), "v3-side\n");
    execFileSync("git", ["add", "a.txt"], { cwd: clone });
    execFileSync("git", ["commit", "-m", "side unapproved v3"], { cwd: clone });

    execFileSync("git", ["checkout", "main"], { cwd: clone });
    writeFileSync(join(clone, "a.txt"), "v2\n");
    execFileSync("git", ["add", "a.txt"], { cwd: clone });
    execFileSync("git", ["commit", "-m", "approved v2"], { cwd: clone });
    execFileSync("git", ["merge", "-s", "ours", "side", "-m", "merge keeping v2"], { cwd: clone });

    const unapproved = await getGitUnapprovedOutgoingPaths(clone, [
      { path: "a.txt", expectedHash: hashContent("v2\n") },
    ]);
    assert.equal(
      unapproved.has("a.txt"),
      true,
      "Side-branch unapproved commit merged with -s ours must be detected in outgoing graph",
    );
  });

  it("getGitUnapprovedOutgoingPaths blocks unapproved commits when upstream is not configured", async () => {
    const bare = join(TMP, "no-upstream-bare.git");
    const clone = join(TMP, "no-upstream-clone");
    mkdirSync(bare, { recursive: true });
    execFileSync("git", ["init", "--bare", "-b", "main", bare]);
    execFileSync("git", ["init", "-b", "main", clone]);
    execFileSync("git", ["config", "user.email", "test@rotunda.dev"], { cwd: clone });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: clone });
    execFileSync("git", ["config", "push.autoSetupRemote", "true"], { cwd: clone });
    execFileSync("git", ["remote", "add", "origin", bare], { cwd: clone });
    writeFileSync(join(clone, "a.txt"), "v1\n");
    execFileSync("git", ["add", "a.txt"], { cwd: clone });
    execFileSync("git", ["commit", "-m", "init"], { cwd: clone });
    execFileSync("git", ["push", "origin", "main"], { cwd: clone });

    // No @{u} upstream is configured, yet push.autoSetupRemote=true would publish local commits.
    writeFileSync(join(clone, "a.txt"), "v3-unapproved\n");
    execFileSync("git", ["add", "a.txt"], { cwd: clone });
    execFileSync("git", ["commit", "-m", "unapproved v3"], { cwd: clone });
    writeFileSync(join(clone, "a.txt"), "v2\n");
    execFileSync("git", ["add", "a.txt"], { cwd: clone });
    execFileSync("git", ["commit", "-m", "restore v2"], { cwd: clone });

    const unapproved = await getGitUnapprovedOutgoingPaths(clone, [
      { path: "a.txt", expectedHash: hashContent("v2\n") },
    ]);
    assert.equal(
      unapproved.has("a.txt"),
      true,
      "Unapproved outgoing commit must be detected even when @{u} is not configured",
    );
  });

  it("getGitUnapprovedOutgoingPaths checks the actual push destination across multiple remotes", async () => {
    const privateBare = join(TMP, "two-remote-private.git");
    const publicBare = join(TMP, "two-remote-public.git");
    const clone = join(TMP, "two-remote-clone");
    mkdirSync(privateBare, { recursive: true });
    mkdirSync(publicBare, { recursive: true });
    execFileSync("git", ["init", "--bare", "-b", "main", privateBare]);
    execFileSync("git", ["init", "--bare", "-b", "main", publicBare]);
    execFileSync("git", ["init", "-b", "main", clone]);
    execFileSync("git", ["config", "user.email", "test@rotunda.dev"], { cwd: clone });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: clone });
    execFileSync("git", ["remote", "add", "private", privateBare], { cwd: clone });
    execFileSync("git", ["remote", "add", "origin", publicBare], { cwd: clone });

    writeFileSync(join(clone, "a.txt"), "v1\n");
    execFileSync("git", ["add", "a.txt"], { cwd: clone });
    execFileSync("git", ["commit", "-m", "init"], { cwd: clone });
    execFileSync("git", ["push", "origin", "main"], { cwd: clone });
    execFileSync("git", ["push", "private", "main"], { cwd: clone });

    // Commit unapproved v3 then restore v2, and push ONLY to the private remote.
    writeFileSync(join(clone, "a.txt"), "v3-private-only\n");
    execFileSync("git", ["add", "a.txt"], { cwd: clone });
    execFileSync("git", ["commit", "-m", "unapproved v3"], { cwd: clone });
    writeFileSync(join(clone, "a.txt"), "v2\n");
    execFileSync("git", ["add", "a.txt"], { cwd: clone });
    execFileSync("git", ["commit", "-m", "restore v2"], { cwd: clone });
    execFileSync("git", ["push", "private", "main"], { cwd: clone });

    // Case 1: No @{u}, push targets origin (default/pushDefault). Private already has v3,
    // so HEAD --not --remotes would wrongly skip v3 even though origin does not have it.
    execFileSync("git", ["config", "remote.pushDefault", "origin"], { cwd: clone });
    const unapprovedNoUpstream = await getGitUnapprovedOutgoingPaths(clone, [
      { path: "a.txt", expectedHash: hashContent("v2\n") },
    ]);
    assert.equal(
      unapprovedNoUpstream.has("a.txt"),
      true,
      "Unapproved commit pushed only to private remote must still block push to origin (no @{u})",
    );

    // Case 2: Triangular workflow where @{u} tracks private/main (up to date) while
    // remote.pushDefault targets origin (which does not have v3).
    execFileSync("git", ["branch", "--set-upstream-to=private/main", "main"], { cwd: clone });
    const unapprovedTriangular = await getGitUnapprovedOutgoingPaths(clone, [
      { path: "a.txt", expectedHash: hashContent("v2\n") },
    ]);
    assert.equal(
      unapprovedTriangular.has("a.txt"),
      true,
      "Triangular workflow pushing to origin must detect unapproved commit already on @{u}=private/main",
    );
  });

  it("getGitUnapprovedOutgoingPaths blocks when remote pushurl differs from fetch url", async () => {
    const fetchBare = join(TMP, "pushurl-fetch.git");
    const pushBare = join(TMP, "pushurl-target.git");
    const clone = join(TMP, "pushurl-clone");
    mkdirSync(fetchBare, { recursive: true });
    mkdirSync(pushBare, { recursive: true });
    execFileSync("git", ["init", "--bare", "-b", "main", fetchBare]);
    execFileSync("git", ["init", "--bare", "-b", "main", pushBare]);
    execFileSync("git", ["init", "-b", "main", clone]);
    execFileSync("git", ["config", "user.email", "test@rotunda.dev"], { cwd: clone });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: clone });
    execFileSync("git", ["remote", "add", "origin", fetchBare], { cwd: clone });

    writeFileSync(join(clone, "a.txt"), "v1\n");
    execFileSync("git", ["add", "a.txt"], { cwd: clone });
    execFileSync("git", ["commit", "-m", "init"], { cwd: clone });
    execFileSync("git", ["push", "-u", "origin", "main"], { cwd: clone });
    execFileSync("git", ["push", pushBare, "main"], { cwd: clone });

    // Commit unapproved v3 then restore v2, and push ONLY to the fetch URL
    // so refs/remotes/origin/main (and @{push}) includes v3 even though pushurl does not.
    writeFileSync(join(clone, "a.txt"), "v3-fetch-only\n");
    execFileSync("git", ["add", "a.txt"], { cwd: clone });
    execFileSync("git", ["commit", "-m", "unapproved v3"], { cwd: clone });
    writeFileSync(join(clone, "a.txt"), "v2\n");
    execFileSync("git", ["add", "a.txt"], { cwd: clone });
    execFileSync("git", ["commit", "-m", "restore v2"], { cwd: clone });
    execFileSync("git", ["push", "origin", "main"], { cwd: clone });

    // Now configure remote.origin.pushurl to point to the separate push target repo.
    execFileSync("git", ["remote", "set-url", "--push", "origin", pushBare], { cwd: clone });

    const unapproved = await getGitUnapprovedOutgoingPaths(clone, [
      { path: "a.txt", expectedHash: hashContent("v2\n") },
    ]);
    assert.equal(
      unapproved.has("a.txt"),
      true,
      "Must fail closed when remote pushurl differs from fetch url so fetch-side refs cannot mask unapproved commits",
    );
  });

  it("getGitUnapprovedOutgoingPaths detects unapproved commits when the push remote was rewound past a stale tracking ref", async () => {
    const bare = join(TMP, "rewound-bare.git");
    const clone = join(TMP, "rewound-clone");
    mkdirSync(bare, { recursive: true });
    execFileSync("git", ["init", "--bare", "-b", "main", bare]);
    execFileSync("git", ["init", "-b", "main", clone]);
    execFileSync("git", ["config", "user.email", "test@rotunda.dev"], { cwd: clone });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: clone });
    execFileSync("git", ["remote", "add", "origin", bare], { cwd: clone });

    writeFileSync(join(clone, "a.txt"), "v1\n");
    execFileSync("git", ["add", "a.txt"], { cwd: clone });
    execFileSync("git", ["commit", "-m", "init"], { cwd: clone });
    execFileSync("git", ["push", "-u", "origin", "main"], { cwd: clone });
    const baseSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: clone }).toString().trim();

    // Commit unapproved v3 then restore v2 and push to origin so local refs/remotes/origin/main advances.
    writeFileSync(join(clone, "a.txt"), "v3-unapproved\n");
    execFileSync("git", ["add", "a.txt"], { cwd: clone });
    execFileSync("git", ["commit", "-m", "unapproved v3"], { cwd: clone });
    writeFileSync(join(clone, "a.txt"), "v2\n");
    execFileSync("git", ["add", "a.txt"], { cwd: clone });
    execFileSync("git", ["commit", "-m", "restore v2"], { cwd: clone });
    execFileSync("git", ["push", "origin", "main"], { cwd: clone });

    // Rewind the bare push remote back to baseSha WITHOUT fetching in clone,
    // leaving clone's cached refs/remotes/origin/main (and @{push}) stale at v2.
    execFileSync("git", [`--git-dir=${bare}`, "update-ref", "refs/heads/main", baseSha]);

    const unapproved = await getGitUnapprovedOutgoingPaths(clone, [
      { path: "a.txt", expectedHash: hashContent("v2\n") },
    ]);
    assert.equal(
      unapproved.has("a.txt"),
      true,
      "Stale local tracking ref must not hide unapproved v3 commit after push remote was rewound",
    );
  });

  it("blocks multi-ref push configurations (push.default=matching and custom remote.push) even when @{push} resolves", async () => {
    for (const mode of ["matching", "custom-refspec"] as const) {
      const bare = join(TMP, `multiref-${mode}-bare.git`);
      const clone = join(TMP, `multiref-${mode}-clone`);
      mkdirSync(bare, { recursive: true });
      execFileSync("git", ["init", "--bare", "-b", "main", bare]);
      execFileSync("git", ["init", "-b", "main", clone]);
      execFileSync("git", ["config", "user.email", "test@rotunda.dev"], { cwd: clone });
      execFileSync("git", ["config", "user.name", "Test"], { cwd: clone });
      execFileSync("git", ["remote", "add", "origin", bare], { cwd: clone });

      writeFileSync(join(clone, "a.txt"), "v1\n");
      execFileSync("git", ["add", "a.txt"], { cwd: clone });
      execFileSync("git", ["commit", "-m", "init"], { cwd: clone });
      execFileSync("git", ["push", "-u", "origin", "main"], { cwd: clone });

      // Create a second branch "other", push it, then add an unpushed commit on it.
      execFileSync("git", ["checkout", "-b", "other"], { cwd: clone });
      execFileSync("git", ["push", "-u", "origin", "other"], { cwd: clone });
      const otherRemoteBefore = execFileSync("git", [`--git-dir=${bare}`, "rev-parse", "refs/heads/other"]).toString().trim();
      writeFileSync(join(clone, "other.txt"), "unapproved other branch commit\n");
      execFileSync("git", ["add", "other.txt"], { cwd: clone });
      execFileSync("git", ["commit", "-m", "unpushed on other"], { cwd: clone });

      execFileSync("git", ["checkout", "main"], { cwd: clone });
      if (mode === "matching") {
        execFileSync("git", ["config", "push.default", "matching"], { cwd: clone });
      } else {
        execFileSync("git", ["config", "--add", "remote.origin.push", "refs/heads/main:refs/heads/main"], { cwd: clone });
        execFileSync("git", ["config", "--add", "remote.origin.push", "refs/heads/other:refs/heads/other"], { cwd: clone });
      }

      // Confirm @{push} resolves to origin/main in this setup.
      const resolvedPush = execFileSync("git", ["rev-parse", "--symbolic-full-name", "@{push}"], { cwd: clone }).toString().trim();
      assert.equal(resolvedPush, "refs/remotes/origin/main");

      // Commit an approved edit on main; verification must still fail closed under multi-ref config.
      writeFileSync(join(clone, "a.txt"), "v2\n");
      execFileSync("git", ["add", "a.txt"], { cwd: clone });
      execFileSync("git", ["commit", "-m", "approved v2"], { cwd: clone });

      const unapproved = await getGitUnapprovedOutgoingPaths(clone, [
        { path: "a.txt", expectedHash: hashContent("v2\n") },
      ]);
      assert.equal(
        unapproved.has("a.txt"),
        true,
        `${mode}: must fail closed when multi-ref push configuration is active even if @{push} resolves`,
      );

      // Publishing via gitCommitAndPush must refuse and must NOT advance the second branch on the remote.
      writeFileSync(join(clone, "a.txt"), "v3\n");
      await assert.rejects(
        () => gitCommitAndPush(clone, ["a.txt"], "update a", true),
        /single verified Git push destination/i,
        `${mode}: gitCommitAndPush must refuse multi-ref push configuration`,
      );

      const otherRemoteAfter = execFileSync("git", [`--git-dir=${bare}`, "rev-parse", "refs/heads/other"]).toString().trim();
      assert.equal(
        otherRemoteAfter,
        otherRemoteBefore,
        `${mode}: second branch 'other' on remote must remain unchanged`,
      );
    }
  });

  it("preserves push.default=simple refusal when local branch tracks a differently named branch on the same remote", async () => {
    const bare = join(TMP, "simple-mismatch-bare.git");
    const clone = join(TMP, "simple-mismatch-clone");
    mkdirSync(bare, { recursive: true });
    execFileSync("git", ["init", "--bare", "-b", "main", bare]);
    execFileSync("git", ["init", "-b", "main", clone]);
    execFileSync("git", ["config", "user.email", "test@rotunda.dev"], { cwd: clone });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: clone });
    execFileSync("git", ["remote", "add", "origin", bare], { cwd: clone });

    writeFileSync(join(clone, "a.txt"), "v1\n");
    execFileSync("git", ["add", "a.txt"], { cwd: clone });
    execFileSync("git", ["commit", "-m", "init"], { cwd: clone });
    execFileSync("git", ["push", "-u", "origin", "main"], { cwd: clone });

    // Create local branch "feat" tracking same-remote "origin/main" under push.default=simple.
    execFileSync("git", ["checkout", "-b", "feat", "--track", "origin/main"], { cwd: clone });
    execFileSync("git", ["config", "push.default", "simple"], { cwd: clone });

    writeFileSync(join(clone, "a.txt"), "v2\n");
    execFileSync("git", ["add", "a.txt"], { cwd: clone });
    execFileSync("git", ["commit", "-m", "feat edit"], { cwd: clone });

    const unapproved = await getGitUnapprovedOutgoingPaths(clone, [
      { path: "a.txt", expectedHash: hashContent("v2\n") },
    ]);
    assert.equal(
      unapproved.has("a.txt"),
      true,
      "push.default=simple with mismatched same-remote upstream must fail closed",
    );

    writeFileSync(join(clone, "a.txt"), "v3\n");
    await assert.rejects(
      () => gitCommitAndPush(clone, ["a.txt"], "update on mismatched simple branch", true),
      /single verified Git push destination/i,
      "gitCommitAndPush must refuse instead of creating an unintended refs/heads/feat",
    );

    const remoteFeat = execFileSync("git", [`--git-dir=${bare}`, "show-ref"]).toString();
    assert.equal(
      remoteFeat.includes("refs/heads/feat"),
      false,
      "Remote must not have unintended refs/heads/feat created",
    );
  });

  it("does not publish reachable annotated tags when push.followTags is enabled", async () => {
    const bare = join(TMP, "followtags-bare.git");
    const clone = join(TMP, "followtags-clone");
    mkdirSync(bare, { recursive: true });
    execFileSync("git", ["init", "--bare", "-b", "main", bare]);
    execFileSync("git", ["init", "-b", "main", clone]);
    execFileSync("git", ["config", "user.email", "test@rotunda.dev"], { cwd: clone });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: clone });
    execFileSync("git", ["config", "push.followTags", "true"], { cwd: clone });
    execFileSync("git", ["remote", "add", "origin", bare], { cwd: clone });

    writeFileSync(join(clone, "a.txt"), "v1\n");
    execFileSync("git", ["add", "a.txt"], { cwd: clone });
    execFileSync("git", ["commit", "-m", "init"], { cwd: clone });
    execFileSync("git", ["push", "-u", "origin", "main"], { cwd: clone });

    // Create a local annotated tag on HEAD before rotunda commits and pushes.
    execFileSync("git", ["tag", "-a", "v0.1.0-local", "-m", "local annotated tag"], { cwd: clone });

    writeFileSync(join(clone, "a.txt"), "v2\n");
    const result = await gitCommitAndPush(clone, ["a.txt"], "update a", true);
    assert.equal(result.pushed, true);

    const remoteTags = execFileSync("git", [`--git-dir=${bare}`, "tag", "-l"]).toString().trim();
    assert.equal(
      remoteTags,
      "",
      "Reachable annotated tag must remain absent on remote even when push.followTags=true",
    );
  });

  it("pushes to create an absent destination branch even when another remote branch already contains HEAD", async () => {
    const bare = join(TMP, "absent-branch-bare.git");
    const clone = join(TMP, "absent-branch-clone");
    mkdirSync(bare, { recursive: true });
    execFileSync("git", ["init", "--bare", "-b", "main", bare]);
    execFileSync("git", ["init", "-b", "main", clone]);
    execFileSync("git", ["config", "user.email", "test@rotunda.dev"], { cwd: clone });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: clone });
    execFileSync("git", ["remote", "add", "origin", bare], { cwd: clone });

    writeFileSync(join(clone, "a.txt"), "v1\n");
    execFileSync("git", ["add", "a.txt"], { cwd: clone });
    execFileSync("git", ["commit", "-m", "init"], { cwd: clone });
    execFileSync("git", ["push", "-u", "origin", "main"], { cwd: clone });

    // Create a new local branch "feat" at the exact same commit as origin/main (no upstream set).
    execFileSync("git", ["checkout", "-b", "feat"], { cwd: clone });

    // Retry with no uncommitted changes: HEAD is already on origin/main,
    // but refs/heads/feat does not exist on origin yet and must be created.
    const result = await gitCommitAndPush(clone, ["a.txt"], "retry create feat", true);
    assert.equal(result.pushed, true, "Must push to create absent destination branch refs/heads/feat");

    const remoteRefs = execFileSync("git", [`--git-dir=${bare}`, "show-ref"]).toString();
    assert.equal(
      remoteRefs.includes("refs/heads/feat"),
      true,
      "Remote must now contain refs/heads/feat",
    );
  });

  it("preserves fast-forward requirement and never force-overwrites a diverged remote branch", async () => {
    const bare = join(TMP, "ff-preserve-bare.git");
    const clone = join(TMP, "ff-preserve-clone");
    mkdirSync(bare, { recursive: true });
    execFileSync("git", ["init", "--bare", "-b", "main", bare]);
    execFileSync("git", ["init", "-b", "main", clone]);
    execFileSync("git", ["config", "user.email", "test@rotunda.dev"], { cwd: clone });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: clone });
    execFileSync("git", ["remote", "add", "origin", bare], { cwd: clone });

    writeFileSync(join(clone, "a.txt"), "v1\n");
    execFileSync("git", ["add", "a.txt"], { cwd: clone });
    execFileSync("git", ["commit", "-m", "init"], { cwd: clone });
    execFileSync("git", ["push", "-u", "origin", "main"], { cwd: clone });

    writeFileSync(join(clone, "a.txt"), "v2-remote\n");
    execFileSync("git", ["add", "a.txt"], { cwd: clone });
    execFileSync("git", ["commit", "-m", "remote commit"], { cwd: clone });
    execFileSync("git", ["push", "origin", "main"], { cwd: clone });
    const remoteTipSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: clone }).toString().trim();

    // Reset local clone back one commit so local history diverges from remoteTipSha
    // while remoteTipSha still exists locally in the object database.
    execFileSync("git", ["reset", "--hard", "HEAD~1"], { cwd: clone });
    writeFileSync(join(clone, "a.txt"), "v2-local-diverged\n");

    await assert.rejects(
      () =>
        gitCommitAndPush(clone, ["a.txt"], "diverged local edit", true, {
          remote: "origin",
          branch: "main",
          destinationTipSha: remoteTipSha,
          outgoingRangeArgs: [`${remoteTipSha}..HEAD`],
        }),
      /non-fast-forward/i,
      "Must reject non-fast-forward push even when verifiedTarget matches remote tip",
    );

    const remoteTipAfter = execFileSync("git", [`--git-dir=${bare}`, "rev-parse", "refs/heads/main"]).toString().trim();
    assert.equal(
      remoteTipAfter,
      remoteTipSha,
      "Diverged remote branch must remain untouched and never be force-overwritten",
    );
  });

  it("rejects push when HEAD changes between outgoing-history verification and push", async () => {
    const bare = join(TMP, "head-move-bare.git");
    const clone = join(TMP, "head-move-clone");
    mkdirSync(bare, { recursive: true });
    execFileSync("git", ["init", "--bare", "-b", "main", bare]);
    execFileSync("git", ["init", "-b", "main", clone]);
    execFileSync("git", ["config", "user.email", "test@rotunda.dev"], { cwd: clone });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: clone });
    execFileSync("git", ["remote", "add", "origin", bare], { cwd: clone });

    writeFileSync(join(clone, "a.txt"), "v1\n");
    execFileSync("git", ["add", "a.txt"], { cwd: clone });
    execFileSync("git", ["commit", "-m", "init"], { cwd: clone });
    execFileSync("git", ["push", "-u", "origin", "main"], { cwd: clone });
    const baseSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: clone }).toString().trim();

    // Approved commit v2 locally ahead of origin/main.
    writeFileSync(join(clone, "a.txt"), "v2\n");
    execFileSync("git", ["add", "a.txt"], { cwd: clone });
    execFileSync("git", ["commit", "-m", "approved v2"], { cwd: clone });

    const check = await checkGitUnapprovedOutgoingPaths(clone, [
      { path: "a.txt", expectedHash: hashContent("v2\n") },
    ]);
    assert.equal(check.unapprovedPaths.size, 0);
    assert.ok(check.verifiedTarget, "Expected verifiedTarget from outgoing-history check");

    // Concurrent local commit changes HEAD after verification and before push.
    writeFileSync(join(clone, "a.txt"), "v3-unchecked\n");
    execFileSync("git", ["add", "a.txt"], { cwd: clone });
    execFileSync("git", ["commit", "-m", "unchecked v3"], { cwd: clone });

    await assert.rejects(
      () => gitCommitAndPush(clone, ["a.txt"], "retry", true, check.verifiedTarget ?? undefined),
      /HEAD changed|history verification/i,
      "Must reject push when HEAD changed after outgoing-history verification",
    );

    const remoteTipAfter = execFileSync("git", [`--git-dir=${bare}`, "rev-parse", "refs/heads/main"]).toString().trim();
    assert.equal(
      remoteTipAfter,
      baseSha,
      "Remote must remain at baseSha and must NOT receive unchecked HEAD commit",
    );
  });
});

// --- isPathIgnored ---

describe("isPathIgnored", () => {
  const REPO = join(TMP, "ignore-repo");

  beforeEach(cleanup);

  afterEach(cleanup);

  it("returns true for a path ignored by .gitignore", async () => {
    initGitRepo(REPO);
    writeFileSync(join(REPO, ".gitignore"), ".rotunda/\n");
    assert.equal(await isPathIgnored(".rotunda/state.json", REPO), true);
  });

  it("returns true for a directory pattern when probing a child file", async () => {
    initGitRepo(REPO);
    writeFileSync(join(REPO, ".gitignore"), "build/\n");
    assert.equal(await isPathIgnored("build/output.js", REPO), true);
  });

  it("returns false for a path not matched by any ignore rule", async () => {
    initGitRepo(REPO);
    writeFileSync(join(REPO, ".gitignore"), "node_modules/\n");
    assert.equal(await isPathIgnored("src/index.ts", REPO), false);
  });

  it("returns false when .gitignore is empty/absent", async () => {
    initGitRepo(REPO);
    assert.equal(await isPathIgnored(".rotunda/state.json", REPO), false);
  });

  it("returns false for a non-git directory rather than throwing", async () => {
    const plain = join(tmpdir(), `rotunda-test-noignore-${process.pid}`);
    mkdirSync(plain, { recursive: true });
    try {
      assert.equal(await isPathIgnored("anything", plain), false);
    } finally {
      rmSync(plain, { recursive: true, force: true });
    }
  });

  it("respects negation patterns", async () => {
    initGitRepo(REPO);
    // Note: gitignore can only negate files/dirs whose PARENT is not ignored.
    // Use file glob (not dir) so negation actually applies.
    writeFileSync(join(REPO, ".gitignore"), "*.log\n!keep.log\n");
    assert.equal(await isPathIgnored("other.log", REPO), true);
    assert.equal(await isPathIgnored("keep.log", REPO), false);
  });
});

// --- gitDiffFiles ---

describe("gitDiffFiles", () => {
  beforeEach(() => rmSync(TMP, { recursive: true, force: true }));
  afterEach(cleanup);

  it("returns diff output for different files", async () => {
    mkdirSync(TMP, { recursive: true });
    const f1 = join(TMP, "old.txt");
    const f2 = join(TMP, "new.txt");
    writeFileSync(f1, "line one\n");
    writeFileSync(f2, "line two\n");

    const diff = await gitDiffFiles(f1, f2);
    assert.ok(diff.length > 0, "diff should not be empty");
    assert.ok(diff.includes("-line one"), "diff should show removed line");
    assert.ok(diff.includes("+line two"), "diff should show added line");
  });

  it("returns empty string for identical files", async () => {
    mkdirSync(TMP, { recursive: true });
    const f1 = join(TMP, "same1.txt");
    const f2 = join(TMP, "same2.txt");
    writeFileSync(f1, "same content\n");
    writeFileSync(f2, "same content\n");

    const diff = await gitDiffFiles(f1, f2);
    assert.equal(diff, "");
  });

  it("returns diff output for CRLF-vs-LF differences even when core.autocrlf is true", async () => {
    mkdirSync(TMP, { recursive: true });
    const repoFile = join(TMP, "crlf.txt");
    const localFile = join(TMP, "lf.txt");
    writeFileSync(repoFile, "first line\r\nsecond line\r\n");
    writeFileSync(localFile, "first line\nsecond line\n");

    const prevCount = process.env.GIT_CONFIG_COUNT;
    const prevKey = process.env.GIT_CONFIG_KEY_0;
    const prevVal = process.env.GIT_CONFIG_VALUE_0;
    process.env.GIT_CONFIG_COUNT = "1";
    process.env.GIT_CONFIG_KEY_0 = "core.autocrlf";
    process.env.GIT_CONFIG_VALUE_0 = "true";
    try {
      const diff = await gitDiffFiles(repoFile, localFile);
      assert.ok(diff.includes("@@ -1,2 +1,2 @@"), `expected hunk header, got: ${JSON.stringify(diff)}`);
      assert.ok(diff.includes("-first line\r\n"), "expected CRLF removed line");
      assert.ok(diff.includes("+first line\n"), "expected LF added line");
    } finally {
      if (prevCount === undefined) {
        delete process.env.GIT_CONFIG_COUNT;
      } else {
        process.env.GIT_CONFIG_COUNT = prevCount;
      }
      if (prevKey === undefined) {
        delete process.env.GIT_CONFIG_KEY_0;
      } else {
        process.env.GIT_CONFIG_KEY_0 = prevKey;
      }
      if (prevVal === undefined) {
        delete process.env.GIT_CONFIG_VALUE_0;
      } else {
        process.env.GIT_CONFIG_VALUE_0 = prevVal;
      }
    }
  });
});

describe("renderContentDiff", () => {
  beforeEach(() => rmSync(TMP, { recursive: true, force: true }));
  afterEach(cleanup);

  it("renders dereferenced content for a local symlink without file mode noise", async (t) => {
    mkdirSync(TMP, { recursive: true });
    const repoFile = join(TMP, "repo-claude.md");
    const authorityFile = join(TMP, "copilot-instructions.md");
    const localLink = join(TMP, "CLAUDE.md");

    writeFileSync(repoFile, "repo line\nshared\n");
    writeFileSync(authorityFile, "local line\nshared\n");
    if (!tryCreateFileSymlink(localLink, authorityFile)) {
      t.skip("file symlink creation is not available in this environment");
      return;
    }

    const diff = await renderContentDiff(repoFile, localLink, {
      file1Role: "repo",
      file2Role: "local",
    });

    assert.ok(diff.includes("(local is symlink ->"), diff);
    assert.ok(diff.includes(repoFile), diff);
    assert.ok(diff.includes(localLink), diff);
    assert.ok(diff.includes("-repo line"), diff);
    assert.ok(diff.includes("+local line"), diff);
    assert.ok(!diff.includes("deleted file mode"), diff);
    assert.ok(!diff.includes("new file mode 120000"), diff);
    assert.ok(!diff.includes("rotunda-diff-"), diff);
  });

  it("renders dereferenced content for a repo symlink and annotates the repo side", async (t) => {
    mkdirSync(TMP, { recursive: true });
    const repoAuthority = join(TMP, "repo-authority.md");
    const repoLink = join(TMP, "repo-link.md");
    const localFile = join(TMP, "local-file.md");

    writeFileSync(repoAuthority, "repo authoritative\n");
    writeFileSync(localFile, "local authoritative\n");
    if (!tryCreateFileSymlink(repoLink, repoAuthority)) {
      t.skip("file symlink creation is not available in this environment");
      return;
    }

    const diff = await renderContentDiff(repoLink, localFile, {
      file1Role: "repo",
      file2Role: "local",
    });

    assert.ok(diff.includes("(repo is symlink ->"), diff);
    assert.ok(diff.includes(repoLink), diff);
    assert.ok(diff.includes(localFile), diff);
    assert.ok(diff.includes("-repo authoritative"), diff);
    assert.ok(diff.includes("+local authoritative"), diff);
    assert.ok(!diff.includes("deleted file mode"), diff);
    assert.ok(!diff.includes("new file mode 120000"), diff);
    assert.ok(!diff.includes("rotunda-diff-"), diff);
  });
});

describe("symlink diff formatting helpers", () => {
  it("renders symlink notes with normalized targets", () => {
    const sides: DiffSide[] = [
      {
        path: "C:\\repo\\file.txt",
        role: "local",
        isSymlink: true,
        target: "C:/authority/file.txt",
      },
      {
        path: "C:\\repo\\other.txt",
        role: "repo",
        isSymlink: false,
      },
    ];

    assert.deepEqual(renderSymlinkNotes(sides), [
      "  (local is symlink -> C:/authority/file.txt)",
    ]);
  });

  it("rewrites raw, escaped, and slash-normalized temp paths in diff headers", () => {
    const diff = [
      'diff --git "a/C:\\\\Temp\\\\rotunda-diff-abc\\\\left" "b/C:/Temp/rotunda-diff-abc/right"',
      '--- "a/C:\\Temp\\rotunda-diff-abc\\left"',
      '+++ "b/C:\\\\Temp\\\\rotunda-diff-abc\\\\right"',
    ].join("\n");

    const rewritten = rewriteDiffPaths(diff, [
      { from: "C:\\Temp\\rotunda-diff-abc\\left", to: "C:\\repo\\left.txt" },
      { from: "C:\\Temp\\rotunda-diff-abc\\right", to: "C:\\repo\\right.txt" },
    ]);

    assert.ok(rewritten.includes('diff --git "a/C:\\repo\\left.txt" "b/C:\\repo\\right.txt"'), rewritten);
    assert.ok(rewritten.includes('--- "a/C:\\repo\\left.txt"'), rewritten);
    assert.ok(rewritten.includes('+++ "b/C:\\repo\\right.txt"'), rewritten);
    assert.ok(!rewritten.includes("rotunda-diff-abc"), rewritten);
  });

  it("combines symlink notes with rewritten diff output", () => {
    const sides: DiffSide[] = [
      { path: "C:\\repo\\linked.txt", role: "local", isSymlink: true, target: "C:/authority/linked.txt" },
      { path: "C:\\repo\\repo.txt", role: "repo", isSymlink: false },
    ];
    const diff = 'diff --git "a/C:\\\\tmp\\\\left" "b/C:\\\\tmp\\\\right"\n-line one\n+line two\n';

    const formatted = formatSymlinkAwareDiff(diff, sides, [
      { from: "C:\\tmp\\left", to: "C:\\repo\\repo.txt" },
      { from: "C:\\tmp\\right", to: "C:\\repo\\linked.txt" },
    ]);

    assert.ok(formatted.startsWith("  (local is symlink -> C:/authority/linked.txt)"), formatted);
    assert.ok(formatted.includes('diff --git "a/C:\\repo\\repo.txt" "b/C:\\repo\\linked.txt"'), formatted);
    assert.ok(formatted.includes("-line one"), formatted);
    assert.ok(formatted.includes("+line two"), formatted);
  });

  it("returns notes only when symlink-aware content diff is otherwise empty", () => {
    const sides: DiffSide[] = [
      { path: "C:\\repo\\linked.txt", role: "repo", isSymlink: true, target: "C:/authority/linked.txt" },
      { path: "C:\\repo\\local.txt", role: "local", isSymlink: false },
    ];

    const formatted = formatSymlinkAwareDiff("", sides, []);

    assert.equal(formatted, "  (repo is symlink -> C:/authority/linked.txt)");
  });
});

// --- git (low-level) ---

describe("git helper", () => {
  const REPO = join(TMP, "git-helper-repo");

  beforeEach(() => {
    rmSync(TMP, { recursive: true, force: true });
    initGitRepo(REPO);
  });

  afterEach(cleanup);

  it("returns stdout and stderr from git commands", async () => {
    const result = await git(["status"], REPO);
    assert.ok(typeof result.stdout === "string");
    assert.ok(typeof result.stderr === "string");
  });

  it("throws for invalid git commands", async () => {
    await assert.rejects(() => git(["not-a-real-command"], REPO));
  });

  it("treats exit code 1 from diff subcommand as valid even after -c options", async () => {
    const f1 = join(TMP, "diff-opt-1.txt");
    const f2 = join(TMP, "diff-opt-2.txt");
    writeFileSync(f1, "alpha\n");
    writeFileSync(f2, "beta\n");

    const result = await git(
      ["-c", "core.autocrlf=false", "diff", "--no-index", "--no-color", "--", f1, f2],
      REPO,
    );
    assert.ok(result.stdout.includes("-alpha"), result.stdout);
    assert.ok(result.stdout.includes("+beta"), result.stdout);
  });
});
