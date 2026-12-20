import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, rmSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import spawn from "cross-spawn";
import { retryPendingPublish } from "../../src/commands/publish-report.js";
import { loadPendingPublish, savePendingPublish } from "../../src/core/state.js";
import { GitBackend, SodaBackend, type SodaRunner } from "../../src/utils/vcs.js";
import { hashContent } from "../../src/utils/hash.js";
import { isSodaAvailable, hasSodaSubmitFlag, runSoda } from "./publish-helpers.js";

describe("publish failure truthfulness", () => {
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
});
