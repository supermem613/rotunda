import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, readFileSync, rmSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { runCliWithStatus } from "./publish-helpers.js";

describe("publish failure truthfulness", () => {
  it("preserves unrelated state updates from an intervening pull when retrying pending publish", () => {
    const pullTmp = mkdtempSync(join(tmpdir(), "rotunda-intervening-pull-"));
    try {
      const bare = join(pullTmp, "remote.git");
      const dotfiles = join(pullTmp, "dotfiles");
      const peer = join(pullTmp, "peer");
      const local = join(pullTmp, "local");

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
      writeFileSync(join(dotfiles, "config", "a.txt"), "a-v1\n");
      writeFileSync(join(dotfiles, "config", "b.txt"), "b-v1\n");
      execFileSync("git", ["add", "."], { cwd: dotfiles });
      execFileSync("git", ["commit", "-m", "init"], { cwd: dotfiles });
      execFileSync("git", ["push", "-u", "origin", "main"], { cwd: dotfiles });

      const initRes = runCliWithStatus(["sync", "-y"], dotfiles);
      assert.equal(initRes.status, 0, initRes.output);
      const statePath = join(dotfiles, ".rotunda", "state.json");

      // Block commit of a.txt so a.txt stays uncommitted and pending.
      const hooksDir = join(pullTmp, "hooks");
      mkdirSync(hooksDir, { recursive: true });
      writeFileSync(join(hooksDir, "pre-commit"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
      execFileSync("git", ["config", "core.hooksPath", hooksDir], { cwd: dotfiles });

      writeFileSync(join(local, "a.txt"), "a-v2\n");
      const failSync = runCliWithStatus(["sync", "-y"], dotfiles);
      assert.equal(failSync.status, 1, failSync.output);

      // Push an unrelated remote change to b.txt from a peer clone and pull it via rotunda pull.
      execFileSync("git", ["clone", bare, peer]);
      execFileSync("git", ["config", "user.email", "peer@rotunda.dev"], { cwd: peer });
      execFileSync("git", ["config", "user.name", "Peer"], { cwd: peer });
      writeFileSync(join(peer, "config", "b.txt"), "b-v2\n");
      execFileSync("git", ["add", "config/b.txt"], { cwd: peer });
      execFileSync("git", ["commit", "-m", "peer update b"], { cwd: peer });
      execFileSync("git", ["push"], { cwd: peer });

      execFileSync("git", ["config", "--unset", "core.hooksPath"], { cwd: dotfiles });
      const pullRes = runCliWithStatus(["pull", "-y"], dotfiles);
      assert.equal(pullRes.status, 0, pullRes.output);
      const stateAfterPull = JSON.parse(readFileSync(statePath, "utf-8")) as {
        files: Record<string, { hash: string }>;
      };
      const bHashAfterPull = stateAfterPull.files["config/b.txt"]?.hash;
      assert.ok(bHashAfterPull);

      // Retry sync: a.txt should publish and b.txt's newer state hash must be preserved.
      const retrySync = runCliWithStatus(["sync", "-y"], dotfiles);
      assert.equal(retrySync.status, 0, retrySync.output);
      const stateAfterRetry = JSON.parse(readFileSync(statePath, "utf-8")) as {
        files: Record<string, { hash: string }>;
      };
      assert.equal(
        stateAfterRetry.files["config/b.txt"]?.hash,
        bHashAfterPull,
        "Retrying pending publish of a.txt must not revert b.txt baseline from intervening pull",
      );
      assert.notEqual(
        stateAfterRetry.files["config/a.txt"]?.hash,
        stateAfterPull.files["config/a.txt"]?.hash,
      );
    } finally {
      rmSync(pullTmp, { recursive: true, force: true });
    }
  });

  it("keeps drifted pending entries blocked across retries even when both copies match new bytes", () => {
    const driftRepeatTmp = mkdtempSync(join(tmpdir(), "rotunda-drift-repeat-"));
    try {
      const bare = join(driftRepeatTmp, "remote.git");
      const dotfiles = join(driftRepeatTmp, "dotfiles");
      const local = join(driftRepeatTmp, "local");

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

      // Fail commit on v2.
      const hooksDir = join(driftRepeatTmp, "hooks");
      mkdirSync(hooksDir, { recursive: true });
      writeFileSync(join(hooksDir, "pre-commit"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
      execFileSync("git", ["config", "core.hooksPath", hooksDir], { cwd: dotfiles });

      writeFileSync(join(local, "a.txt"), "v2\n");
      assert.equal(runCliWithStatus(["sync", "-y"], dotfiles).status, 1);

      // Unblock commits, then edit BOTH local and repo to the same new v3 bytes.
      execFileSync("git", ["config", "--unset", "core.hooksPath"], { cwd: dotfiles });
      writeFileSync(join(local, "a.txt"), "v3-matching\n");
      writeFileSync(join(dotfiles, "config", "a.txt"), "v3-matching\n");

      const firstRetry = runCliWithStatus(["sync", "-y"], dotfiles);
      assert.equal(firstRetry.status, 1, firstRetry.output);

      // Second retry must STILL block instead of falsely reporting "Everything in sync".
      const secondRetry = runCliWithStatus(["sync", "-y"], dotfiles);
      assert.equal(secondRetry.status, 1, `Expected second retry to stay blocked:\n${secondRetry.output}`);
      assert.ok(!secondRetry.output.includes("Everything in sync"), secondRetry.output);
    } finally {
      rmSync(driftRepeatTmp, { recursive: true, force: true });
    }
  });

  it("persists pulled file baseline from a mixed sync after retrying a failed publish", () => {
    const mixedTmp = mkdtempSync(join(tmpdir(), "rotunda-mixed-delta-"));
    try {
      const bare = join(mixedTmp, "remote.git");
      const dotfiles = join(mixedTmp, "dotfiles");
      const peer = join(mixedTmp, "peer");
      const local = join(mixedTmp, "local");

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
      writeFileSync(join(dotfiles, "config", "a.txt"), "a-v1\n");
      writeFileSync(join(dotfiles, "config", "b.txt"), "b-v1\n");
      execFileSync("git", ["add", "."], { cwd: dotfiles });
      execFileSync("git", ["commit", "-m", "init"], { cwd: dotfiles });
      execFileSync("git", ["push", "-u", "origin", "main"], { cwd: dotfiles });

      assert.equal(runCliWithStatus(["sync", "-y"], dotfiles).status, 0);

      // Remote updates b.txt to b-v2 while local updates a.txt to a-v2.
      execFileSync("git", ["clone", bare, peer]);
      execFileSync("git", ["config", "user.email", "peer@rotunda.dev"], { cwd: peer });
      execFileSync("git", ["config", "user.name", "Peer"], { cwd: peer });
      writeFileSync(join(peer, "config", "b.txt"), "b-v2\n");
      execFileSync("git", ["add", "config/b.txt"], { cwd: peer });
      execFileSync("git", ["commit", "-m", "remote update b"], { cwd: peer });
      execFileSync("git", ["push"], { cwd: peer });

      // Block commit so sync pulls b-v2 into local AND writes a-v2 to repo, then fails publish.
      const hooksDir = join(mixedTmp, "hooks");
      mkdirSync(hooksDir, { recursive: true });
      writeFileSync(join(hooksDir, "pre-commit"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
      execFileSync("git", ["config", "core.hooksPath", hooksDir], { cwd: dotfiles });

      writeFileSync(join(local, "a.txt"), "a-v2\n");
      assert.equal(runCliWithStatus(["sync", "-y"], dotfiles).status, 1);

      // Unblock and retry sync -> finishes publishing a-v2 and must record b-v2 in state.json.
      execFileSync("git", ["config", "--unset", "core.hooksPath"], { cwd: dotfiles });
      const retryRes = runCliWithStatus(["sync", "-y"], dotfiles);
      assert.equal(retryRes.status, 0, retryRes.output);

      // Now edit b.txt locally to b-v3: must sync cleanly, NOT hit a false conflict.
      writeFileSync(join(local, "b.txt"), "b-v3\n");
      const followUp = runCliWithStatus(["sync", "-y"], dotfiles);
      assert.equal(
        followUp.status,
        0,
        `Expected local edit to pulled b.txt to sync cleanly without conflict:\n${followUp.output}`,
      );
      assert.ok(!followUp.output.includes("CONFLICT"), followUp.output);
    } finally {
      rmSync(mixedTmp, { recursive: true, force: true });
    }
  });
});
