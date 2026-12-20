import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, rmSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import spawn from "cross-spawn";
import { applyAndPublishTransaction, retryPendingPublish } from "../../src/commands/publish-report.js";
import { loadPendingPublish, loadState, savePendingPublish, saveState } from "../../src/core/state.js";
import { SodaBackend } from "../../src/utils/vcs.js";
import { hashContent } from "../../src/utils/hash.js";
import { hasSodaSubmitFlag, hasSodaFlag, runSoda } from "./publish-helpers.js";

describe("publish failure truthfulness", () => {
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
