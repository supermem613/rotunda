import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, readFileSync, rmSync, mkdtempSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync, spawnSync } from "node:child_process";
import spawn from "cross-spawn";
import { applyAndPublishTransaction, retryPendingPublish } from "../../src/commands/publish-report.js";
import { loadPendingPublish, loadState, savePendingPublish, saveState } from "../../src/core/state.js";
import { loadManifest } from "../../src/core/manifest.js";
import { resolveBackend, GitBackend, SodaBackend, type SodaRunner } from "../../src/utils/vcs.js";
import { hashContent } from "../../src/utils/hash.js";

function isSodaAvailable(): boolean {
  const probe = spawn.sync("sd", ["-V"], { encoding: "utf-8" });
  return probe.status === 0;
}

function hasSodaFlag(command: string, name: string): boolean {
  const probe = spawn.sync("sd", ["schema", command], { encoding: "utf-8" });
  if (probe.status !== 0) {
    return false;
  }
  const schema = JSON.parse(probe.stdout) as { commands: Array<{
    path: string[];
    input: { flags: Array<{ name: string }> };
  }> };
  return schema.commands.some((entry) => entry.path.join(" ") === command &&
    entry.input.flags.some((flag) => flag.name === name));
}

const hasSodaSubmitFlag = (name: string) => hasSodaFlag("submit", name);

function runSoda(args: string[], cwd: string): string {
  const res = spawn.sync("sd", args, { cwd, encoding: "utf-8" });
  if (res.status !== 0) {
    throw new Error(`sd ${args.join(" ")} failed (${res.status}): ${res.stdout ?? ""} ${res.stderr ?? ""}`);
  }
  return res.stdout ?? "";
}

let TMP: string;
let FAKE_HOME: string;

const CLI_ENTRY = join(import.meta.dirname, "..", "..", "src", "cli.ts");
const REPO_ROOT = join(import.meta.dirname, "..", "..");

function runCliWithStatus(args: string[], dotfilesPath: string): { status: number | null; output: string } {
  mkdirSync(FAKE_HOME, { recursive: true });
  writeFileSync(
    join(FAKE_HOME, ".rotunda.json"),
    JSON.stringify({ version: 1, dotfilesRepo: dotfilesPath, cdShell: null }, null, 2),
  );
  const result = spawnSync(
    process.execPath,
    ["--import", "tsx", CLI_ENTRY, ...args],
    {
      cwd: REPO_ROOT,
      encoding: "utf-8",
      timeout: 30_000,
      env: { ...process.env, HOME: FAKE_HOME, USERPROFILE: FAKE_HOME },
    },
  );
  return {
    status: result.status,
    output: (result.stdout ?? "") + (result.stderr ?? ""),
  };
}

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
    FAKE_HOME = join(TMP, "home");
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

  it("SodaBackend verifies outgoing history and published status against Soda's stored binding when Git upstream diverges", { skip: !isSodaAvailable() }, async () => {
    const sodaDivTmp = mkdtempSync(join(tmpdir(), "rotunda-soda-divergent-"));
    try {
      const privateBare = join(sodaDivTmp, "private.git");
      const publicBare = join(sodaDivTmp, "public.git");
      const dotfiles = join(sodaDivTmp, "dotfiles");
      mkdirSync(privateBare, { recursive: true });
      mkdirSync(publicBare, { recursive: true });
      mkdirSync(join(dotfiles, "config"), { recursive: true });

      execFileSync("git", ["init", "--bare", "-b", "main", privateBare]);
      execFileSync("git", ["init", "--bare", "-b", "main", publicBare]);
      execFileSync("git", ["init", "-b", "main", dotfiles]);
      execFileSync("git", ["config", "user.email", "test@rotunda.dev"], { cwd: dotfiles });
      execFileSync("git", ["config", "user.name", "Test"], { cwd: dotfiles });
      execFileSync("git", ["remote", "add", "private", privateBare], { cwd: dotfiles });
      execFileSync("git", ["remote", "add", "origin", publicBare], { cwd: dotfiles });

      writeFileSync(join(dotfiles, "config", "a.txt"), "v1\n");
      writeFileSync(join(dotfiles, "config", "rename-source.txt"), "unique rename bytes\n");
      execFileSync("git", ["add", "."], { cwd: dotfiles });
      execFileSync("git", ["commit", "-m", "init"], { cwd: dotfiles });
      execFileSync("git", ["push", "-u", "private", "main"], { cwd: dotfiles });
      execFileSync("git", ["push", "origin", "main"], { cwd: dotfiles });

      // Commit unapproved v3 then restore v2, and push ONLY to private (Git's @{u}).
      writeFileSync(join(dotfiles, "config", "a.txt"), "v3-private-only\n");
      execFileSync("git", ["add", "config/a.txt"], { cwd: dotfiles });
      execFileSync("git", ["commit", "-m", "unapproved v3"], { cwd: dotfiles });
      writeFileSync(join(dotfiles, "config", "a.txt"), "v2\n");
      execFileSync("git", ["add", "config/a.txt"], { cwd: dotfiles });
      execFileSync("git", ["commit", "-m", "restore v2"], { cwd: dotfiles });
      execFileSync("git", ["push", "private", "main"], { cwd: dotfiles });

      // Adopt with soda and bind Soda's stream to origin/main (which only has v1),
      // while Git's @{u} still points to private/main (which already has v3 and v2).
      runSoda(["init"], dotfiles);
      runSoda(["stream", "bind", "origin/main"], dotfiles);

      const backend = new SodaBackend();
      const unapproved = await backend.getUnapprovedOutgoingPaths(dotfiles, [
        { path: "config/a.txt", expectedHash: hashContent("v2\n") },
      ]);
      assert.equal(
        unapproved.has("config/a.txt"),
        true,
        "SodaBackend must inspect Soda's bound remote (origin/main), not Git's @{u} (private/main)",
      );

      const published = await backend.getPublishedPaths(dotfiles, ["config/a.txt"]);
      assert.equal(
        published.has("config/a.txt"),
        false,
        "SodaBackend must not treat config/a.txt as published when Soda's bound remote (origin/main) is behind HEAD",
      );

      execFileSync("git", ["remote", "set-url", "--push", "origin", publicBare], { cwd: dotfiles });
      execFileSync("git", ["remote", "set-url", "origin", privateBare], { cwd: dotfiles });
      assert.deepEqual(
        await backend.getUnapprovedOutgoingPaths(dotfiles, [{ path: "config/a.txt", expectedHash: hashContent("v2\n") }]),
        new Set(["config/a.txt"]),
        "A fetch URL that already contains the commit must not hide unapproved history at the push URL",
      );

      execFileSync("git", ["remote", "set-url", "origin", publicBare], { cwd: dotfiles });
      runSoda(["move", "config/rename-source.txt", "config/rename-destination.txt"], dotfiles);
      runSoda(["submit", "-d", "move approved file away"], dotfiles);
      assert.deepEqual(
        await backend.getUnapprovedOutgoingPaths(dotfiles, [
          { path: "config/rename-source.txt", expectedHash: hashContent("unique rename bytes\n") },
        ]),
        new Set(["config/rename-source.txt"]),
        "The source deletion of an outgoing rename must be checked",
      );
      runSoda(["push"], dotfiles);
      execFileSync("git", ["remote", "set-url", "origin", privateBare], { cwd: dotfiles });
      assert.deepEqual(
        await backend.getPublishedPaths(dotfiles, ["config/rename-source.txt", "config/rename-destination.txt"]),
        new Set(["config/rename-source.txt", "config/rename-destination.txt"]),
        "Recovery must reconcile the rename against the push URL, not the fetch URL that still has the source",
      );
    } finally {
      rmSync(sodaDivTmp, { recursive: true, force: true });
    }
  });

  it("rejects push and retains journal if destination tip is rewound between outgoing-history check and push", async () => {
    const raceTmp = mkdtempSync(join(tmpdir(), "rotunda-rewind-race-"));
    try {
      const bare = join(raceTmp, "bare.git");
      const dotfiles = join(raceTmp, "dotfiles");
      mkdirSync(bare, { recursive: true });
      mkdirSync(join(dotfiles, "config"), { recursive: true });

      execFileSync("git", ["init", "--bare", "-b", "main", bare]);
      execFileSync("git", ["init", "-b", "main", dotfiles]);
      execFileSync("git", ["config", "user.email", "test@rotunda.dev"], { cwd: dotfiles });
      execFileSync("git", ["config", "user.name", "Test"], { cwd: dotfiles });
      execFileSync("git", ["remote", "add", "origin", bare], { cwd: dotfiles });

      writeFileSync(join(dotfiles, "config", "a.txt"), "v1\n");
      writeFileSync(join(dotfiles, "config", "b.txt"), "b1\n");
      execFileSync("git", ["add", "."], { cwd: dotfiles });
      execFileSync("git", ["commit", "-m", "init"], { cwd: dotfiles });
      execFileSync("git", ["push", "-u", "origin", "main"], { cwd: dotfiles });
      const baseSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: dotfiles }).toString().trim();

      // History contains unapproved v3 then approved v2, already pushed to bare
      // so the initial outgoing-history check sees zero outgoing commits for a.txt.
      writeFileSync(join(dotfiles, "config", "a.txt"), "v3-unapproved\n");
      execFileSync("git", ["add", "config/a.txt"], { cwd: dotfiles });
      execFileSync("git", ["commit", "-m", "unapproved v3"], { cwd: dotfiles });
      writeFileSync(join(dotfiles, "config", "a.txt"), "v2\n");
      execFileSync("git", ["add", "config/a.txt"], { cwd: dotfiles });
      execFileSync("git", ["commit", "-m", "restore v2"], { cwd: dotfiles });
      execFileSync("git", ["push", "origin", "main"], { cwd: dotfiles });

      // Approved edit on b.txt waiting in pending-publish alongside a.txt.
      writeFileSync(join(dotfiles, "config", "b.txt"), "b2\n");
      const pending = {
        message: "sync: retry",
        entries: [
          {
            path: "config/a.txt",
            stateKey: "config/a.txt",
            expectedHash: hashContent("v2\n"),
            fileState: { hash: hashContent("v2\n"), size: 3, syncedAt: new Date().toISOString() },
          },
          {
            path: "config/b.txt",
            stateKey: "config/b.txt",
            expectedHash: hashContent("b2\n"),
            fileState: { hash: hashContent("b2\n"), size: 3, syncedAt: new Date().toISOString() },
          },
        ],
      };
      await savePendingPublish(dotfiles, pending);

      // Simulate a concurrent rewind of bare back to baseSha right AFTER the
      // outgoing-history check succeeds and right BEFORE publish pushes.
      const realBackend = new GitBackend();
      let rewound = false;
      const raceBackend: typeof realBackend = Object.assign(
        Object.create(Object.getPrototypeOf(realBackend)),
        realBackend,
        {
          publish: async (
            cwd: string,
            paths: string[],
            message: string,
            verifiedTarget?: unknown,
          ) => {
            if (!rewound) {
              rewound = true;
              execFileSync("git", [`--git-dir=${bare}`, "update-ref", "refs/heads/main", baseSha]);
            }
            return realBackend.publish(
              cwd,
              paths,
              message,
              verifiedTarget as Parameters<GitBackend["publish"]>[3],
            );
          },
        },
      );

      const prevExitCode = process.exitCode;
      try {
        process.exitCode = 0;
        const logs: string[] = [];
        await retryPendingPublish(raceBackend, dotfiles, pending, {
          commandLabel: "rotunda sync",
          failureMessage: "push failed",
          log: (line) => logs.push(line),
        });

        assert.equal(
          process.exitCode,
          1,
          "Retry must exit non-zero when destination tip was rewound after history verification",
        );
        const remoteTipAfter = execFileSync("git", [`--git-dir=${bare}`, "rev-parse", "refs/heads/main"]).toString().trim();
        assert.equal(
          remoteTipAfter,
          baseSha,
          "Remote must stay at rewound baseSha and must NOT receive unapproved v3 commit",
        );
        const retained = await loadPendingPublish(dotfiles);
        assert.ok(retained, "pending-publish.json must be retained after expected-tip push rejection");

        // Next retry must recheck from rewound baseSha and block config/a.txt as drifted/unapproved.
        process.exitCode = 0;
        const retryLogs: string[] = [];
        await retryPendingPublish(realBackend, dotfiles, retained, {
          commandLabel: "rotunda sync",
          failureMessage: "push failed",
          log: (line) => retryLogs.push(line),
        });
        assert.equal(process.exitCode, 1);
        assert.ok(
          retryLogs.some((line) => line.includes("config/a.txt")),
          `Next retry must report config/a.txt as drifted/unapproved after rewind, got:\n${retryLogs.join("\n")}`,
        );
      } finally {
        process.exitCode = prevExitCode;
      }
    } finally {
      rmSync(raceTmp, { recursive: true, force: true });
    }
  });

  it("Soda retry pushes when remote was rewound before verification even though local sd status ahead is 0", { skip: !isSodaAvailable() }, async () => {
    const sodaRewindTmp = mkdtempSync(join(tmpdir(), "rotunda-soda-rewind-ahead0-"));
    try {
      const bare = join(sodaRewindTmp, "bare.git");
      const dotfiles = join(sodaRewindTmp, "dotfiles");
      mkdirSync(bare, { recursive: true });
      mkdirSync(join(dotfiles, "config"), { recursive: true });

      execFileSync("git", ["init", "--bare", "-b", "main", bare]);
      execFileSync("git", ["init", "-b", "main", dotfiles]);
      execFileSync("git", ["config", "user.email", "test@rotunda.dev"], { cwd: dotfiles });
      execFileSync("git", ["config", "user.name", "Test"], { cwd: dotfiles });
      execFileSync("git", ["remote", "add", "origin", bare], { cwd: dotfiles });

      writeFileSync(join(dotfiles, "config", "a.txt"), "v1\n");
      execFileSync("git", ["add", "."], { cwd: dotfiles });
      execFileSync("git", ["commit", "-m", "init"], { cwd: dotfiles });
      execFileSync("git", ["push", "-u", "origin", "main"], { cwd: dotfiles });
      const baseSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: dotfiles }).toString().trim();

      // Commit and push approved v2 so local tracking ref origin/main matches HEAD (ahead === 0).
      writeFileSync(join(dotfiles, "config", "a.txt"), "v2\n");
      execFileSync("git", ["add", "config/a.txt"], { cwd: dotfiles });
      execFileSync("git", ["commit", "-m", "approved v2"], { cwd: dotfiles });
      execFileSync("git", ["push", "origin", "main"], { cwd: dotfiles });
      const v2Sha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: dotfiles }).toString().trim();

      runSoda(["init"], dotfiles);
      runSoda(["stream", "bind", "origin/main"], dotfiles);

      // Rewind the bare remote back to baseSha WITHOUT updating local tracking refs:
      // sd status reports ahead: 0 even though the live remote is missing v2Sha.
      execFileSync("git", [`--git-dir=${bare}`, "update-ref", "refs/heads/main", baseSha]);

      const pending = {
        message: "sync: retry",
        entries: [
          {
            path: "config/a.txt",
            stateKey: "config/a.txt",
            expectedHash: hashContent("v2\n"),
            fileState: { hash: hashContent("v2\n"), size: 3, syncedAt: new Date().toISOString() },
          },
        ],
      };
      await savePendingPublish(dotfiles, pending);

      const prevExitCode = process.exitCode;
      try {
        process.exitCode = 0;
        const logs: string[] = [];
        await retryPendingPublish(new SodaBackend(), dotfiles, pending, {
          commandLabel: "rotunda sync",
          failureMessage: "push failed",
          log: (line) => logs.push(line),
        });

        assert.equal(process.exitCode, 0, `Expected Soda retry to succeed, got logs:\n${logs.join("\n")}`);
        const remoteTipAfter = execFileSync("git", [`--git-dir=${bare}`, "rev-parse", "refs/heads/main"]).toString().trim();
        assert.equal(
          remoteTipAfter,
          v2Sha,
          "Soda retry must push v2Sha to rewound remote instead of skipping on stale ahead: 0",
        );
        assert.equal(
          await loadPendingPublish(dotfiles),
          null,
          "pending-publish.json should be cleared only after v2Sha is actually pushed",
        );
      } finally {
        process.exitCode = prevExitCode;
      }
    } finally {
      rmSync(sodaRewindTmp, { recursive: true, force: true });
    }
  });

  it("Soda publish rejects when stream binding changes between history verification and push", { skip: !isSodaAvailable() }, async () => {
    const sodaRebindTmp = mkdtempSync(join(tmpdir(), "rotunda-soda-rebind-"));
    try {
      const originBare = join(sodaRebindTmp, "origin.git");
      const otherBare = join(sodaRebindTmp, "other.git");
      const dotfiles = join(sodaRebindTmp, "dotfiles");
      mkdirSync(originBare, { recursive: true });
      mkdirSync(otherBare, { recursive: true });
      mkdirSync(join(dotfiles, "config"), { recursive: true });

      execFileSync("git", ["init", "--bare", "-b", "main", originBare]);
      execFileSync("git", ["init", "--bare", "-b", "main", otherBare]);
      execFileSync("git", ["init", "-b", "main", dotfiles]);
      execFileSync("git", ["config", "user.email", "test@rotunda.dev"], { cwd: dotfiles });
      execFileSync("git", ["config", "user.name", "Test"], { cwd: dotfiles });
      execFileSync("git", ["remote", "add", "origin", originBare], { cwd: dotfiles });
      execFileSync("git", ["remote", "add", "other", otherBare], { cwd: dotfiles });

      writeFileSync(join(dotfiles, "config", "a.txt"), "v1\n");
      execFileSync("git", ["add", "."], { cwd: dotfiles });
      execFileSync("git", ["commit", "-m", "init"], { cwd: dotfiles });
      execFileSync("git", ["push", "-u", "origin", "main"], { cwd: dotfiles });
      execFileSync("git", ["push", "other", "main"], { cwd: dotfiles });
      const baseSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: dotfiles }).toString().trim();

      writeFileSync(join(dotfiles, "config", "a.txt"), "v2\n");
      execFileSync("git", ["add", "config/a.txt"], { cwd: dotfiles });
      execFileSync("git", ["commit", "-m", "approved v2"], { cwd: dotfiles });

      runSoda(["init"], dotfiles);
      runSoda(["stream", "bind", "origin/main"], dotfiles);

      const backend = new SodaBackend();
      const check = await backend.checkUnapprovedOutgoingPaths(dotfiles, [
        { path: "config/a.txt", expectedHash: hashContent("v2\n") },
      ]);
      assert.equal(check.unapprovedPaths.size, 0);
      assert.ok(check.verifiedTarget, "Expected verifiedTarget bound to origin/main");

      // Rebind Soda stream to other/main AFTER outgoing-history check and BEFORE publish.
      runSoda(["stream", "bind", "other/main"], dotfiles);

      await assert.rejects(
        () => backend.publish(dotfiles, ["config/a.txt"], "retry", check.verifiedTarget ?? undefined),
        /binding|destination|changed/i,
        "SodaBackend.publish must reject when Soda stream binding changed since verification",
      );

      const otherTipAfter = execFileSync("git", [`--git-dir=${otherBare}`, "rev-parse", "refs/heads/main"]).toString().trim();
      assert.equal(
        otherTipAfter,
        baseSha,
        "Rebound remote other/main must NOT receive unverified push",
      );
    } finally {
      rmSync(sodaRebindTmp, { recursive: true, force: true });
    }
  });

  it("Soda submit path refuses to push and retains journal when a local commit lands before or after submit", { skip: !isSodaAvailable() }, async () => {
    for (const phase of ["before-submit", "after-submit"] as const) {
      const sodaRaceTmp = mkdtempSync(join(tmpdir(), `rotunda-soda-submit-race-${phase}-`));
      try {
        const bare = join(sodaRaceTmp, "bare.git");
        const dotfiles = join(sodaRaceTmp, "dotfiles");
        mkdirSync(bare, { recursive: true });
        mkdirSync(join(dotfiles, "config"), { recursive: true });

        execFileSync("git", ["init", "--bare", "-b", "main", bare]);
        execFileSync("git", ["init", "-b", "main", dotfiles]);
        execFileSync("git", ["config", "user.email", "test@rotunda.dev"], { cwd: dotfiles });
        execFileSync("git", ["config", "user.name", "Test"], { cwd: dotfiles });
        execFileSync("git", ["remote", "add", "origin", bare], { cwd: dotfiles });

        writeFileSync(join(dotfiles, "config", "a.txt"), "v1\n");
        writeFileSync(join(dotfiles, "config", "b.txt"), "b1\n");
        execFileSync("git", ["add", "."], { cwd: dotfiles });
        execFileSync("git", ["commit", "-m", "init"], { cwd: dotfiles });
        execFileSync("git", ["push", "-u", "origin", "main"], { cwd: dotfiles });
        const baseSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: dotfiles }).toString().trim();

        runSoda(["init"], dotfiles);
        runSoda(["stream", "bind", "origin/main"], dotfiles);

        // Opened approved edit on config/b.txt exercises SodaBackend's submit path (relPaths.length > 0).
        writeFileSync(join(dotfiles, "config", "b.txt"), "b2\n");
        const pending = {
          message: "sync: submit race",
          entries: [
            {
              path: "config/b.txt",
              stateKey: "config/b.txt",
              expectedHash: hashContent("b2\n"),
              fileState: { hash: hashContent("b2\n"), size: 3, syncedAt: new Date().toISOString() },
            },
          ],
        };
        await savePendingPublish(dotfiles, pending);

        let injected = false;
        let rogueHead = "";
        const injectUnverifiedCommit = () => {
          writeFileSync(join(dotfiles, "config", "rogue.txt"), `unverified-${phase}\n`);
          runSoda(["change", "rogue"], dotfiles);
          runSoda(["assign", "-c", "rogue", "config/rogue.txt"], dotfiles);
          runSoda(["submit", "-c", "rogue", "-d", `rogue ${phase}`], dotfiles);
          rogueHead = execFileSync("git", ["rev-parse", "HEAD"], { cwd: dotfiles }).toString().trim();
        };

        const racingRunner: SodaRunner = async (args, cwd, input) => {
          const writesCommit = args[0] === "submit" && !args.includes("-n");
          if (phase === "before-submit" && writesCommit && !injected) {
            injected = true;
            injectUnverifiedCommit();
          }
          const res = spawn.sync("sd", args, { cwd, input, encoding: "utf-8" });
          if (res.status !== 0) {
            throw new Error(`sd ${args.join(" ")} failed (${res.status}): ${res.stdout ?? ""} ${res.stderr ?? ""}`);
          }
          if (phase === "after-submit" && args[0] === "schema" && args[1] === "submit") {
            // Exercise the 1.19 split publish path, which must keep its post-submit HEAD check.
            const schema = JSON.parse(res.stdout) as { commands: Array<{
              input: { flags: Array<{ name: string }> };
            }> };
            for (const command of schema.commands) {
              command.input.flags = command.input.flags.filter((flag) => flag.name !== "-s");
            }
            return { stdout: JSON.stringify(schema), stderr: res.stderr ?? "" };
          }
          if (phase === "after-submit" && writesCommit && !injected) {
            injected = true;
            injectUnverifiedCommit();
          }
          return { stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
        };

        const prevExitCode = process.exitCode;
        try {
          process.exitCode = 0;
          const logs: string[] = [];
          await retryPendingPublish(new SodaBackend(racingRunner), dotfiles, pending, {
            commandLabel: "rotunda sync",
            failureMessage: "push failed",
            log: (line) => logs.push(line),
          });

          assert.equal(injected, true, `Expected test harness to inject rogue commit (${phase})`);
          assert.equal(
            process.exitCode,
            1,
            `Soda submit path must exit non-zero when local HEAD moves ${phase}; logs:\n${logs.join("\n")}`,
          );
          assert.ok(
            logs.some((line) => /HEAD changed|source HEAD mismatch/i.test(line)),
            `Expected HEAD-changed verification failure (${phase}), got:\n${logs.join("\n")}`,
          );
          const remoteTipAfter = execFileSync("git", [`--git-dir=${bare}`, "rev-parse", "refs/heads/main"]).toString().trim();
          assert.equal(
            remoteTipAfter,
            baseSha,
            `Remote must stay at baseSha and never receive rogue commit (${phase})`,
          );
          assert.ok(
            await loadPendingPublish(dotfiles),
            `pending-publish.json must be retained when push is refused (${phase})`,
          );
          if (phase === "before-submit" && logs.some((line) => line.includes("source HEAD mismatch"))) {
            const localTip = execFileSync("git", ["rev-parse", "HEAD"], { cwd: dotfiles }).toString().trim();
            assert.equal(localTip, rogueHead, "Guarded submit must leave the approved edit uncommitted on a stale parent");
          }
        } finally {
          process.exitCode = prevExitCode;
        }
      } finally {
        rmSync(sodaRaceTmp, { recursive: true, force: true });
      }
    }
  });

  it("Soda rejects the destination lease when the remote rewinds just before publication", { skip: !isSodaAvailable() }, async () => {
    const sodaLeaseTmp = mkdtempSync(join(tmpdir(), "rotunda-soda-atomic-lease-"));
    try {
      const bare = join(sodaLeaseTmp, "bare.git");
      const dotfiles = join(sodaLeaseTmp, "dotfiles");
      mkdirSync(bare, { recursive: true });
      mkdirSync(join(dotfiles, "config"), { recursive: true });

      execFileSync("git", ["init", "--bare", "-b", "main", bare]);
      execFileSync("git", ["init", "-b", "main", dotfiles]);
      execFileSync("git", ["config", "user.email", "test@rotunda.dev"], { cwd: dotfiles });
      execFileSync("git", ["config", "user.name", "Test"], { cwd: dotfiles });
      execFileSync("git", ["remote", "add", "origin", bare], { cwd: dotfiles });

      writeFileSync(join(dotfiles, "config", "a.txt"), "v1\n");
      writeFileSync(join(dotfiles, "config", "b.txt"), "b1\n");
      execFileSync("git", ["add", "."], { cwd: dotfiles });
      execFileSync("git", ["commit", "-m", "init"], { cwd: dotfiles });
      execFileSync("git", ["push", "-u", "origin", "main"], { cwd: dotfiles });
      const baseSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: dotfiles }).toString().trim();

      // Already-pushed history contains an unapproved intermediate commit v3 followed by v2.
      writeFileSync(join(dotfiles, "config", "a.txt"), "v3-unapproved\n");
      execFileSync("git", ["add", "config/a.txt"], { cwd: dotfiles });
      execFileSync("git", ["commit", "-m", "unapproved v3"], { cwd: dotfiles });
      writeFileSync(join(dotfiles, "config", "a.txt"), "v2\n");
      execFileSync("git", ["add", "config/a.txt"], { cwd: dotfiles });
      execFileSync("git", ["commit", "-m", "restore v2"], { cwd: dotfiles });
      execFileSync("git", ["push", "origin", "main"], { cwd: dotfiles });

      runSoda(["init"], dotfiles);
      runSoda(["stream", "bind", "origin/main"], dotfiles);

      // Approved edit on b.txt waiting alongside a.txt.
      writeFileSync(join(dotfiles, "config", "b.txt"), "b2\n");
      const pending = {
        message: "sync: atomic lease",
        entries: [
          {
            path: "config/a.txt",
            stateKey: "config/a.txt",
            expectedHash: hashContent("v2\n"),
            fileState: { hash: hashContent("v2\n"), size: 3, syncedAt: new Date().toISOString() },
          },
          {
            path: "config/b.txt",
            stateKey: "config/b.txt",
            expectedHash: hashContent("b2\n"),
            fileState: { hash: hashContent("b2\n"), size: 3, syncedAt: new Date().toISOString() },
          },
        ],
      };
      await savePendingPublish(dotfiles, pending);

      // Rewind only on the command that would publish, after live verification succeeded.
      let rewoundAtPush = false;
      const capturedPushCalls: string[][] = [];
      const racingRunner: SodaRunner = async (args, cwd, input) => {
        const writesRemote = !args.includes("-n") &&
          (args[0] === "submit" && args.includes("-p") || args[0] === "push");
        if (writesRemote && !rewoundAtPush) {
          rewoundAtPush = true;
          capturedPushCalls.push([...args]);
          execFileSync("git", [`--git-dir=${bare}`, "update-ref", "refs/heads/main", baseSha]);
        }
        const res = spawn.sync("sd", args, { cwd, input, encoding: "utf-8" });
        if (res.status !== 0) {
          throw new Error(`sd ${args.join(" ")} failed (${res.status}): ${res.stdout ?? ""} ${res.stderr ?? ""}`);
        }
        return { stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
      };

      const prevExitCode = process.exitCode;
      try {
        process.exitCode = 0;
        const logs: string[] = [];
        await retryPendingPublish(new SodaBackend(racingRunner), dotfiles, pending, {
          commandLabel: "rotunda sync",
          failureMessage: "push failed",
          log: (line) => logs.push(line),
        });

        assert.equal(rewoundAtPush, true, "Expected harness to rewind remote right at publication");
        const pushArgs = capturedPushCalls[0] ?? [];
        assert.ok(
          pushArgs.includes("-e") && pushArgs.includes("-b"),
          `Expected the publishing command to include -e and -b flags, got: ${JSON.stringify(pushArgs)}`,
        );
        assert.equal(
          process.exitCode,
          1,
          `The lease must fail when the remote rewinds at publication; logs:\n${logs.join("\n")}`,
        );
        const remoteTipAfter = execFileSync("git", [`--git-dir=${bare}`, "rev-parse", "refs/heads/main"]).toString().trim();
        assert.equal(
          remoteTipAfter,
          baseSha,
          "Remote must stay at rewound baseSha and must NOT receive unapproved v3 commit",
        );
        assert.ok(
          await loadPendingPublish(dotfiles),
          "pending-publish.json must be retained after sd push lease rejection",
        );
      } finally {
        process.exitCode = prevExitCode;
      }
    } finally {
      rmSync(sodaLeaseTmp, { recursive: true, force: true });
    }
  });

  it("Soda retains the journal after a local commit fails to publish and retries without resubmitting", {
    skip: !hasSodaSubmitFlag("-s"),
  }, async () => {
    const root = mkdtempSync(join(tmpdir(), "rotunda-soda-partial-"));
    const bare = join(root, "origin.git");
    const dotfiles = join(root, "dotfiles");
    const writer = join(root, "writer");
    const previousExitCode = process.exitCode;
    const git = (cwd: string, ...args: string[]) =>
      execFileSync("git", args, { cwd, encoding: "utf-8" }).trim();
    const remote = (...args: string[]) => git(root, `--git-dir=${bare}`, ...args);
    try {
      git(root, "init", "--bare", "-b", "main", bare);
      for (const [repo, path] of [[dotfiles, "approved.txt"], [writer, "remote-only.txt"]]) {
        git(root, "clone", bare, repo);
        git(repo, "config", "user.email", "test@rotunda.dev");
        git(repo, "config", "user.name", "Test");
        writeFileSync(join(repo, path), "seed\n");
        git(repo, "add", path);
        git(repo, "commit", "-m", "seed");
        git(repo, "push", "-u", "origin", "main");
      }
      const base = git(dotfiles, "rev-parse", "HEAD");
      const remoteTip = remote("rev-parse", "main");
      runSoda(["init"], dotfiles);
      runSoda(["stream", "bind", "origin/main"], dotfiles);
      writeFileSync(join(dotfiles, "approved.txt"), "approved\n");
      const pending = {
        message: "sync: approved",
        entries: [{
          path: "approved.txt",
          stateKey: "approved.txt",
          expectedHash: hashContent("approved\n"),
          fileState: { hash: hashContent("approved\n"), size: 9, syncedAt: new Date().toISOString() },
        }],
      };
      await savePendingPublish(dotfiles, pending);
      const logs: string[] = [];
      const report = { commandLabel: "rotunda sync", failureMessage: "publish failed", log: (line: string) => logs.push(line) };
      process.exitCode = 0;
      await retryPendingPublish(new SodaBackend(), dotfiles, pending, report);
      const localCommit = git(dotfiles, "rev-parse", "HEAD");
      assert.deepEqual({
        exitCode: process.exitCode,
        localCommitParent: git(dotfiles, "rev-parse", "HEAD^"),
        localCommitBytes: git(dotfiles, "show", "HEAD:approved.txt"),
        remoteTipAfter: remote("rev-parse", "main"),
        receiptReported: logs.some((line) => line.includes(`created local commit ${localCommit} but did not confirm publication`)),
        journalRetained: Boolean(await loadPendingPublish(dotfiles)),
      }, {
        exitCode: 1, localCommitParent: base, localCommitBytes: "approved",
        remoteTipAfter: remoteTip, receiptReported: true, journalRetained: true,
      });

      remote("update-ref", "refs/heads/main", base);
      const calls: string[][] = [];
      const hasEndpointLease = hasSodaSubmitFlag("-E");
      const endpointId = hasEndpointLease
        ? (JSON.parse(runSoda(["push", "-n", "-b", "origin/main"], dotfiles)) as {
          data: [{ pushEndpointId: string }];
        }).data[0].pushEndpointId
        : undefined;
      const runner: SodaRunner = async (args, cwd, input) => {
        if ((args[0] === "push" || args[0] === "submit") && !args.includes("-n")) {
          calls.push(args);
        }
        const res = spawn.sync("sd", args, { cwd, input, encoding: "utf-8" });
        if (res.status !== 0) {
          throw new Error(res.stdout || res.stderr);
        }
        return { stdout: res.stdout, stderr: res.stderr };
      };
      process.exitCode = 0;
      await retryPendingPublish(new SodaBackend(runner), dotfiles, await loadPendingPublish(dotfiles), report);
      assert.deepEqual({
        exitCode: process.exitCode,
        remoteTipAfter: remote("rev-parse", "main"),
        calls,
        journal: await loadPendingPublish(dotfiles),
      }, {
        exitCode: 0, remoteTipAfter: localCommit,
        calls: [["push", "-b", "origin/main", "-e", base, ...(endpointId ? ["-E", endpointId] : []), "-s", localCommit]],
        journal: null,
      });
    } finally {
      process.exitCode = previousExitCode;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("Soda refuses a switched push endpoint with the same tip before opening or publishing a commit", {
    skip: !hasSodaSubmitFlag("-E"),
  }, async () => {
    const root = mkdtempSync(join(tmpdir(), "rotunda-soda-endpoint-"));
    const bare = join(root, "origin.git");
    const other = join(root, "other.git");
    const dotfiles = join(root, "dotfiles");
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dotfiles, encoding: "utf-8" }).trim();
    try {
      mkdirSync(dotfiles);
      for (const remote of [bare, other]) {
        git("init", "--bare", "-b", "main", remote);
      }
      git("init", "-b", "main");
      git("config", "user.email", "test@rotunda.dev");
      git("config", "user.name", "Test");
      git("remote", "add", "origin", bare);
      const path = "approved.txt";
      writeFileSync(join(dotfiles, path), "seed\n");
      git("add", path);
      git("commit", "-m", "seed");
      git("push", "-u", "origin", "main");
      git("push", other, "main");
      const base = git("rev-parse", "HEAD");
      runSoda(["init"], dotfiles);
      runSoda(["stream", "bind", "origin/main"], dotfiles);
      writeFileSync(join(dotfiles, path), "approved\n");
      const backend = new SodaBackend();
      const entries = [{ path, expectedHash: hashContent("approved\n") }];
      const first = await backend.checkUnapprovedOutgoingPaths(dotfiles, entries);
      assert.ok(first.verifiedTarget);
      git("remote", "set-url", "--push", "origin", other);
      await assert.rejects(backend.publish(dotfiles, [path], "approved", first.verifiedTarget), /push endpoint mismatch/);
      assert.equal(git("rev-parse", "HEAD"), base);

      git("remote", "set-url", "--push", "origin", bare);
      runSoda(["submit", "-d", "approved", path], dotfiles);
      const retry = await backend.checkUnapprovedOutgoingPaths(dotfiles, entries);
      assert.ok(retry.verifiedTarget);
      git("remote", "set-url", "--push", "origin", other);
      await assert.rejects(backend.publish(dotfiles, [path], "approved", retry.verifiedTarget), /push endpoint mismatch/);
      assert.deepEqual([bare, other].map((remote) => git(`--git-dir=${remote}`, "rev-parse", "main")), [base, base]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("Soda preserves the planned approval when the worktree reverts before preview or changes after it", {
    skip: !hasSodaSubmitFlag("-A"),
  }, async () => {
    const root = mkdtempSync(join(tmpdir(), "rotunda-soda-approval-"));
    const bare = join(root, "origin.git");
    const dotfiles = join(root, "dotfiles");
    const path = "approved.txt";
    const fullPath = join(dotfiles, path);
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dotfiles, encoding: "utf-8" }).trim();
    const previousExitCode = process.exitCode;
    try {
      mkdirSync(dotfiles);
      git("init", "--bare", "-b", "main", bare);
      git("init", "-b", "main");
      git("config", "user.email", "test@rotunda.dev");
      git("config", "user.name", "Test");
      git("remote", "add", "origin", bare);
      writeFileSync(fullPath, "seed\n");
      git("add", path);
      git("commit", "-m", "seed");
      git("push", "-u", "origin", "main");
      const base = git("rev-parse", "HEAD");
      runSoda(["init"], dotfiles);
      runSoda(["stream", "bind", "origin/main"], dotfiles);

      const expectedHash = hashContent("approved\n");
      const fileState = { hash: expectedHash, size: 9, syncedAt: new Date().toISOString() };
      const baseState = await loadState(dotfiles);
      for (const changedAfterPreview of [true, false]) {
        const logs: string[] = [];
        const backend = new SodaBackend(async (args, cwd, input) => {
          if (args[0] === "submit" && args.includes("-A")) {
            assert.ok(changedAfterPreview, "Must not submit when preview shows unapproved bytes");
            writeFileSync(fullPath, "unapproved\n");
          }
          const result = spawn.sync("sd", args, { cwd, input, encoding: "utf-8" });
          if (result.error) {
            throw result.error;
          }
          return { stdout: result.stdout, stderr: result.stderr };
        });
        process.exitCode = 0;
        await applyAndPublishTransaction(backend, dotfiles, {
          commandLabel: "Sync",
          pendingPublish: null,
          baseState,
          plannedEntries: [{ path, stateKey: path, expectedHash, fileState }],
          buildCommitMessage: () => "publish approved bytes",
          apply: async () => {
            writeFileSync(fullPath, changedAfterPreview ? "approved\n" : "seed\n");
            return { newRepoPaths: [path], nextState: { ...baseState, files: { [path]: fileState } } };
          },
          failureMessage: "publish failed",
          log: line => logs.push(line),
        });
        assert.match(logs.join("\n"), changedAfterPreview
          ? /submit approval mismatch/
          : /no longer matches approved content/);
        assert.equal(process.exitCode, 1);
        assert.equal((await loadPendingPublish(dotfiles))?.entries[0]?.expectedHash, expectedHash);
        assert.deepEqual([git("rev-parse", "HEAD"), git(`--git-dir=${bare}`, "rev-parse", "main")], [base, base]);
      }
    } finally {
      process.exitCode = previousExitCode;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps an approved deletion pending when the Soda destination has restored the file", {
    skip: !hasSodaSubmitFlag("-A"),
  }, async () => {
    const root = mkdtempSync(join(tmpdir(), "rotunda-soda-behind-"));
    const bare = join(root, "origin.git");
    const dotfiles = join(root, "dotfiles");
    const peer = join(root, "peer");
    const path = "deleted.txt";
    const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf-8" }).trim();
    const previousExitCode = process.exitCode;
    try {
      git(root, "init", "--bare", "-b", "main", bare);
      git(root, "clone", bare, dotfiles);
      git(dotfiles, "config", "user.email", "test@rotunda.dev");
      git(dotfiles, "config", "user.name", "Test");
      writeFileSync(join(dotfiles, path), "seed\n");
      git(dotfiles, "add", path);
      git(dotfiles, "commit", "-m", "seed");
      git(dotfiles, "push", "-u", "origin", "main");
      runSoda(["init"], dotfiles);
      runSoda(["stream", "bind", "origin/main"], dotfiles);
      rmSync(join(dotfiles, path));
      runSoda(["submit", "-p", "-d", "delete", path], dotfiles);
      const head = git(dotfiles, "rev-parse", "HEAD");

      git(root, "clone", bare, peer);
      git(peer, "config", "user.email", "test@rotunda.dev");
      git(peer, "config", "user.name", "Test");
      writeFileSync(join(peer, path), "restored\n");
      git(peer, "add", path);
      git(peer, "commit", "-m", "restore");
      git(peer, "push");
      const tip = git(peer, "rev-parse", "HEAD");
      const pending = {
        message: "delete",
        entries: [{ path, stateKey: path, expectedHash: null, fileState: null }],
      };
      await savePendingPublish(dotfiles, pending);

      const logs: string[] = [];
      process.exitCode = 0;
      await retryPendingPublish(new SodaBackend(), dotfiles, pending, {
        commandLabel: "Sync",
        failureMessage: "publish failed",
        log: line => logs.push(line),
      });
      assert.match(logs.join("\n"), /Soda destination is ahead of local HEAD; update the workspace and retry/);
      assert.equal(process.exitCode, 1);
      assert.deepEqual(await loadPendingPublish(dotfiles), pending);
      assert.deepEqual([git(dotfiles, "rev-parse", "HEAD"), git(dotfiles, `--git-dir=${bare}`, "rev-parse", "main")],
        [head, tip]);
    } finally {
      process.exitCode = previousExitCode;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("retries a first Soda commit only while both source and destination are unborn", {
    skip: !hasSodaFlag("history", "-B"),
  }, async () => {
    const root = mkdtempSync(join(tmpdir(), "rotunda-soda-first-"));
    const bare = join(root, "origin.git");
    const dotfiles = join(root, "dotfiles");
    const path = "[first].txt";
    const content = "first approved file\n";
    const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf-8" }).trim();
    const previousExitCode = process.exitCode;
    try {
      git(root, "init", "--bare", "-b", "main", bare);
      git(root, "clone", bare, dotfiles);
      git(dotfiles, "config", "user.email", "test@rotunda.dev");
      git(dotfiles, "config", "user.name", "Test");
      runSoda(["init"], dotfiles);
      runSoda(["stream", "bind", "origin/main"], dotfiles);
      writeFileSync(join(dotfiles, path), content);
      const expectedHash = hashContent(content);
      const pending = {
        message: "first commit",
        entries: [
          { path, stateKey: path, expectedHash, fileState: { hash: expectedHash, size: content.length, syncedAt: new Date().toISOString() } },
          { path: "absent.txt", stateKey: "absent.txt", expectedHash: null, fileState: null },
        ],
      };
      await savePendingPublish(dotfiles, pending);
      const logs: string[] = [];
      const calls: string[][] = [];
      const backend = new SodaBackend(async (args, cwd, input) => {
        calls.push(args);
        const result = spawn.sync("sd", args, { cwd, input, encoding: "utf-8" });
        if (result.error) {
          throw result.error;
        }
        return { stdout: result.stdout, stderr: result.stderr };
      });
      process.exitCode = 0;
      await retryPendingPublish(backend, dotfiles, pending, {
        commandLabel: "Sync",
        failureMessage: "publish failed",
        log: line => logs.push(line),
      });
      assert.equal(process.exitCode, 0, logs.join("\n"));
      const submits = calls.filter(args => args[0] === "submit");
      assert.equal(submits.length, 2);
      for (const args of submits) {
        assert.equal(args[args.indexOf("-s") + 1], "none");
        assert.equal(args[args.indexOf("-e") + 1], "none");
      }
      const head = git(dotfiles, "rev-parse", "HEAD");
      assert.equal(git(dotfiles, "rev-list", "--parents", "-1", "HEAD"), head);
      assert.equal(git(dotfiles, `--git-dir=${bare}`, "rev-parse", "main"), head);
      assert.equal(git(dotfiles, `--git-dir=${bare}`, "show", `main:${path}`), content.trim());
      assert.equal(await loadPendingPublish(dotfiles), null);
    } finally {
      process.exitCode = previousExitCode;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("reconciles and publishes a mixed Soda retry with one live recovery inspection", {
    skip: !hasSodaFlag("files", "-H"),
  }, async () => {
    const root = mkdtempSync(join(tmpdir(), "rotunda-soda-mixed-"));
    const bare = join(root, "push.git");
    const fetchOnly = join(root, "fetch.git");
    const dotfiles = join(root, "dotfiles");
    const local = join(root, "local");
    const edit = "config/[approved].txt";
    const reconciled = "config/[published].txt";
    const fresh = "config/[fresh].txt";
    const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf-8" }).trim();
    const previousExitCode = process.exitCode;
    try {
      git(root, "init", "--bare", "-b", "main", bare);
      git(root, "init", "--bare", "-b", "main", fetchOnly);
      git(root, "clone", bare, dotfiles);
      git(dotfiles, "config", "user.email", "test@rotunda.dev");
      git(dotfiles, "config", "user.name", "Test");
      mkdirSync(join(dotfiles, "config"));
      mkdirSync(local);
      writeFileSync(join(dotfiles, edit), "seed\n");
      writeFileSync(join(dotfiles, reconciled), "manually published\n");
      writeFileSync(join(local, "[published].txt"), "manually published\n");
      git(dotfiles, "add", ".");
      git(dotfiles, "commit", "-m", "seed");
      git(dotfiles, "push", "-u", "origin", "main");
      git(dotfiles, "remote", "set-url", "--push", "origin", bare);
      git(dotfiles, "remote", "set-url", "origin", fetchOnly);
      runSoda(["init"], dotfiles);
      runSoda(["stream", "bind", "origin/main"], dotfiles);
      writeFileSync(join(dotfiles, edit), "approved\n");
      const approved = { hash: hashContent("earlier approval\n"), size: 17, syncedAt: new Date().toISOString() };
      const pending = {
        message: "mixed retry",
        entries: [
          { path: edit, stateKey: edit, expectedHash: hashContent("approved\n"), fileState: null },
          { path: reconciled, stateKey: reconciled, expectedHash: approved.hash, fileState: approved },
        ],
      };
      const baseState = { ...await loadState(dotfiles), files: { [reconciled]: approved } };
      await saveState(dotfiles, baseState);
      await savePendingPublish(dotfiles, pending);
      const logs: string[] = [];
      const observations: string[][] = [];
      let switchEndpoint = true;
      const backend = new SodaBackend(async (args, cwd, input) => {
        if (["history", "files", "status"].includes(args[0])) {
          observations.push([...args, input ?? ""]);
        }
        const result = spawn.sync("sd", args, { cwd, input, encoding: "utf-8" });
        if (result.error) {
          throw result.error;
        }
        if (switchEndpoint && args[0] === "files" && args.includes("-B")) {
          switchEndpoint = false;
          git(dotfiles, "remote", "set-url", "--push", "origin", fetchOnly);
        }
        return { stdout: result.stdout, stderr: result.stderr };
      });
      const report = {
        commandLabel: "Sync",
        failureMessage: "publish failed",
        manifest: {
          version: 1 as const,
          roots: [{ name: "config", local, repo: "config", include: ["**"], exclude: [] }],
          globalExclude: [],
        },
        log: (line: string) => logs.push(line),
      };
      process.exitCode = 0;
      await retryPendingPublish(backend, dotfiles, pending, report);
      assert.match(logs.join("\n"), /push destination changed since history verification/);
      assert.equal(process.exitCode, 1);
      assert.deepEqual(await loadPendingPublish(dotfiles), pending);
      assert.deepEqual(await loadState(dotfiles), baseState);
      assert.doesNotMatch(logs.join("\n"), /Reconciled|Sync complete/);
      assert.equal(git(dotfiles, `--git-dir=${fetchOnly}`, "for-each-ref"), "");

      git(dotfiles, "remote", "set-url", "--push", "origin", bare);
      logs.length = 0;
      observations.length = 0;
      switchEndpoint = true;
      writeFileSync(join(dotfiles, edit), "seed\n");
      const newState = { hash: hashContent("fresh\n"), size: 6, syncedAt: approved.syncedAt };
      const freshEntry = { path: fresh, stateKey: fresh, expectedHash: newState.hash, fileState: newState };
      process.exitCode = 0;
      await applyAndPublishTransaction(backend, dotfiles, {
        ...report,
        pendingPublish: pending,
        baseState,
        plannedEntries: [freshEntry],
        buildCommitMessage: () => "publish fresh and pending changes",
        apply: async () => {
          writeFileSync(join(dotfiles, fresh), "fresh\n");
          return { newRepoPaths: [fresh], nextState: { ...baseState, files: { ...baseState.files, [fresh]: newState } } };
        },
      });
      assert.equal(git(dotfiles, `--git-dir=${fetchOnly}`, "for-each-ref"), "");
      assert.match(logs.join("\n"), /push destination changed since history verification/);
      assert.deepEqual(observations, [["files", "-s", "-p", "-B", "-H", "-f", "-", "-0", `${edit}\0${reconciled}`]]);
      assert.equal(process.exitCode, 1);
      const freshPending = await loadPendingPublish(dotfiles);
      assert.ok(freshPending);
      assert.deepEqual(new Map(freshPending.entries.map(entry => [entry.path, entry])),
        new Map([...pending.entries, freshEntry].map(entry => [entry.path, entry])));
      assert.deepEqual(await loadState(dotfiles), baseState);
      assert.doesNotMatch(logs.join("\n"), /Reconciled|Sync complete/);

      git(dotfiles, "remote", "set-url", "--push", "origin", bare);
      writeFileSync(join(dotfiles, edit), "approved\n");
      logs.length = 0;
      observations.length = 0;
      process.exitCode = 0;
      await retryPendingPublish(backend, dotfiles, freshPending, report);
      assert.equal(process.exitCode, 0, logs.join("\n"));
      assert.deepEqual(observations, [["files", "-s", "-p", "-B", "-H", "-f", "-", "-0", `${edit}\0${fresh}\0${reconciled}`]]);
      assert.match(logs.join("\n"), /Reconciled 1 manually published file/);
      assert.equal(git(dotfiles, `--git-dir=${bare}`, "show", `main:${edit}`), "approved");
      assert.equal(git(dotfiles, `--git-dir=${bare}`, "show", `main:${fresh}`), "fresh");
      assert.equal((await loadState(dotfiles)).files[reconciled]?.hash, hashContent("manually published\n"));
      assert.equal(git(dotfiles, `--git-dir=${fetchOnly}`, "for-each-ref"), "");
      assert.equal(await loadPendingPublish(dotfiles), null);
    } finally {
      process.exitCode = previousExitCode;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps an approved file pending when Soda ignores it and the destination lacks it", {
    skip: !hasSodaSubmitFlag("-A"),
  }, async () => {
    const root = mkdtempSync(join(tmpdir(), "rotunda-soda-ignored-"));
    const bare = join(root, "origin.git");
    const dotfiles = join(root, "dotfiles");
    const path = "ignored.txt";
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dotfiles, encoding: "utf-8" }).trim();
    const previousExitCode = process.exitCode;
    try {
      mkdirSync(dotfiles);
      git("init", "--bare", "-b", "main", bare);
      git("init", "-b", "main");
      git("config", "user.email", "test@rotunda.dev");
      git("config", "user.name", "Test");
      git("remote", "add", "origin", bare);
      writeFileSync(join(dotfiles, ".gitignore"), ".rotunda/\nignored.txt\n");
      git("add", ".gitignore");
      git("commit", "-m", "ignore");
      git("push", "-u", "origin", "main");
      const base = git("rev-parse", "HEAD");
      runSoda(["init"], dotfiles);
      runSoda(["stream", "bind", "origin/main"], dotfiles);
      writeFileSync(join(dotfiles, path), "approved\n");
      const pending = {
        message: "publish ignored path",
        entries: [{ path, stateKey: path, expectedHash: hashContent("approved\n"), fileState: null }],
      };
      await savePendingPublish(dotfiles, pending);
      const logs: string[] = [];
      process.exitCode = 0;
      await retryPendingPublish(new SodaBackend(), dotfiles, pending, {
        commandLabel: "Sync",
        failureMessage: "publish failed",
        log: line => logs.push(line),
      });
      assert.match(logs.join("\n"), /Soda cannot publish ignored path ignored\.txt/);
      assert.equal(process.exitCode, 1);
      assert.deepEqual(await loadPendingPublish(dotfiles), pending);
      assert.equal(git(`--git-dir=${bare}`, "rev-parse", "main"), base);
    } finally {
      process.exitCode = previousExitCode;
      rmSync(root, { recursive: true, force: true });
    }
  });
});
