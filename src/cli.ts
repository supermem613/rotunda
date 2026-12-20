#!/usr/bin/env node

import { Command } from "commander";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

// Read version from package.json so it stays in sync with the published version.
const pkgPath = join(dirname(fileURLToPath(import.meta.url)), "..", "package.json");
const VERSION = (JSON.parse(readFileSync(pkgPath, "utf8")) as { version: string }).version;

const program = new Command();

// Keep help and argument validation independent of command dependencies.
function lazyAction<Args extends unknown[]>(load: () => Promise<(...args: Args) => void | Promise<void>>) {
  return async (...args: Args): Promise<void> => {
    const action = await load();
    await action(...args);
  };
}

program
  .name("rotunda")
  .description("Bidirectional config sync with LLM-assisted review");

// Commands are registered in alphabetical order so `rotunda --help` lists
// them alphabetically (commander preserves registration order in help).
// Collector for `--prune-empty-dirs [path]`: each invocation either
// flips into boolean-true mode (no value) or appends a sub-path. Repeated
// invocations accumulate into an array. `--no-prune-empty-dirs` is wired
// separately and sets the option to `false` directly.
function collectPruneEmptyDirs(value: string | undefined, prev: unknown): boolean | string[] {
  if (typeof value !== "string" || value === "") {
    // Flag given with no value. If we already started a list, leave it; otherwise mark true.
    return Array.isArray(prev) ? (prev as string[]) : true;
  }
  if (Array.isArray(prev)) {
    return [...(prev as string[]), value];
  }
  return [value];
}

program
  .command("add")
  .description("Add a file or directory path to rotunda tracking, creating a root if needed")
  .argument("<path>", "Path to the file or directory to start tracking")
  .option(
    "--prune-empty-dirs [path]",
    "Set pruneEmptyDirs on the matching root. No value = whole root; pass a sub-path (repeatable) to scope to that subtree.",
    collectPruneEmptyDirs,
  )
  .option("--no-prune-empty-dirs", "Clear pruneEmptyDirs on the matching root (default)")
  .action(lazyAction(async () => (await import("./commands/add.js")).addCommand));

program
  .command("auth")
  .description("Authenticate with GitHub Copilot (device flow)")
  .option("-f, --force", "Clear existing token and re-authenticate")
  .action(lazyAction(async () => (await import("./commands/auth.js")).authCommand));

program
  .command("bind")
  .description("Bind a dotfiles repo for use from any directory")
  .argument("[path]", "Path to bind (default: current directory)")
  .option("--unset", "Remove the current binding")
  .option("--show", "Print the current binding without changing it")
  .action(lazyAction(async () => (await import("./commands/bind.js")).bindCommand));

program
  .command("cd")
  .description("Open a subshell inside the bound dotfiles repo (exit to return)")
  .action(lazyAction(async () => (await import("./commands/cd.js")).cdCommand));

program
  .command("diff")
  .description("Show side-by-side LOCAL vs. REMOTE diffs for changed files")
  .argument("[root]", "Filter to a specific sync root")
  .option("--stat", "Summary only (files changed, insertions, deletions)")
  .option("--name-only", "Just list changed file paths")
  .option("--unified", "Show unified diff instead of side-by-side view")
  .option("--open", "Open each changed file in VS Code diff viewer")
  .option("--html", "Generate interactive HTML diff report in browser")
  .action(lazyAction(async () => (await import("./commands/diff.js")).diffCommand));

program
  .command("doctor")
  .description("Structural health check of manifest, state, repo, and local")
  .option("--fix", "Use LLM to analyze issues and suggest/apply fixes")
  .action(lazyAction(async () => (await import("./commands/doctor.js")).doctorCommand));

program
  .command("home")
  .description("Open a subshell inside the rotunda source repo (exit to return)")
  .action(lazyAction(async () => (await import("./commands/home.js")).homeCommand));

program
  .command("init")
  .description("Initialize rotunda.json and bind this directory as your dotfiles repo")
  .action(lazyAction(async () => (await import("./commands/init.js")).initCommand));

program
  .command("list")
  .description("Show manifest roots and what files are actually captured")
  .option("--local", "Show only local files")
  .option("--repo", "Show only repo files")
  .action(lazyAction(async () => (await import("./commands/list.js")).listCommand));

program
  .command("pull")
  .description("Pull repo changes to local with LLM-assisted review")
  .option("-y, --yes", "Pull all changes without review")
  .action(lazyAction(async () => (await import("./commands/pull.js")).pullCommand));

program
  .command("push")
  .description("Push local changes to repo with LLM-assisted review")
  .option("-y, --yes", "Push all changes without review")
  .action(lazyAction(async () => (await import("./commands/push.js")).pushCommand));

program
  .command("remove")
  .description("Stop tracking a file or directory path, removing repo copies as needed")
  .argument("<path>", "Path to the file or directory to stop tracking")
  .action(lazyAction(async () => (await import("./commands/remove.js")).removeCommand));

program
  .command("set")
  .description("Edit a SyncRoot's settings in rotunda.json (no file copy/delete)")
  .argument("<root>", "Name of the root in rotunda.json to edit")
  .option(
    "--prune-empty-dirs [path]",
    "Set pruneEmptyDirs. No value = whole root; pass a sub-path (repeatable) to scope to that subtree.",
    collectPruneEmptyDirs,
  )
  .option("--no-prune-empty-dirs", "Clear pruneEmptyDirs (back to default off)")
  .action(lazyAction(async () => (await import("./commands/set.js")).setCommand));

program
  .command("status")
  .description("Show what changed since last sync")
  .action(lazyAction(async () => (await import("./commands/status.js")).statusCommand));

program
  .command("sync")
  .description("Bidirectional sync with LLM-assisted conflict resolution")
  .option("-y, --yes", "Sync all non-conflicting changes without review")
  .action(lazyAction(async () => (await import("./commands/sync.js")).syncCommand));

program
  .command("update")
  .description("Self-update: git pull, npm install, and rebuild rotunda")
  .action(lazyAction(async () => (await import("./commands/update.js")).updateCommand));

program
  .command("where")
  .description("Print the path of the bound dotfiles repo")
  .action(lazyAction(async () => (await import("./commands/where.js")).whereCommand));

// Bare `rotunda` (no args) prints version + full help after commands are
// registered. No version banner is printed before sub-commands so
// machine-parseable output stays clean.
if (process.argv.slice(2).length === 0) {
  process.stdout.write(`rotunda v${VERSION}\n\n`);
  program.outputHelp();
  process.exit(0);
}

await program.parseAsync();
