import chalk from "chalk";
import { loadRepoContext } from "../core/repo-context.js";
import { loadManifest } from "../core/manifest.js";
import { loadState, loadPendingPublish } from "../core/state.js";
import { computeAllChanges } from "../core/engine.js";
import { withLock } from "../utils/lock.js";
import { isGitRepo } from "../utils/git.js";
import { resolveBackend } from "../utils/vcs.js";
import { hashContent } from "../utils/hash.js";
import type { Manifest, PendingPublishEntry, PendingStateDelta, SyncState } from "../core/types.js";
import { retryPendingPublish, applyAndPublishTransaction } from "./publish-report.js";
import { runTui } from "../tui/screen.js";
import { initialState, type Row } from "../tui/state.js";
import { planApply, executeApply, sweepAllConfiguredRoots, type ApplyPlan } from "../sync/apply.js";

export async function syncCommand(options: { yes?: boolean }): Promise<void> {
  const ctx = loadRepoContext();
  const cwd = ctx.cwd;
  let backend = resolveBackend(cwd);
  let manifest = ctx.manifest;

  await withLock(cwd, "sync", async () => {
    if (await isGitRepo(cwd)) {
      try {
        const pulled = await backend.pull(cwd);
        if (pulled) {
          console.log(chalk.dim("  ↓ Pulled latest from remote."));
          // Reload manifest: the pull may have brought in new include/exclude
          // patterns or roots. Without this, the first sync after a remote
          // manifest change would still use the pre-pull manifest, missing
          // any newly-mapped files until a second sync.
          manifest = loadManifest(cwd);
          // A pull can also change the manifest's vcs field, so re-resolve the
          // backend to publish through the backend the repo now declares.
          backend = resolveBackend(cwd);
        }
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        console.log(chalk.yellow("  ⚠ Pull failed — continuing with local state."));
        console.log(chalk.dim("    " + detail.split("\n").join("\n    ")));
      }
    }

    const state = await loadState(cwd);
    const pendingPublish = await loadPendingPublish(cwd);

    // Sweep empty dirs first so the result is visible even when there are no
    // file changes to apply. Empty dirs aren't tracked by git, so this never
    // touches the index.
    const sweepLog = await sweepAllConfiguredRoots(manifest, cwd);
    for (const line of sweepLog) {
      console.log("  " + line);
    }

    const allChanges = await computeAllChanges(manifest, cwd, state);

    const retryOptions = {
      commandLabel: "Sync",
      manifest,
      failureMessage: "Pending repo changes still did not commit/push. Commit or push manually.",
    };

    if (allChanges.length === 0) {
      if (await retryPendingPublish(backend, cwd, pendingPublish, retryOptions)) {
        reportPruneSummary(sweepLog);
        return;
      }
      reportPruneSummary(sweepLog);
      console.log(chalk.green("✓") + " Everything in sync. No changes detected.");
      return;
    }

    // Interactive TUI when stdout is a TTY and the user hasn't asked for non-interactive.
    const interactive = !options.yes && Boolean(process.stdout.isTTY) && Boolean(process.stdin.isTTY);

    let rowsToApply: Row[];
    if (interactive) {
      const result = await runTui({
        changes: allChanges,
        manifest,
        cwd,
        state,
      });
      if (result.quit || !result.applied) {
        console.log(chalk.dim("  Cancelled — no changes applied."));
        return;
      }
      rowsToApply = result.state.rows;
    } else {
      // Headless: build engine-default rows and refuse to apply when conflicts exist.
      const initial = initialState(allChanges, { cols: 80, rows: 24 }, state.deferred, manifest);
      const conflicts = initial.rows.filter((r) => r.action === "conflict");
      if (conflicts.length > 0) {
        console.log(chalk.magenta(`  ⚠ ${conflicts.length} unresolved conflict(s):`));
        for (const r of conflicts) {
          console.log(`      ${chalk.magenta("CONFLICT")}  ${r.change.rootName}/${r.change.relativePath}`);
        }
        console.log(chalk.dim("  Re-run `rotunda sync` in an interactive terminal to resolve them."));
        process.exit(1);
      }
      rowsToApply = initial.rows;
    }

    const plan = planApply(rowsToApply);
    if (plan.ops.length === 0) {
      if (await retryPendingPublish(backend, cwd, pendingPublish, retryOptions)) {
        reportPruneSummary(sweepLog);
        return;
      }
      reportPruneSummary(sweepLog);
      console.log(chalk.dim("  Nothing to apply."));
      return;
    }

    const { plannedEntries, plannedStateDelta } = buildPlannedSyncPending(plan, manifest, state);

    await applyAndPublishTransaction(backend, cwd, {
      commandLabel: "Sync",
      pendingPublish,
      baseState: state,
      plannedEntries,
      plannedStateDelta,
      manifest,
      buildCommitMessage: (count) => `rotunda sync — ${count} file(s)`,
      apply: async () => {
        const exec = await executeApply(plan, manifest, cwd, state);
        for (const line of exec.log) {
          console.log("  " + line);
        }
        reportPruneSummary([...sweepLog, ...exec.log]);
        return { newRepoPaths: exec.gitPaths, nextState: exec.state };
      },
      failureMessage: "Changes applied but commit/push did not finish. Commit or push manually.",
    });
  });
}

export function buildPlannedSyncPending(
  plan: ApplyPlan,
  manifest: Manifest,
  baseState: SyncState,
): { plannedEntries: PendingPublishEntry[]; plannedStateDelta: PendingStateDelta[] } {
  // Record repo writes and verifiable local-disk ops (pull/keep-repo/delete-local)
  // before apply so an interruption after a pull preserves its baseline while
  // filterVerifiedStateDeltas skips any local op that did not finish on disk.
  const plannedEntries: PendingPublishEntry[] = [];
  const plannedStateDelta: PendingStateDelta[] = [];
  const now = new Date().toISOString();

  for (const op of plan.ops) {
    const change = op.row.change;
    const rootDef = manifest.roots.find((root) => root.repo === change.rootName);
    if (!rootDef) {
      continue;
    }
    const repoPath = `${rootDef.repo}/${change.relativePath}`.replace(/\\/g, "/");
    const baseHash = baseState.files[repoPath]?.hash ?? null;

    switch (op.kind) {
      case "push":
      case "keep-local":
        if (change.localHash) {
          plannedEntries.push({
            path: repoPath,
            stateKey: repoPath,
            expectedHash: change.localHash,
            fileState: { hash: change.localHash, size: 0, syncedAt: now },
          });
        }
        break;
      case "delete-repo":
        plannedEntries.push({
          path: repoPath,
          stateKey: repoPath,
          expectedHash: null,
          fileState: null,
        });
        break;
      case "merge":
        if (typeof op.row.mergedContent === "string") {
          const mergedHash = hashContent(op.row.mergedContent);
          plannedEntries.push({
            path: repoPath,
            stateKey: repoPath,
            expectedHash: mergedHash,
            fileState: { hash: mergedHash, size: 0, syncedAt: now },
          });
        }
        break;
      case "pull":
      case "keep-repo":
        if (change.repoHash) {
          plannedStateDelta.push({
            stateKey: repoPath,
            baseHash,
            fileState: { hash: change.repoHash, size: 0, syncedAt: now },
            ...(baseState.deferred?.[repoPath] ? { deferred: null } : {}),
          });
        }
        break;
      case "delete-local":
        plannedStateDelta.push({
          stateKey: repoPath,
          baseHash,
          fileState: null,
          ...(baseState.deferred?.[repoPath] ? { deferred: null } : {}),
        });
        break;
      case "defer":
      case "skip":
      case "conflict":
        break;
    }
  }

  return { plannedEntries, plannedStateDelta };
}

function reportPruneSummary(log: string[]): void {
  const pruneLocal = log.filter((l) => l.startsWith("PRUNE-LOCAL ")).length;
  const pruneRepo = log.filter((l) => l.startsWith("PRUNE-REPO ")).length;
  const pruneTotal = pruneLocal + pruneRepo;
  if (pruneTotal === 0) {
    return;
  }
  console.log(
    chalk.dim(
      `  Pruned ${pruneTotal} empty dir${pruneTotal === 1 ? "" : "s"} ` +
        `(${pruneLocal} local, ${pruneRepo} repo).`,
    ),
  );
}
