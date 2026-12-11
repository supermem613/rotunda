import chalk from "chalk";
import { loadRepoContext } from "../core/repo-context.js";
import { loadState } from "../core/state.js";
import { computeAllChanges } from "../core/engine.js";
import { renderContentDiff } from "../utils/git.js";
import {
  buildSingleSideDiff,
  parseUnifiedDiff,
  renderSideBySideDiff,
  sanitizeTerminalText,
} from "../utils/side-by-side-diff.js";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { FileChange } from "../core/types.js";

const execFileAsync = promisify(execFile);

function isBinaryBuffer(buf: Buffer): boolean {
  return buf.subarray(0, 8192).includes(0);
}

export function formatChangeStatusBadge(
  change: Pick<FileChange, "action" | "side" | "localHash" | "repoHash">,
  color = true,
): string {
  const wrap = (text: string, fn: (s: string) => string): string => (color ? fn(text) : text);
  if (change.action === "conflict") {
    if (!change.localHash && change.repoHash) {
      return wrap("CONFLICT ⚠ (deleted locally, modified in remote)", chalk.magenta);
    }
    if (change.localHash && !change.repoHash) {
      return wrap("CONFLICT ⚠ (modified locally, deleted in remote)", chalk.magenta);
    }
    return wrap("CONFLICT ⚠ (both modified)", chalk.magenta);
  }
  if (change.action === "modified") {
    return change.side === "local"
      ? wrap("PUSH → (local modified)", chalk.cyan)
      : wrap("← PULL (remote modified)", chalk.cyan);
  }
  if (change.action === "added") {
    return change.side === "local"
      ? wrap("PUSH → (added locally)", chalk.green)
      : wrap("← PULL (added in remote)", chalk.green);
  }
  return change.side === "local"
    ? wrap("DEL REP (deleted locally)", chalk.red)
    : wrap("DEL LOC (deleted in remote)", chalk.red);
}

export async function diffCommand(
  root: string | undefined,
  options: { stat?: boolean; nameOnly?: boolean; open?: boolean; html?: boolean; unified?: boolean }
): Promise<void> {
  const { cwd, manifest } = loadRepoContext();

  const state = await loadState(cwd);
  let changes = await computeAllChanges(manifest, cwd, state);

  // Filter by root if specified (accepts either root name or repo path)
  if (root) {
    changes = changes.filter((c) => c.rootName === root || manifest.roots.some((r) => r.name === root && r.repo === c.rootName));
    if (changes.length === 0) {
      console.log(chalk.green("✓") + ` No changes in root '${root}'.`);
      return;
    }
  }

  if (changes.length === 0) {
    console.log(chalk.green("✓") + " No changes to diff.");
    return;
  }

  // --name-only: just list paths
  if (options.nameOnly) {
    for (const c of changes) {
      console.log(`${c.rootName}/${c.relativePath}`);
    }
    return;
  }

  // --stat: summary only
  if (options.stat) {
    const counts = { added: 0, modified: 0, deleted: 0, conflict: 0 };
    for (const c of changes) {
      counts[c.action]++;
    }
    console.log(`${changes.length} files changed: ${counts.added} added, ${counts.modified} modified, ${counts.deleted} deleted, ${counts.conflict} conflicts`);
    return;
  }

  // --open: open in VS Code
  if (options.open) {
    for (const c of changes) {
      const rootDef = manifest.roots.find((r) => r.repo === c.rootName);
      if (!rootDef) {
        continue;
      }
      const localFile = join(rootDef.local, c.relativePath);
      const repoFile = join(cwd, rootDef.repo, c.relativePath);

      if (c.action === "modified" || c.action === "conflict") {
        await execFileAsync("code", ["--diff", repoFile, localFile]);
      } else if (c.action === "added") {
        const file = c.side === "local" ? localFile : repoFile;
        await execFileAsync("code", [file]);
      }
    }
    return;
  }

  // Terminal diff: side-by-side LOCAL vs. REMOTE by default, or classic unified with --unified.
  const width =
    typeof process.stdout.columns === "number" && process.stdout.columns > 0
      ? process.stdout.columns
      : 120;
  const useColor = chalk.level > 0;

  const byRoot = new Map<string, FileChange[]>();
  for (const c of changes) {
    const group = byRoot.get(c.rootName) ?? [];
    group.push(c);
    byRoot.set(c.rootName, group);
  }

  for (const [rootName, rootChanges] of byRoot) {
    const safeRootName = sanitizeTerminalText(rootName);
    const ruleLen = Math.max(0, Math.min(width, 100) - safeRootName.length - 4);
    console.log(chalk.bold(`\n── ${safeRootName} ${"─".repeat(ruleLen)}`));

    const rootDef = manifest.roots.find((r) => r.repo === rootName);
    if (!rootDef) {
      continue;
    }

    for (const c of rootChanges) {
      const localFile = join(rootDef.local, c.relativePath);
      const repoFile = join(cwd, rootDef.repo, c.relativePath);
      const safeRelPath = sanitizeTerminalText(c.relativePath);
      const isDeleteVsModifyConflict =
        c.action === "conflict" && Boolean(c.localHash) !== Boolean(c.repoHash);

      if (options.unified) {
        if (isDeleteVsModifyConflict) {
          console.log(`  ! ${safeRelPath} (${formatChangeStatusBadge(c, useColor)})`);
        } else if (c.action === "modified" || c.action === "conflict") {
          try {
            const diff = await renderContentDiff(repoFile, localFile, {
              color: useColor,
              file1Role: "repo",
              file2Role: "local",
            });
            if (diff) {
              console.log(diff);
            } else {
              console.log(chalk.dim("  (no content differences)"));
            }
          } catch {
            console.log(chalk.dim(`  (could not diff ${safeRelPath})`));
          }
        } else if (c.action === "added") {
          const label = c.side === "local" ? "added locally" : "added in repo";
          console.log(chalk.green(`  + ${safeRelPath} (${label})`));
        } else if (c.action === "deleted") {
          const label = c.side === "local" ? "deleted locally" : "deleted in repo";
          console.log(chalk.red(`  - ${safeRelPath} (${label})`));
        }
        continue;
      }

      console.log(`\n${chalk.bold(safeRelPath)}  ${formatChangeStatusBadge(c, useColor)}`);

      if ((c.action === "modified" || c.action === "conflict") && !isDeleteVsModifyConflict) {
        try {
          const rawDiff = await renderContentDiff(repoFile, localFile, {
            color: false,
            file1Role: "repo",
            file2Role: "local",
          });
          const parsed = parseUnifiedDiff(rawDiff, { leftIs: "repo" });
          const lines = renderSideBySideDiff(parsed, {
            width,
            color: useColor,
            change: c,
            mode: "side-by-side",
          });
          console.log(lines.join("\n"));
        } catch {
          console.log(chalk.dim(`  (could not diff ${safeRelPath})`));
        }
      } else if (c.action === "added" || c.action === "deleted" || isDeleteVsModifyConflict) {
        const presentSide: "local" | "repo" = isDeleteVsModifyConflict
          ? (c.localHash ? "local" : "repo")
          : c.action === "added"
            ? (c.side === "local" ? "local" : "repo")
            : (c.side === "local" ? "repo" : "local");
        const targetPath = presentSide === "local" ? localFile : repoFile;
        try {
          const buf = await readFile(targetPath);
          const binary = isBinaryBuffer(buf);
          const parsed = buildSingleSideDiff(binary ? "" : buf.toString("utf-8"), presentSide, {
            isBinary: binary,
          });
          const lines = renderSideBySideDiff(parsed, {
            width,
            color: useColor,
            change: c,
            mode: "side-by-side",
          });
          console.log(lines.join("\n"));
        } catch {
          console.log(chalk.dim(`  (could not read ${safeRelPath})`));
        }
      }
    }
  }

  console.log();
}
