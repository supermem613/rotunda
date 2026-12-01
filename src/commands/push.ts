import chalk from "chalk";
import { loadRepoContext } from "../core/repo-context.js";
import { loadManifest } from "../core/manifest.js";
import {
  loadState,
  updateStateFiles,
  removeFromState,
  loadPendingPublish,
} from "../core/state.js";
import { computeAllChanges } from "../core/engine.js";
import { isGitRepo } from "../utils/git.js";
import { withLock } from "../utils/lock.js";
import { resolveBackend } from "../utils/vcs.js";
import { retryPendingPublish, applyAndPublishTransaction } from "./publish-report.js";
import { loadToken } from "../llm/auth.js";
import { reviewChanges } from "../llm/review.js";
import { copyFile, mkdir, rm, writeFile } from "node:fs/promises";
import { join, dirname } from "node:path";
import { createInterface } from "node:readline";
import { hashContent } from "../utils/hash.js";
import type { FileChange, PendingPublishEntry } from "../core/types.js";

async function confirm(prompt: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question(prompt, (answer) => {
      rl.close();
      resolve(answer.toLowerCase().startsWith("y"));
    });
  });
}

export async function pushCommand(options: { yes?: boolean }): Promise<void> {
  const ctx = loadRepoContext();
  const cwd = ctx.cwd;
  let backend = resolveBackend(cwd);
  let manifest = ctx.manifest;

  await withLock(cwd, "push", async () => {
  // Pull latest from remote before computing changes
    if (await isGitRepo(cwd)) {
      try {
        const pulled = await backend.pull(cwd);
        if (pulled) {
          console.log(chalk.dim("  ↓ Pulled latest from remote."));
          // Reload manifest in case the pull updated include/exclude/roots.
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
    const allChanges = await computeAllChanges(manifest, cwd, state);

    // Filter to local-side changes (things that should be pushed to repo)
    const pushable = allChanges.filter(
      (c) => c.side === "local" || (c.side === "both" && c.action !== "conflict")
    );

    if (pushable.length === 0) {
      if (
        await retryPendingPublish(backend, cwd, pendingPublish, {
          commandLabel: "Push",
          manifest,
          failureMessage: "Pending repo changes still did not commit/push. Commit or push manually.",
          leadingNewline: true,
        })
      ) {
        return;
      }
      console.log(chalk.green("✓") + " Nothing to push. Local and repo are in sync.");
      return;
    }

    // Show preview
    console.log(chalk.bold(`\n  Changes to push (local → repo):\n`));
    for (const c of pushable) {
      const actionLabel =
      c.action === "added" ? chalk.green("added") :
        c.action === "modified" ? chalk.yellow("modified") :
          chalk.red("deleted");
      console.log(`    ${actionLabel}  ${c.rootName}/${c.relativePath}`);
    }

    // Show conflicts separately
    const conflicts = allChanges.filter((c) => c.action === "conflict");
    if (conflicts.length > 0) {
      console.log(chalk.magenta(`\n  ⚠ ${conflicts.length} conflict(s) skipped (use rotunda sync to resolve):`));
      for (const c of conflicts) {
        console.log(`    ${chalk.magenta("CONFLICT")}  ${c.rootName}/${c.relativePath}`);
      }
    }

    console.log();

    // LLM-assisted review or simple confirm
    let approved: FileChange[] = pushable;
    const reshapedContents = new Map<string, string>();

    if (!options.yes) {
      const token = await loadToken();
      if (token) {
      // LLM review mode
        const results = await reviewChanges(token, pushable, manifest, cwd, "push");
        approved = [];
        for (const r of results) {
          if (r.decision === "approve") {
            approved.push(r.change);
            if (r.reshapedContent) {
              reshapedContents.set(
                `${r.change.rootName}/${r.change.relativePath}`,
                r.reshapedContent
              );
            }
          }
        }

        if (approved.length === 0) {
          console.log(chalk.dim("\n  No changes approved. Nothing pushed."));
          return;
        }
        console.log(chalk.bold(`\n  Pushing ${approved.length} approved file(s)...`));
      } else {
      // Fallback: simple confirm
        console.log(chalk.dim("  (No GitHub auth — using basic review. Run `rotunda auth` for LLM review.)"));
        const ok = await confirm(`  Push ${pushable.length} file(s)? [y/N] `);
        if (!ok) {
          console.log(chalk.dim("  Cancelled."));
          return;
        }
      }
    }

    // Build pre-apply intent so pending-publish.json is on disk before any repo write.
    const now = new Date().toISOString();
    const plannedEntries: PendingPublishEntry[] = [];
    for (const c of approved) {
      const rootDef = manifest.roots.find((r) => r.repo === c.rootName);
      if (!rootDef) {
        continue;
      }
      const repoPath = `${rootDef.repo}/${c.relativePath}`.replace(/\\/g, "/");
      if (c.action === "added" || c.action === "modified") {
        const reshapeKey = `${c.rootName}/${c.relativePath}`;
        const writtenHash = reshapedContents.has(reshapeKey)
          ? hashContent(reshapedContents.get(reshapeKey)!)
          : c.localHash!;
        plannedEntries.push({
          path: repoPath,
          stateKey: repoPath,
          expectedHash: writtenHash,
          fileState: { hash: writtenHash, size: 0, syncedAt: now },
        });
      } else if (c.action === "deleted") {
        plannedEntries.push({
          path: repoPath,
          stateKey: repoPath,
          expectedHash: null,
          fileState: null,
        });
      }
    }

    const reshapeCount = reshapedContents.size;
    await applyAndPublishTransaction(backend, cwd, {
      commandLabel: "Push",
      pendingPublish,
      baseState: state,
      plannedEntries,
      manifest,
      buildCommitMessage: (count) =>
        reshapeCount > 0
          ? `rotunda push — ${count} file(s) (${reshapeCount} reshaped)`
          : `rotunda push — ${count} file(s)`,
      apply: async () => {
        let updatedState = { ...state, files: { ...state.files } };
        const gitPaths: string[] = [];

        for (const c of approved) {
          const rootDef = manifest.roots.find((r) => r.repo === c.rootName);
          if (!rootDef) {
            continue;
          }

          const localFile = join(rootDef.local, c.relativePath);
          const repoFile = join(cwd, rootDef.repo, c.relativePath);
          const reshapeKey = `${c.rootName}/${c.relativePath}`;

          if (c.action === "added" || c.action === "modified") {
            await mkdir(dirname(repoFile), { recursive: true });

            // Use reshaped content if available, otherwise copy the file.
            // CRITICAL: state must record the hash of the bytes actually written,
            // not c.localHash — they differ when reshape rewrote the content.
            let writtenHash: string;
            if (reshapedContents.has(reshapeKey)) {
              const reshaped = reshapedContents.get(reshapeKey)!;
              await writeFile(repoFile, reshaped, "utf-8");
              writtenHash = hashContent(reshaped);
            } else {
              await copyFile(localFile, repoFile);
              writtenHash = c.localHash!;
            }
            gitPaths.push(join(rootDef.repo, c.relativePath));

            // Update state with the actual content hash
            const synced = new Map([[c.relativePath, writtenHash]]);
            updatedState = updateStateFiles(updatedState, rootDef.repo, synced);

            console.log(chalk.green("  ✓") + ` ${c.rootName}/${c.relativePath}`);
          } else if (c.action === "deleted") {
            // Delete from repo
            try {
              await rm(repoFile, { recursive: true, force: true });
              gitPaths.push(join(rootDef.repo, c.relativePath));
            } catch {
              // File might already be gone
            }
            updatedState = removeFromState(updatedState, rootDef.repo, [c.relativePath]);
            console.log(chalk.red("  ✗") + ` ${c.rootName}/${c.relativePath} ${chalk.dim("(removed from repo)")}`);
          }
        }
        return { newRepoPaths: gitPaths, nextState: updatedState };
      },
      failureMessage: "Changes applied but commit/push did not finish. Commit or push manually.",
      leadingNewline: true,
    });
  }); // end withLock
}
