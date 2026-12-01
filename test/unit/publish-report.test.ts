import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import {
  publishAndReport,
  publishTransactionWithPending,
  applyAndPublishTransaction,
  retryPendingPublish,
} from "../../src/commands/publish-report.js";
import { buildPlannedSyncPending } from "../../src/commands/sync.js";
import { computeAllChanges } from "../../src/core/engine.js";
import { getPendingPublishPath, emptyState, loadPendingPublish, loadState, saveState } from "../../src/core/state.js";
import { initialState } from "../../src/tui/state.js";
import { planApply } from "../../src/sync/apply.js";
import { hashContent } from "../../src/utils/hash.js";
import type { PublishResult, VcsBackend } from "../../src/utils/vcs.js";

function mockBackend(impl: () => Promise<PublishResult>): VcsBackend {
  return {
    isRepo: async () => true,
    pull: async () => false,
    publish: impl,
  };
}

describe("publishAndReport", () => {
  it("reports verified committed count separately from commit title when pushed", async () => {
    const lines: string[] = [];
    const ok = await publishAndReport(
      mockBackend(async () => ({ committedPaths: ["a.md"], pushed: true })),
      "/repo",
      ["a.md", "unchanged.md"],
      "rotunda sync — 2 file(s)",
      { failureMessage: "publish failed", log: (line) => lines.push(line) },
    );

    assert.equal(ok, true);
    assert.ok(
      lines.some((line) => line.includes('Committed and pushed 1 file(s): "rotunda sync — 2 file(s)"')),
      `Unexpected output: ${lines.join("\n")}`,
    );
  });

  it("does not claim pushed when files were committed without pushing", async () => {
    const lines: string[] = [];
    const ok = await publishAndReport(
      mockBackend(async () => ({ committedPaths: ["a.md"], pushed: false })),
      "/repo",
      ["a.md"],
      "rotunda sync — 1 file(s)",
      { failureMessage: "publish failed", log: (line) => lines.push(line) },
    );

    assert.equal(ok, true);
    assert.ok(
      lines.some((line) => line.includes('Committed 1 file(s) (not pushed): "rotunda sync — 1 file(s)"')),
      `Unexpected output: ${lines.join("\n")}`,
    );
    assert.ok(!lines.some((line) => line.includes("Committed and pushed")));
  });

  it("reports push-only recovery without claiming new files were committed", async () => {
    const lines: string[] = [];
    const ok = await publishAndReport(
      mockBackend(async () => ({ committedPaths: [], pushed: true })),
      "/repo",
      ["a.md"],
      "rotunda sync — 1 file(s)",
      { failureMessage: "publish failed", log: (line) => lines.push(line) },
    );

    assert.equal(ok, true);
    assert.ok(lines.some((line) => line.includes("No new repo changes to commit; pushed pending commits.")));
    assert.ok(!lines.some((line) => line.includes("Committed and pushed")));
  });

  it("reports a no-op without claiming Committed and pushed", async () => {
    const lines: string[] = [];
    const ok = await publishAndReport(
      mockBackend(async () => ({ committedPaths: [], pushed: false })),
      "/repo",
      ["a.md"],
      "rotunda sync — 1 file(s)",
      { failureMessage: "publish failed", log: (line) => lines.push(line) },
    );

    assert.equal(ok, true);
    assert.ok(lines.some((line) => line.includes("No repo changes to commit")));
    assert.ok(!lines.some((line) => line.includes("Committed and pushed")));
  });

  it("returns false and prints the warning and error detail when publish rejects", async () => {
    const lines: string[] = [];
    const ok = await publishAndReport(
      mockBackend(async () => {
        throw new Error("sd submit left 1 intended file(s) uncommitted: SKILL.md");
      }),
      "/repo",
      ["SKILL.md"],
      "rotunda sync — 1 file(s)",
      { failureMessage: "Changes applied but commit/push did not finish.", log: (line) => lines.push(line) },
    );

    assert.equal(ok, false);
    assert.ok(lines.some((line) => line.includes("Changes applied but commit/push did not finish.")));
    assert.ok(lines.some((line) => line.includes("sd submit left 1 intended file(s) uncommitted: SKILL.md")));
  });

  it("persists pending-publish journal before invoking backend.publish and clears it after success", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "rotunda-wal-"));
    try {
      mkdirSync(join(tmp, "config"), { recursive: true });
      execFileSync("git", ["init", "-b", "main", tmp]);
      writeFileSync(join(tmp, "config", "a.txt"), "v2\n");

      const pendingPath = getPendingPublishPath(tmp);
      let pendingExistedDuringPublish = false;
      const backend = mockBackend(async () => {
        pendingExistedDuringPublish = existsSync(pendingPath);
        return { committedPaths: ["config/a.txt"], pushed: true };
      });

      const base = emptyState();
      const next = {
        ...base,
        files: {
          "config/a.txt": { hash: "h2", size: 3, syncedAt: new Date().toISOString() },
        },
      };

      await publishTransactionWithPending(backend, tmp, {
        commandLabel: "Sync",
        pendingPublish: null,
        baseState: base,
        newRepoPaths: ["config/a.txt"],
        nextState: next,
        buildCommitMessage: (n) => `rotunda sync — ${n} file(s)`,
        failureMessage: "publish failed",
        log: () => {},
      });

      assert.equal(
        pendingExistedDuringPublish,
        true,
        "pending-publish.json must be written BEFORE backend.publish runs",
      );
      assert.equal(
        existsSync(pendingPath),
        false,
        "pending-publish.json must be cleared after verified publish and state save",
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("writes pending-publish journal before apply writes repo files so mid-apply crash recovers cleanly", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "rotunda-pre-apply-wal-"));
    try {
      mkdirSync(join(tmp, "config"), { recursive: true });
      execFileSync("git", ["init", "-b", "main", tmp]);

      const pendingPath = getPendingPublishPath(tmp);
      const v2Content = "v2-approved\n";
      const v2Hash = hashContent(v2Content);
      let pendingExistedBeforeFirstRepoWrite = false;
      const publishedBatches: string[][] = [];
      const backend = mockBackend(async () => {
        publishedBatches.push(["config/a.txt"]);
        return { committedPaths: ["config/a.txt"], pushed: true };
      });

      const base = emptyState();
      await assert.rejects(
        () =>
          applyAndPublishTransaction(backend, tmp, {
            commandLabel: "Sync",
            pendingPublish: null,
            baseState: base,
            plannedEntries: [
              {
                path: "config/a.txt",
                stateKey: "config/a.txt",
                expectedHash: v2Hash,
                fileState: { hash: v2Hash, size: v2Content.length, syncedAt: new Date().toISOString() },
              },
            ],
            buildCommitMessage: (n) => `rotunda sync — ${n} file(s)`,
            apply: async () => {
              // Verify journal is ALREADY on disk before touching the repo working tree.
              pendingExistedBeforeFirstRepoWrite = existsSync(pendingPath);
              writeFileSync(join(tmp, "config", "a.txt"), v2Content);
              throw new Error("simulated crash mid-apply");
            },
            failureMessage: "publish failed",
            log: () => {},
          }),
        /simulated crash mid-apply/,
      );

      assert.equal(
        pendingExistedBeforeFirstRepoWrite,
        true,
        "pending-publish.json must be written BEFORE apply() modifies repo files",
      );
      assert.equal(existsSync(pendingPath), true, "Journal must survive mid-apply crash");

      // Recovery on next sync finds the pre-apply journal, validates bytes, publishes, and updates state.json.
      const pending = await loadPendingPublish(tmp);
      assert.ok(pending);
      const handled = await retryPendingPublish(backend, tmp, pending, {
        commandLabel: "Sync",
        failureMessage: "retry failed",
        log: () => {},
      });
      assert.equal(handled, true);
      assert.equal(publishedBatches.length, 1);
      assert.equal(existsSync(pendingPath), false);
      const savedState = await loadState(tmp);
      assert.equal(savedState.files["config/a.txt"]?.hash, v2Hash);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("rejects pending-publish entries missing fileState instead of treating them as deletions", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "rotunda-schema-"));
    try {
      const pendingPath = getPendingPublishPath(tmp);
      mkdirSync(join(tmp, ".rotunda"), { recursive: true });
      writeFileSync(
        pendingPath,
        JSON.stringify({
          message: "rotunda sync — 1 file(s)",
          entries: [{ path: "config/a.txt", stateKey: "config/a.txt", expectedHash: "abc" }],
        }),
      );

      await assert.rejects(
        () => loadPendingPublish(tmp),
        /pending-publish\.json/,
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("does not replay an uncompleted pull stateDelta when local file still holds old bytes", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "rotunda-unpulled-delta-"));
    try {
      const repoDir = join(tmp, "repo");
      const localDir = join(tmp, "local");
      mkdirSync(join(repoDir, "config"), { recursive: true });
      mkdirSync(localDir, { recursive: true });
      execFileSync("git", ["init", "-b", "main", repoDir]);

      const aV2 = "a-v2\n";
      const aV2Hash = hashContent(aV2);
      const bV1 = "b-v1\n";
      const bV1Hash = hashContent(bV1);
      const bV2 = "b-v2\n";
      const bV2Hash = hashContent(bV2);

      // Repo has a-v2 and b-v2, but local b.txt STILL has b-v1 (pull of b never ran).
      writeFileSync(join(repoDir, "config", "a.txt"), aV2);
      writeFileSync(join(repoDir, "config", "b.txt"), bV2);
      writeFileSync(join(localDir, "a.txt"), aV2);
      writeFileSync(join(localDir, "b.txt"), bV1);

      const initial = {
        ...emptyState(),
        files: {
          "config/a.txt": { hash: hashContent("a-v1\n"), size: 5, syncedAt: new Date().toISOString() },
          "config/b.txt": { hash: bV1Hash, size: bV1.length, syncedAt: new Date().toISOString() },
        },
      };
      await saveState(repoDir, initial);

      const manifest = {
        version: 1 as const,
        roots: [{ name: "config", local: localDir, repo: "config", include: ["**"], exclude: [] }],
        globalExclude: [".git"],
      };

      const pending = {
        message: "rotunda sync — 1 file(s)",
        entries: [
          {
            path: "config/a.txt",
            stateKey: "config/a.txt",
            expectedHash: aV2Hash,
            fileState: { hash: aV2Hash, size: aV2.length, syncedAt: new Date().toISOString() },
          },
        ],
        stateDelta: [
          {
            stateKey: "config/b.txt",
            baseHash: bV1Hash,
            fileState: { hash: bV2Hash, size: bV2.length, syncedAt: new Date().toISOString() },
          },
        ],
      };

      const backend = mockBackend(async () => ({ committedPaths: ["config/a.txt"], pushed: true }));
      const handled = await retryPendingPublish(backend, repoDir, pending, {
        commandLabel: "Push",
        manifest,
        failureMessage: "retry failed",
        log: () => {},
      });
      assert.equal(handled, true);

      const after = await loadState(repoDir);
      assert.equal(after.files["config/a.txt"]?.hash, aV2Hash);
      assert.equal(
        after.files["config/b.txt"]?.hash,
        bV1Hash,
        "Must NOT advance b.txt baseline to b-v2 when local b.txt still contains b-v1",
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("records completed pull baseline with real size after mid-apply interruption while skipping uncompleted pull", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "rotunda-mid-apply-pull-"));
    try {
      const repoDir = join(tmp, "repo");
      const localDir = join(tmp, "local");
      mkdirSync(join(repoDir, "config"), { recursive: true });
      mkdirSync(localDir, { recursive: true });
      execFileSync("git", ["init", "-b", "main", repoDir]);

      const aV2 = "a-v2\n";
      const bV1 = "b-v1\n";
      const bV2 = "b-v2-pulled\n";
      const cV1 = "c-v1\n";
      const cV2 = "c-v2-unpulled\n";
      const aV2Hash = hashContent(aV2);
      const bV1Hash = hashContent(bV1);
      const bV2Hash = hashContent(bV2);
      const cV1Hash = hashContent(cV1);

      // Initial state: a-v1, b-v1, c-v1. Repo already received b-v2 and c-v2 from remote.
      writeFileSync(join(repoDir, "config", "a.txt"), "a-v1\n");
      writeFileSync(join(repoDir, "config", "b.txt"), bV2);
      writeFileSync(join(repoDir, "config", "c.txt"), cV2);
      writeFileSync(join(localDir, "a.txt"), aV2);
      writeFileSync(join(localDir, "b.txt"), bV1);
      writeFileSync(join(localDir, "c.txt"), cV1);

      const initial = {
        ...emptyState(),
        files: {
          "config/a.txt": { hash: hashContent("a-v1\n"), size: 5, syncedAt: new Date().toISOString() },
          "config/b.txt": { hash: bV1Hash, size: bV1.length, syncedAt: new Date().toISOString() },
          "config/c.txt": { hash: cV1Hash, size: cV1.length, syncedAt: new Date().toISOString() },
        },
      };
      await saveState(repoDir, initial);

      const manifest = {
        version: 1 as const,
        roots: [{ name: "config", local: localDir, repo: "config", include: ["**"], exclude: [] }],
        globalExclude: [".git"],
      };

      const backend = mockBackend(async () => ({ committedPaths: ["config/a.txt"], pushed: true }));
      const changes = await computeAllChanges(manifest, repoDir, initial);
      const plan = planApply(initialState(changes, { cols: 80, rows: 24 }, initial.deferred, manifest).rows);
      const { plannedEntries, plannedStateDelta } = buildPlannedSyncPending(plan, manifest, initial);
      assert.equal(plannedEntries.length, 1);
      assert.equal(plannedStateDelta.length, 2);

      // Simulate sync crashing mid-apply AFTER writing a.txt to repo and pulling b.txt,
      // but BEFORE pulling c.txt (local c.txt still holds c-v1).
      await assert.rejects(
        () =>
          applyAndPublishTransaction(backend, repoDir, {
            commandLabel: "Sync",
            pendingPublish: null,
            baseState: initial,
            manifest,
            plannedEntries,
            plannedStateDelta,
            buildCommitMessage: () => "rotunda sync — 1 file(s)",
            failureMessage: "failed",
            log: () => {},
            apply: async () => {
              writeFileSync(join(repoDir, "config", "a.txt"), aV2);
              writeFileSync(join(localDir, "b.txt"), bV2);
              throw new Error("simulated interruption after pulling b.txt and before pulling c.txt");
            },
          }),
        /simulated interruption/,
      );

      const pendingAfterCrash = await loadPendingPublish(repoDir);
      assert.ok(pendingAfterCrash, "pre-apply journal must exist after mid-apply crash");

      const handled = await retryPendingPublish(backend, repoDir, pendingAfterCrash, {
        commandLabel: "Sync",
        manifest,
        failureMessage: "retry failed",
        log: () => {},
      });
      assert.equal(handled, true);

      const after = await loadState(repoDir);
      assert.equal(after.files["config/a.txt"]?.hash, aV2Hash);
      assert.equal(after.files["config/b.txt"]?.hash, bV2Hash, "Completed pull b.txt must record b-v2 baseline");
      assert.equal(after.files["config/b.txt"]?.size, Buffer.byteLength(bV2), "Completed pull b.txt must record accurate byte size");
      assert.equal(after.files["config/c.txt"]?.hash, cV1Hash, "Uncompleted pull c.txt must stay at c-v1 baseline");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
