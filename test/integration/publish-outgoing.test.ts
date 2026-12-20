import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, readFileSync, rmSync, mkdtempSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { applyAndPublishTransaction } from "../../src/commands/publish-report.js";
import { loadPendingPublish, loadState } from "../../src/core/state.js";
import { loadManifest } from "../../src/core/manifest.js";
import { resolveBackend } from "../../src/utils/vcs.js";
import { hashContent } from "../../src/utils/hash.js";
import { runCliWithStatus } from "./publish-helpers.js";

describe("publish failure truthfulness", () => {
  it("reconciles manually committed and pushed drifted files without auto-publishing", () => {
    const recTmp = mkdtempSync(join(tmpdir(), "rotunda-reconcile-"));
    try {
      const bare = join(recTmp, "remote.git");
      const dotfiles = join(recTmp, "dotfiles");
      const local = join(recTmp, "local");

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
      writeFileSync(join(dotfiles, "config", "b.txt"), "b-v1\n");
      execFileSync("git", ["add", "."], { cwd: dotfiles });
      execFileSync("git", ["commit", "-m", "init"], { cwd: dotfiles });
      execFileSync("git", ["push", "-u", "origin", "main"], { cwd: dotfiles });

      assert.equal(runCliWithStatus(["sync", "-y"], dotfiles).status, 0);

      // Fail publish on v2 so pending-publish.json records v2.
      const hooksDir = join(recTmp, "hooks");
      mkdirSync(hooksDir, { recursive: true });
      writeFileSync(join(hooksDir, "pre-commit"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
      execFileSync("git", ["config", "core.hooksPath", hooksDir], { cwd: dotfiles });

      writeFileSync(join(local, "a.txt"), "v2\n");
      assert.equal(runCliWithStatus(["sync", "-y"], dotfiles).status, 1);

      // Unblock hooks, edit BOTH copies to v3-reviewed, commit locally WITHOUT pushing.
      execFileSync("git", ["config", "--unset", "core.hooksPath"], { cwd: dotfiles });
      writeFileSync(join(local, "a.txt"), "v3-reviewed\n");
      writeFileSync(join(dotfiles, "config", "a.txt"), "v3-reviewed\n");
      execFileSync("git", ["add", "config/a.txt"], { cwd: dotfiles });
      execFileSync("git", ["commit", "-m", "manual review commit"], { cwd: dotfiles });
      const headAfterManualCommit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: dotfiles }).toString().trim();

      // Also introduce an approved edit to b.txt: publishing b.txt must NOT push a.txt's unpushed manual commit!
      writeFileSync(join(local, "b.txt"), "b-v2\n");
      const beforePush = runCliWithStatus(["sync", "-y"], dotfiles);
      assert.equal(beforePush.status, 1, `Expected unpushed manual commit to block push even with approved b.txt:\n${beforePush.output}`);
      const remoteBeforePush = execFileSync("git", [`--git-dir=${bare}`, "rev-parse", "refs/heads/main"]).toString().trim();
      assert.notEqual(remoteBeforePush, headAfterManualCommit, "sync must not push drifted manual commit when publishing b.txt");
      assert.equal(
        execFileSync("git", ["rev-parse", "HEAD"], { cwd: dotfiles }).toString().trim(),
        headAfterManualCommit,
        "sync must not commit/push b.txt while drifted a.txt has unpushed commits",
      );

      // Now user pushes the reviewed manual commit -> sync reconciles a.txt and publishes b.txt cleanly.
      execFileSync("git", ["push"], { cwd: dotfiles });
      const afterPush = runCliWithStatus(["sync", "-y"], dotfiles);
      assert.equal(afterPush.status, 0, `Expected pushed manual commit to reconcile and publish b.txt:\n${afterPush.output}`);
      assert.equal(existsSync(join(dotfiles, ".rotunda", "pending-publish.json")), false);

      // Verify remote received both a.txt (v3-reviewed) and b.txt (b-v2).
      const verifyDir = join(recTmp, "verify");
      execFileSync("git", ["clone", bare, verifyDir]);
      assert.equal(readFileSync(join(verifyDir, "config", "a.txt"), "utf-8").replace(/\r\n/g, "\n"), "v3-reviewed\n");
      assert.equal(readFileSync(join(verifyDir, "config", "b.txt"), "utf-8").replace(/\r\n/g, "\n"), "b-v2\n");

      // Next local edit to v4 must sync cleanly without a false conflict.
      writeFileSync(join(local, "a.txt"), "v4\n");
      const nextSync = runCliWithStatus(["sync", "-y"], dotfiles);
      assert.equal(nextSync.status, 0, `Expected follow-up sync after reconciliation to pass:\n${nextSync.output}`);
      assert.ok(!nextSync.output.includes("CONFLICT"), nextSync.output);
    } finally {
      rmSync(recTmp, { recursive: true, force: true });
    }
  });

  it("rotunda set refuses to publish when unresolved drifted pending commit would ride along on push", () => {
    const setTmp = mkdtempSync(join(tmpdir(), "rotunda-set-drift-guard-"));
    try {
      const bare = join(setTmp, "remote.git");
      const dotfiles = join(setTmp, "dotfiles");
      const local = join(setTmp, "local");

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
      const initialRemoteHead = execFileSync("git", [`--git-dir=${bare}`, "rev-parse", "refs/heads/main"]).toString().trim();

      assert.equal(runCliWithStatus(["sync", "-y"], dotfiles).status, 0);

      // Fail commit on sync so config/a.txt becomes pending.
      const hooksDir = join(setTmp, "hooks");
      mkdirSync(hooksDir, { recursive: true });
      writeFileSync(join(hooksDir, "pre-commit"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
      execFileSync("git", ["config", "core.hooksPath", hooksDir], { cwd: dotfiles });
      writeFileSync(join(local, "a.txt"), "v2\n");
      assert.equal(runCliWithStatus(["sync", "-y"], dotfiles).status, 1);

      // Unblock hooks, drift a.txt to v3-manual, and commit locally WITHOUT pushing.
      execFileSync("git", ["config", "--unset", "core.hooksPath"], { cwd: dotfiles });
      writeFileSync(join(local, "a.txt"), "v3-manual\n");
      writeFileSync(join(dotfiles, "config", "a.txt"), "v3-manual\n");
      execFileSync("git", ["add", "config/a.txt"], { cwd: dotfiles });
      execFileSync("git", ["commit", "-m", "manual drifted commit"], { cwd: dotfiles });

      // Running rotunda set must NOT commit/push rotunda.json while drifted a.txt has an unpushed commit.
      const setRes = runCliWithStatus(["set", "config", "--prune-empty-dirs"], dotfiles);
      assert.equal(
        setRes.status,
        1,
        `Expected rotunda set to refuse publishing while drifted pending commit is unpushed:\n${setRes.output}`,
      );
      const remoteHeadAfterSet = execFileSync("git", [`--git-dir=${bare}`, "rev-parse", "refs/heads/main"]).toString().trim();
      assert.equal(
        remoteHeadAfterSet,
        initialRemoteHead,
        "rotunda set must not push an unpushed manual commit of a drifted pending file",
      );
      assert.equal(existsSync(join(dotfiles, ".rotunda", "pending-publish.json")), true);

      // Even if the user restores working-tree bytes back to pending v2 (leaving the unpushed v3 commit in history),
      // neither rotunda set nor rotunda sync may push that unapproved outgoing v3 commit.
      writeFileSync(join(local, "a.txt"), "v2\n");
      writeFileSync(join(dotfiles, "config", "a.txt"), "v2\n");
      const setAfterRestore = runCliWithStatus(["set", "config", "--no-prune-empty-dirs"], dotfiles);
      assert.equal(
        setAfterRestore.status,
        1,
        `Expected rotunda set to refuse publishing after restoring v2 over unpushed v3 commit:\n${setAfterRestore.output}`,
      );
      assert.equal(
        execFileSync("git", [`--git-dir=${bare}`, "rev-parse", "refs/heads/main"]).toString().trim(),
        initialRemoteHead,
        "rotunda set must not push unapproved outgoing v3 commit after restoring v2",
      );
      const syncAfterRestore = runCliWithStatus(["sync", "-y"], dotfiles);
      assert.equal(
        syncAfterRestore.status,
        1,
        `Expected rotunda sync to refuse pushing unapproved outgoing v3 commit after restoring v2:\n${syncAfterRestore.output}`,
      );
      assert.equal(
        execFileSync("git", [`--git-dir=${bare}`, "rev-parse", "refs/heads/main"]).toString().trim(),
        initialRemoteHead,
        "rotunda sync must not push unapproved outgoing v3 commit after restoring v2",
      );

      // Even a fresh local edit v4 superseding pending a.txt (when repo matches base v1, so sync sees a clean push)
      // must NOT push the earlier unpushed v3 commit.
      writeFileSync(join(dotfiles, "config", "a.txt"), "v1\n");
      writeFileSync(join(local, "a.txt"), "v4\n");
      const syncFreshEdit = runCliWithStatus(["sync", "-y"], dotfiles);
      assert.equal(
        syncFreshEdit.status,
        1,
        `Expected rotunda sync with fresh edit v4 to refuse pushing earlier unpushed v3 commit:\n${syncFreshEdit.output}`,
      );
      assert.equal(
        execFileSync("git", [`--git-dir=${bare}`, "rev-parse", "refs/heads/main"]).toString().trim(),
        initialRemoteHead,
        "fresh edit v4 must not publish earlier unapproved outgoing v3 commit",
      );

      // Before resolving v3, another sync must stay blocked.
      const syncStillBlocked = runCliWithStatus(["sync", "-y"], dotfiles);
      assert.equal(
        syncStillBlocked.status,
        1,
        `Expected sync to remain blocked while unpushed v3 commit still exists:\n${syncStillBlocked.output}`,
      );
      assert.equal(
        execFileSync("git", [`--git-dir=${bare}`, "rev-parse", "refs/heads/main"]).toString().trim(),
        initialRemoteHead,
      );

      // Once the user resolves the unapproved outgoing v3 commit (leaving approved v4 on disk),
      // the next sync must publish v4 cleanly and clear pending-publish.json.
      execFileSync("git", ["reset", "--soft", "@{u}"], { cwd: dotfiles });
      const syncRecovered = runCliWithStatus(["sync", "-y"], dotfiles);
      assert.equal(
        syncRecovered.status,
        0,
        `Expected sync to publish approved v4 after resolving unpushed v3 commit:\n${syncRecovered.output}`,
      );
      assert.equal(
        existsSync(join(dotfiles, ".rotunda", "pending-publish.json")),
        false,
        "pending-publish.json must be cleared after publishing recovered v4",
      );
      const remoteA = execFileSync("git", [`--git-dir=${bare}`, "show", "refs/heads/main:config/a.txt"]).toString();
      assert.equal(remoteA, "v4\n", "Remote must receive approved v4 after resolving v3");
    } finally {
      rmSync(setTmp, { recursive: true, force: true });
    }
  });

  it("retries cleanly after two consecutive failed pushes of approved edits on the same file", async () => {
    const retryTmp = mkdtempSync(join(tmpdir(), "rotunda-two-failed-pushes-"));
    try {
      const bare = join(retryTmp, "remote.git");
      const dotfiles = join(retryTmp, "dotfiles");
      const local = join(retryTmp, "local");
      mkdirSync(bare, { recursive: true });
      mkdirSync(dotfiles, { recursive: true });
      mkdirSync(local, { recursive: true });

      execFileSync("git", ["init", "--bare", "-b", "main", bare]);
      execFileSync("git", ["init", "-b", "main", dotfiles]);
      execFileSync("git", ["config", "user.email", "test@rotunda.dev"], { cwd: dotfiles });
      execFileSync("git", ["config", "user.name", "Test"], { cwd: dotfiles });
      execFileSync("git", ["remote", "add", "origin", bare], { cwd: dotfiles });

      writeFileSync(join(dotfiles, ".gitignore"), ".rotunda/\n");
      writeFileSync(
        join(dotfiles, "rotunda.json"),
        JSON.stringify({
          version: 1,
          vcs: "git",
          roots: [{ name: "config", local, repo: "config", include: ["**"], exclude: [] }],
          globalExclude: [".git"],
        }),
      );
      mkdirSync(join(dotfiles, "config"), { recursive: true });
      writeFileSync(join(dotfiles, "config", "a.txt"), "v1\n");
      execFileSync("git", ["add", "."], { cwd: dotfiles });
      execFileSync("git", ["commit", "-m", "init"], { cwd: dotfiles });
      execFileSync("git", ["push", "-u", "origin", "main"], { cwd: dotfiles });

      assert.equal(runCliWithStatus(["sync", "-y"], dotfiles).status, 0);

      // Block pushes (allowing local commits to succeed) using a pre-push hook.
      const hooksDir = join(retryTmp, "hooks");
      mkdirSync(hooksDir, { recursive: true });
      writeFileSync(join(hooksDir, "pre-push"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
      execFileSync("git", ["config", "core.hooksPath", hooksDir], { cwd: dotfiles });

      // First approved edit v2: committed locally, push fails.
      writeFileSync(join(local, "a.txt"), "v2\n");
      const firstFail = runCliWithStatus(["sync", "-y"], dotfiles);
      assert.equal(firstFail.status, 1, `Expected first push failure:\n${firstFail.output}`);
      assert.equal(
        execFileSync("git", ["rev-list", "--count", "@{u}..HEAD"], { cwd: dotfiles }).toString().trim(),
        "1",
        "Expected first approved edit v2 to be committed locally ahead of @{u}",
      );

      // Second approved edit v4 (as in interactive sync choosing keep-local over uncommitted-state v2):
      // committed locally on top of v2, push fails again.
      writeFileSync(join(local, "a.txt"), "v4\n");
      const v4Hash = hashContent("v4\n");
      const baseState = await loadState(dotfiles);
      const pendingBeforeSecond = await loadPendingPublish(dotfiles);
      const manifest = loadManifest(dotfiles);
      const backend = resolveBackend(dotfiles);
      const prevExitCode = process.exitCode;
      try {
        process.exitCode = 0;
        await applyAndPublishTransaction(backend, dotfiles, {
          commandLabel: "Sync",
          pendingPublish: pendingBeforeSecond,
          baseState,
          manifest,
          plannedEntries: [{
            path: "config/a.txt",
            stateKey: "config/a.txt",
            expectedHash: v4Hash,
            fileState: { hash: v4Hash, size: 3, syncedAt: new Date().toISOString() },
          }],
          buildCommitMessage: (n) => `sync ${n} file(s)`,
          apply: async () => {
            writeFileSync(join(dotfiles, "config", "a.txt"), "v4\n");
            return {
              newRepoPaths: ["config/a.txt"],
              nextState: {
                ...baseState,
                files: {
                  ...baseState.files,
                  "config/a.txt": { hash: v4Hash, size: 3, syncedAt: new Date().toISOString() },
                },
              },
            };
          },
          failureMessage: "push failed",
          log: () => {},
        });
        assert.equal(process.exitCode, 1, "Expected second push attempt to fail under pre-push hook");
      } finally {
        process.exitCode = prevExitCode;
      }

      const outgoingCount = execFileSync("git", ["rev-list", "--count", "@{u}..HEAD"], { cwd: dotfiles }).toString().trim();
      assert.equal(outgoingCount, "2", "Expected two local approved commits (v2 and v4) ahead of @{u}");

      // Unblock pushes and retry via CLI: both v2 and v4 were approved by rotunda, so retry must succeed.
      execFileSync("git", ["config", "--unset", "core.hooksPath"], { cwd: dotfiles });
      const retryOk = runCliWithStatus(["sync", "-y"], dotfiles);
      assert.equal(
        retryOk.status,
        0,
        `Expected retry after two failed approved pushes to succeed:\n${retryOk.output}`,
      );
      assert.equal(
        existsSync(join(dotfiles, ".rotunda", "pending-publish.json")),
        false,
        "pending-publish.json must be cleared after pushing both approved commits",
      );
      const remoteA = execFileSync("git", [`--git-dir=${bare}`, "show", "refs/heads/main:config/a.txt"]).toString();
      assert.equal(remoteA, "v4\n", "Remote must receive v4 after retrying two failed pushes");
    } finally {
      rmSync(retryTmp, { recursive: true, force: true });
    }
  });
});
