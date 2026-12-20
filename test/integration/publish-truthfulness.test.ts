import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, readFileSync, rmSync, mkdtempSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { isSodaAvailable, runSoda, runCliWithStatus } from "./publish-helpers.js";

let TMP: string;

function setupLocalOnlyRepo() {
  const DOTFILES = join(TMP, "dotfiles");
  const LOCAL = join(TMP, "local");

  mkdirSync(join(DOTFILES, "config"), { recursive: true });
  mkdirSync(join(DOTFILES, ".rotunda"), { recursive: true });
  mkdirSync(LOCAL, { recursive: true });

  execFileSync("git", ["init", "-b", "main"], { cwd: DOTFILES });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: DOTFILES });
  execFileSync("git", ["config", "user.email", "test@test.com"], { cwd: DOTFILES });

  writeFileSync(
    join(DOTFILES, "rotunda.json"),
    JSON.stringify({
      version: 1,
      roots: [{
        name: "config",
        local: LOCAL,
        repo: "config",
        include: ["**"],
        exclude: [],
      }],
      globalExclude: [".git"],
    }),
  );
  writeFileSync(join(DOTFILES, "config", "settings.json"), '{"theme":"dark"}');
  execFileSync("git", ["add", "."], { cwd: DOTFILES });
  execFileSync("git", ["commit", "-m", "init"], { cwd: DOTFILES });
  return { DOTFILES, LOCAL };
}

describe("publish failure truthfulness", () => {
  beforeEach(() => {
    TMP = mkdtempSync(join(tmpdir(), "rotunda-publish-truth-"));
  });
  afterEach(() => {
    if (TMP) {
      rmSync(TMP, { recursive: true, force: true });
    }
  });

  it("exits non-zero and warns instead of printing Sync complete when publish fails", () => {
    const { DOTFILES, LOCAL } = setupLocalOnlyRepo();
    writeFileSync(join(LOCAL, "new-local.txt"), "hello\n");

    const { status, output } = runCliWithStatus(["sync", "-y"], DOTFILES);

    assert.equal(status, 1, `Expected exit code 1 when publish fails, got ${status}:\n${output}`);
    assert.ok(
      output.includes("Sync finished with unpublished repo changes."),
      `Expected truthful unpublished warning:\n${output}`,
    );
    assert.ok(
      !output.includes("Sync complete."),
      `Should not print Sync complete when publish fails:\n${output}`,
    );
  });

  it("commits uppercase edits and renamed files with zero rotunda leftovers in a soda repo", { skip: !isSodaAvailable() }, () => {
    const sodaTmp = mkdtempSync(join(tmpdir(), "rotunda-soda-e2e-"));
    try {
      const bare = join(sodaTmp, "bare");
      const dotfiles = join(sodaTmp, "dotfiles");
      const local = join(sodaTmp, "local");
      const verifyClone = join(sodaTmp, "verify");

      mkdirSync(bare, { recursive: true });
      execFileSync("git", ["init", "--bare", "-b", "main"], { cwd: bare });
      execFileSync("git", ["clone", bare, dotfiles]);
      execFileSync("git", ["config", "user.name", "Test"], { cwd: dotfiles });
      execFileSync("git", ["config", "user.email", "test@test.com"], { cwd: dotfiles });

      mkdirSync(join(dotfiles, "config"), { recursive: true });
      mkdirSync(join(dotfiles, ".rotunda"), { recursive: true });
      mkdirSync(local, { recursive: true });

      writeFileSync(
        join(dotfiles, "rotunda.json"),
        JSON.stringify({
          version: 1,
          vcs: "soda",
          roots: [{
            name: "config",
            local,
            repo: "config",
            include: ["**"],
            exclude: [],
          }],
          globalExclude: [".git", ".sd"],
        }),
      );

      const moveBody = "line 1\nline 2\nline 3\nline 4\nline 5\n";
      writeFileSync(join(dotfiles, ".gitignore"), ".rotunda/\n");
      writeFileSync(join(dotfiles, "config", "SKILL.md"), "skill v1\n");
      writeFileSync(join(dotfiles, "config", "design-system.md"), moveBody);
      writeFileSync(join(dotfiles, "unrelated.md"), "unrelated v1\n");
      execFileSync("git", ["add", "."], { cwd: dotfiles });
      execFileSync("git", ["commit", "-m", "init"], { cwd: dotfiles });
      execFileSync("git", ["push", "-u", "origin", "main"], { cwd: dotfiles });

      // Seed local mirror and state via initial pull/sync, then adopt soda.
      runSoda(["init"], dotfiles);
      const initSync = runCliWithStatus(["sync", "-y"], dotfiles);
      assert.equal(initSync.status, 0, `Initial sync failed:\n${initSync.output}`);

      // Reproduce the dotfiles failure mode:
      // 1) Uppercase path edited locally
      // 2) File moved locally (delete + add with identical content -> sd status action="move")
      // 3) Unrelated dirty edit directly in dotfiles worktree
      writeFileSync(join(local, "SKILL.md"), "skill v2\n");
      mkdirSync(join(local, "design"), { recursive: true });
      writeFileSync(join(local, "design", "system.md"), moveBody);
      rmSync(join(local, "design-system.md"));
      writeFileSync(join(dotfiles, "unrelated.md"), "unrelated v2\n");
      runSoda(["assign", "-c", "user-wip", "unrelated.md"], dotfiles);

      const syncRes = runCliWithStatus(["sync", "-y"], dotfiles);
      assert.equal(syncRes.status, 0, `Soda sync failed:\n${syncRes.output}`);
      assert.ok(syncRes.output.includes("Committed and pushed"), syncRes.output);
      assert.ok(syncRes.output.includes("Sync complete."), syncRes.output);

      const status = JSON.parse(runSoda(["status"], dotfiles)) as {
        ok: boolean;
        data: { files: Array<{ path: string; cl: string }> };
      };
      assert.equal(status.ok, true);
      assert.deepEqual(
        status.data.files.map((f) => `${f.cl}:${f.path.toLowerCase()}`),
        ["user-wip:unrelated.md"],
        `Expected unrelated.md to stay in user-wip, got: ${JSON.stringify(status.data.files)}`,
      );

      execFileSync("git", ["clone", bare, verifyClone]);
      assert.equal(
        readFileSync(join(verifyClone, "config", "SKILL.md"), "utf-8").replace(/\r\n/g, "\n"),
        "skill v2\n",
      );
      assert.equal(existsSync(join(verifyClone, "config", "design", "system.md")), true);
      assert.equal(existsSync(join(verifyClone, "config", "design-system.md")), false);
    } finally {
      rmSync(sodaTmp, { recursive: true, force: true });
    }
  });

  for (const cmd of ["sync", "push"] as const) {
    it(`rotunda ${cmd} keeps state unchanged on publish failure and finishes publish on retry`, () => {
      const retryTmp = mkdtempSync(join(tmpdir(), `rotunda-retry-${cmd}-`));
      try {
        const bare = join(retryTmp, "remote.git");
        const dotfiles = join(retryTmp, "dotfiles");
        const local = join(retryTmp, "local");
        const verifyClone = join(retryTmp, "verify");

        mkdirSync(bare, { recursive: true });
        mkdirSync(join(dotfiles, "config"), { recursive: true });
        mkdirSync(local, { recursive: true });

        execFileSync("git", ["init", "--bare", "-b", "main", bare]);
        execFileSync("git", ["init", "-b", "main", dotfiles]);
        execFileSync("git", ["config", "user.email", "test@rotunda.dev"], { cwd: dotfiles });
        execFileSync("git", ["config", "user.name", "Test"], { cwd: dotfiles });
        execFileSync("git", ["remote", "add", "origin", bare], { cwd: dotfiles });

        writeFileSync(
          join(dotfiles, "rotunda.json"),
          JSON.stringify({
            version: 1,
            vcs: "git",
            roots: [{ name: "config", local, repo: "config", include: ["**"], exclude: [] }],
            globalExclude: [".git"],
          }),
        );
        writeFileSync(join(dotfiles, ".gitignore"), ".rotunda/\n");
        writeFileSync(join(dotfiles, "config", "a.txt"), "v1\n");
        execFileSync("git", ["add", "."], { cwd: dotfiles });
        execFileSync("git", ["commit", "-m", "init"], { cwd: dotfiles });
        execFileSync("git", ["push", "-u", "origin", "main"], { cwd: dotfiles });

        // Establish initial synced state baseline (a.txt = v1).
        const initRes = runCliWithStatus(["sync", "-y"], dotfiles);
        assert.equal(initRes.status, 0, initRes.output);
        const statePath = join(dotfiles, ".rotunda", "state.json");
        const baselineStateBeforeFailure = readFileSync(statePath, "utf-8");

        // Break remote push by pointing origin at a nonexistent directory, then edit locally.
        const brokenRemote = join(retryTmp, "missing-remote.git");
        execFileSync("git", ["remote", "set-url", "origin", brokenRemote], { cwd: dotfiles });
        writeFileSync(join(local, "a.txt"), "v2\n");

        const failRes = runCliWithStatus([cmd, "-y"], dotfiles);
        assert.equal(failRes.status, 1, `Expected failed ${cmd} exit 1:\n${failRes.output}`);
        assert.equal(
          readFileSync(statePath, "utf-8"),
          baselineStateBeforeFailure,
          "state.json must not advance when publish fails",
        );

        // Restore remote and retry the same command without modifying local files again.
        execFileSync("git", ["remote", "set-url", "origin", bare], { cwd: dotfiles });
        const retryRes = runCliWithStatus([cmd, "-y"], dotfiles);
        assert.equal(retryRes.status, 0, `Retry ${cmd} failed:\n${retryRes.output}`);
        assert.ok(
          retryRes.output.includes("pushed"),
          `Expected retry ${cmd} to push pending repo changes:\n${retryRes.output}`,
        );
        assert.notEqual(
          readFileSync(statePath, "utf-8"),
          baselineStateBeforeFailure,
          "state.json must advance after retry publish succeeds",
        );

        execFileSync("git", ["clone", bare, verifyClone]);
        assert.equal(
          readFileSync(join(verifyClone, "config", "a.txt"), "utf-8").replace(/\r\n/g, "\n"),
          "v2\n",
        );
      } finally {
        rmSync(retryTmp, { recursive: true, force: true });
      }
    });
  }

  it("does not clear pending state on retry when repo has no remote", () => {
    const noRemoteTmp = mkdtempSync(join(tmpdir(), "rotunda-no-remote-"));
    try {
      const dotfiles = join(noRemoteTmp, "dotfiles");
      const local = join(noRemoteTmp, "local");
      mkdirSync(join(dotfiles, "config"), { recursive: true });
      mkdirSync(local, { recursive: true });

      execFileSync("git", ["init", "-b", "main", dotfiles]);
      execFileSync("git", ["config", "user.email", "test@rotunda.dev"], { cwd: dotfiles });
      execFileSync("git", ["config", "user.name", "Test"], { cwd: dotfiles });

      writeFileSync(
        join(dotfiles, "rotunda.json"),
        JSON.stringify({
          version: 1,
          vcs: "git",
          roots: [{ name: "config", local, repo: "config", include: ["**"], exclude: [] }],
          globalExclude: [".git"],
        }),
      );
      writeFileSync(join(dotfiles, ".gitignore"), ".rotunda/\n");
      writeFileSync(join(dotfiles, "config", "a.txt"), "v1\n");
      execFileSync("git", ["add", "."], { cwd: dotfiles });
      execFileSync("git", ["commit", "-m", "init"], { cwd: dotfiles });

      const initRes = runCliWithStatus(["sync", "-y"], dotfiles);
      assert.equal(initRes.status, 0, initRes.output);
      const statePath = join(dotfiles, ".rotunda", "state.json");
      const baseline = readFileSync(statePath, "utf-8");

      writeFileSync(join(local, "a.txt"), "v2\n");
      const firstFail = runCliWithStatus(["sync", "-y"], dotfiles);
      assert.equal(firstFail.status, 1, firstFail.output);
      assert.equal(readFileSync(statePath, "utf-8"), baseline);

      const secondFail = runCliWithStatus(["sync", "-y"], dotfiles);
      assert.equal(secondFail.status, 1, `Expected retry without remote to keep failing:\n${secondFail.output}`);
      assert.equal(readFileSync(statePath, "utf-8"), baseline);
    } finally {
      rmSync(noRemoteTmp, { recursive: true, force: true });
    }
  });

  it("refuses to auto-publish a pending file whose repo bytes changed before retry", () => {
    const driftTmp = mkdtempSync(join(tmpdir(), "rotunda-drift-"));
    try {
      const bare = join(driftTmp, "remote.git");
      const dotfiles = join(driftTmp, "dotfiles");
      const local = join(driftTmp, "local");
      const verifyClone = join(driftTmp, "verify");

      mkdirSync(bare, { recursive: true });
      mkdirSync(join(dotfiles, "config"), { recursive: true });
      mkdirSync(local, { recursive: true });

      execFileSync("git", ["init", "--bare", "-b", "main", bare]);
      execFileSync("git", ["init", "-b", "main", dotfiles]);
      execFileSync("git", ["config", "user.email", "test@rotunda.dev"], { cwd: dotfiles });
      execFileSync("git", ["config", "user.name", "Test"], { cwd: dotfiles });
      execFileSync("git", ["remote", "add", "origin", bare], { cwd: dotfiles });

      writeFileSync(
        join(dotfiles, "rotunda.json"),
        JSON.stringify({
          version: 1,
          vcs: "git",
          roots: [{ name: "config", local, repo: "config", include: ["**"], exclude: [] }],
          globalExclude: [".git"],
        }),
      );
      writeFileSync(join(dotfiles, ".gitignore"), ".rotunda/\n");
      writeFileSync(join(dotfiles, "config", "a.txt"), "v1\n");
      execFileSync("git", ["add", "."], { cwd: dotfiles });
      execFileSync("git", ["commit", "-m", "init"], { cwd: dotfiles });
      execFileSync("git", ["push", "-u", "origin", "main"], { cwd: dotfiles });

      const initRes = runCliWithStatus(["sync", "-y"], dotfiles);
      assert.equal(initRes.status, 0, initRes.output);
      const statePath = join(dotfiles, ".rotunda", "state.json");
      const baseline = readFileSync(statePath, "utf-8");

      // Block git commit via a failing core.hooksPath pre-commit script so repo file stays uncommitted.
      const hooksDir = join(driftTmp, "hooks");
      mkdirSync(hooksDir, { recursive: true });
      writeFileSync(join(hooksDir, "pre-commit"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
      execFileSync("git", ["config", "core.hooksPath", hooksDir], { cwd: dotfiles });

      writeFileSync(join(local, "a.txt"), "v2\n");
      const failPush = runCliWithStatus(["push", "-y"], dotfiles);
      assert.equal(failPush.status, 1, failPush.output);
      assert.equal(readFileSync(statePath, "utf-8"), baseline);

      // Unblock commits, then mutate repo/config/a.txt to unapproved v3 bytes before retrying push.
      execFileSync("git", ["config", "--unset", "core.hooksPath"], { cwd: dotfiles });
      writeFileSync(join(dotfiles, "config", "a.txt"), "unreviewed-v3\n");

      const retryPush = runCliWithStatus(["push", "-y"], dotfiles);
      assert.equal(retryPush.status, 1, `Expected drifted pending file to block auto-publish:\n${retryPush.output}`);
      assert.ok(retryPush.output.includes("config/a.txt"), retryPush.output);
      assert.equal(readFileSync(statePath, "utf-8"), baseline);

      execFileSync("git", ["clone", bare, verifyClone]);
      assert.equal(
        readFileSync(join(verifyClone, "config", "a.txt"), "utf-8").replace(/\r\n/g, "\n"),
        "v1\n",
      );
    } finally {
      rmSync(driftTmp, { recursive: true, force: true });
    }
  });

  it("fails visibly and preserves journal when pending-publish.json is malformed", () => {
    const corruptTmp = mkdtempSync(join(tmpdir(), "rotunda-corrupt-journal-"));
    try {
      const bare = join(corruptTmp, "remote.git");
      const dotfiles = join(corruptTmp, "dotfiles");
      const local = join(corruptTmp, "local");

      mkdirSync(bare, { recursive: true });
      mkdirSync(join(dotfiles, "config"), { recursive: true });
      mkdirSync(local, { recursive: true });

      execFileSync("git", ["init", "--bare", "-b", "main", bare]);
      execFileSync("git", ["init", "-b", "main", dotfiles]);
      execFileSync("git", ["config", "user.email", "test@rotunda.dev"], { cwd: dotfiles });
      execFileSync("git", ["config", "user.name", "Test"], { cwd: dotfiles });
      execFileSync("git", ["remote", "add", "origin", bare], { cwd: dotfiles });

      writeFileSync(
        join(dotfiles, "rotunda.json"),
        JSON.stringify({
          version: 1,
          vcs: "git",
          roots: [{ name: "config", local, repo: "config", include: ["**"], exclude: [] }],
          globalExclude: [".git"],
        }),
      );
      writeFileSync(join(dotfiles, ".gitignore"), ".rotunda/\n");
      writeFileSync(join(dotfiles, "config", "a.txt"), "v1\n");
      execFileSync("git", ["add", "."], { cwd: dotfiles });
      execFileSync("git", ["commit", "-m", "init"], { cwd: dotfiles });
      execFileSync("git", ["push", "-u", "origin", "main"], { cwd: dotfiles });

      assert.equal(runCliWithStatus(["sync", "-y"], dotfiles).status, 0);

      const pendingPath = join(dotfiles, ".rotunda", "pending-publish.json");
      writeFileSync(pendingPath, "{corrupt json");

      const res = runCliWithStatus(["sync", "-y"], dotfiles);
      assert.equal(res.status, 1, `Expected malformed journal to exit 1:\n${res.output}`);
      assert.ok(!res.output.includes("Everything in sync"), res.output);
      assert.ok(
        res.output.includes("pending-publish.json"),
        `Expected error to mention pending-publish.json:\n${res.output}`,
      );
      assert.equal(
        readFileSync(pendingPath, "utf-8"),
        "{corrupt json",
        "Malformed journal must be preserved on disk for recovery",
      );
    } finally {
      rmSync(corruptTmp, { recursive: true, force: true });
    }
  });
});
