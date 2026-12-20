# Manifest Reference

The `rotunda.json` manifest file defines what rotunda syncs, where it syncs from, and what to exclude. It lives in the root of your dotfiles repository.

## Schema Overview

```json
{
  "version": 1,
  "roots": [
    {
      "name": "claude",
      "local": "~/.claude",
      "repo": ".claude",
      "include": ["skills/**", "CLAUDE.md"],
      "exclude": ["node_modules", "cache"]
    }
  ],
  "globalExclude": ["node_modules", ".git", "**/*.log"],
  "machineOverrides": {
    "wisp": {
      "exclude": [".npmrc"],
      "roots": {
        "copilot": { "exclude": ["config.json"] }
      }
    }
  }
}
```

The manifest has four top-level fields:

| Field           | Type       | Required | Default | Description                                       |
|-----------------|------------|----------|---------|---------------------------------------------------|
| `version`       | `number`   | Yes      | —       | Schema version. Must be `1`.                      |
| `roots`         | `array`    | Yes      | —       | Array of sync root definitions (see below).       |
| `globalExclude` | `string[]` | No       | `[]`    | Glob patterns excluded from **all** roots.        |
| `machineOverrides` | `object` | No    | —       | Per-machine exclude overrides (see below).        |
| `vcs`           | `"git" \| "soda"` | No | `"git"` | VCS backend for the write path. See [VCS Backend](#vcs-backend). Auto-detected at `rotunda bind` time. |

## Roots

Each entry in the `roots` array maps a local directory on your machine to a directory in the repository. Rotunda syncs files bidirectionally between these two directories.

### Root Fields

| Field     | Type       | Required | Default | Description                                                |
|-----------|------------|----------|---------|------------------------------------------------------------|
| `name`    | `string`   | Yes      | —       | Human-readable identifier for this root (e.g., `"claude"`). Must be non-empty and unique across roots. |
| `local`   | `string`   | Yes      | —       | Absolute path to the local directory. Supports `~` for home directory (e.g., `"~/.claude"`). |
| `repo`    | `string`   | Yes      | —       | Relative path within the repository (e.g., `".claude"`).   |
| `include` | `string[]` | Yes      | —       | Glob patterns for files to include. An empty array `[]` means include everything not excluded. |
| `exclude` | `string[]` | Yes      | —       | Glob patterns for files to exclude from this root.         |
| `pruneEmptyDirs` | `boolean \| string[]` | No | `false` | Controls cleanup of empty parent directories after deletes in this root.<br>• `false`/omitted: no pruning.<br>• `true`: prune any empty parent up to the root.<br>• `string[]`: prune only when the deleted file lives under one of these sub-paths; the walk stops at the matching sub-path (longest prefix wins). Applies to both local and repo sides. See [Pruning Empty Directories](#pruning-empty-directories). |

### Path Resolution

- **Tilde expansion**: Paths starting with `~/` are expanded to your home directory (`$HOME` on Unix, `%USERPROFILE%` on Windows).
- **Path normalization**: All paths are normalized to use the platform's native separator.
- **Repo paths**: Always relative to the repository root. Do not use absolute paths.

## Glob Pattern Syntax

Rotunda uses [minimatch](https://github.com/isaacs/minimatch) for glob pattern matching. Patterns use forward slashes (`/`) regardless of the operating system.

| Pattern        | Matches                                            | Example                              |
|----------------|----------------------------------------------------|--------------------------------------|
| `*`            | Any characters within a single path segment        | `*.md` matches `README.md`           |
| `**`           | Any characters across multiple path segments       | `skills/**` matches `skills/a/b.md`  |
| `?`            | Exactly one character                              | `file?.txt` matches `file1.txt`      |
| `*.ext`        | All files with a given extension                   | `*.log` matches `debug.log`          |
| `dir/**`       | Everything inside a directory, recursively         | `agents/**` matches `agents/x/y.ts`  |
| `name`         | Exact segment match (no slash = matches any level) | `node_modules` excludes it anywhere  |

### Include vs. Exclude Behavior

1. **Exclude patterns are checked first** — exclude always wins over include.
2. **Segment matching for excludes** — if an exclude pattern contains no `/` or `*`, it matches against any individual path segment. For example, `node_modules` in the exclude list will match `foo/node_modules/bar.js`.
3. **If `include` is empty** — all files not excluded are included.
4. **If `include` is non-empty** — a file must match at least one include pattern to be tracked.

### Managing Tracked Paths

You can grow or shrink tracked scope by pointing Rotunda at an existing local file or directory:

```bash
rotunda add <path>
rotunda remove <path>
```

These commands:

- resolve `~`, absolute paths, and relative paths from your current shell
- edit the base manifest's `roots[].include` / `roots[].exclude` arrays
- preview the manifest diff plus repo/state changes
- require confirmation before any files are copied or deleted
- commit and push the resulting repo changes

For `add`, Rotunda either:

- adds an inferred include to an existing root, or
- prompts for a new root name and creates a new root if nothing matches

For `remove`, Rotunda either:

- removes an exact include,
- adds an exclude when the path sits under a broader include, or
- removes the whole root when you target that root directory directly

They do **not** manage:

- `globalExclude`
- `machineOverrides`

If you need to make larger structural edits than that, edit `rotunda.json` directly.

### Pruning Empty Directories

By default, rotunda only deletes files. When a delete leaves behind an empty directory hierarchy, those empty directories stay on disk and inside the repo working tree — git does not track empty directories, but the local copy still shows them.

`pruneEmptyDirs` controls automatic cleanup:

**Whole-root pruning** (`true`): prune any empty parent up to (but not including) the root itself.

```json
{
  "name": "claude",
  "local": "~/.claude",
  "repo": ".claude",
  "include": ["skills/**"],
  "exclude": [],
  "pruneEmptyDirs": true
}
```

**Scoped sub-path pruning** (`string[]`): prune only when the deleted file lives under one of the listed sub-paths. This lets a single root mix prune-friendly subtrees with subtrees that must keep their directory shape:

```json
{
  "name": "copilot",
  "local": "~/.copilot",
  "repo": ".copilot",
  "include": ["**/*"],
  "exclude": [],
  "pruneEmptyDirs": ["skills", "extensions/cache"]
}
```

In the example above, deleting `~/.copilot/skills/foo/bar.md` may prune `skills/foo` (and `skills` itself stays as the boundary), but deleting `~/.copilot/prompts/old.md` does not prune anything — `prompts` is outside the boundary list.

Behavior:

- **End-of-sync sweep:** Every `rotunda sync` walks each prune boundary on both sides and removes any empty descendant directory — even ones the user (or another tool) created outside of a rotunda delete. The sweep runs unconditionally, including syncs where no files change, so `pruneEmptyDirs` behaves like a desired state and not just a reaction to file deletes in this run.
- **Delete-driven prune:** After every successful `delete-local` or `delete-repo` op on a root with `pruneEmptyDirs` enabled, rotunda walks the file's parent directories upward and removes each one that is now empty (this also feeds the same log lines).
- For `true`, the walk stops at the root boundary (`local` for local-side deletes, `repo` for repo-side deletes).
- For `string[]`, the walk stops at the longest matching sub-path. If no sub-path covers a deleted file, that delete does not trigger pruning; the sweep still cleans empty descendants of each listed sub-path.
- Sub-path entries are literal path segments (not globs). They are interpreted symmetrically against both `local` and `repo`.
- The root directory itself is never removed, and explicit sub-path boundaries are never removed either, even when they end up empty.
- Each pruned directory is logged as `PRUNE-LOCAL <root>/<dir>` or `PRUNE-REPO <root>/<dir>`, interleaved with the file ops in the apply output. A summary line `Pruned N empty dirs (L local, R repo).` is printed at the end of sync.
- The sync TUI tags delete rows that fall under a prune boundary with `(may prune empty parents)` — exact pruned directories are only known after apply runs.

Default is `false` to preserve existing behavior for tools that rely on an empty directory continuing to exist.

You can toggle this field from the CLI without hand-editing `rotunda.json`:

```bash
rotunda add ~/.claude/skills --prune-empty-dirs                       # boolean true (whole root)
rotunda set claude --prune-empty-dirs                                 # boolean true
rotunda set copilot --prune-empty-dirs skills                         # scope to one sub-path
rotunda set copilot --prune-empty-dirs skills --prune-empty-dirs cache  # multiple sub-paths
rotunda set claude --no-prune-empty-dirs                              # turn it back off
```

Repeating `--prune-empty-dirs <path>` accumulates a sub-path list. Passing `--prune-empty-dirs` with no value sets it to `true` (whole root). `--no-prune-empty-dirs` clears the field. See [`rotunda add`](commands.md#rotunda-add) and [`rotunda set`](commands.md#rotunda-set) for details.


### Global Excludes

The `globalExclude` array applies to every root. Use it for patterns that should always be excluded regardless of root:

```json
"globalExclude": ["node_modules", ".git", "**/*.log", "**/*.tmp", "__pycache__"]
```

## Machine Overrides

The `machineOverrides` field lets you exclude specific files or patterns on specific machines. This is useful when some machines shouldn't sync certain configs (e.g., work-only skills on a personal machine).

Hostnames are matched **case-insensitively** against `os.hostname()`.

### Structure

```json
{
  "machineOverrides": {
    "<hostname>": {
      "exclude": ["<pattern>", ...],
      "roots": {
        "<root-name>": {
          "exclude": ["<pattern>", ...]
        }
      }
    }
  }
}
```

| Field | Type | Description |
|-------|------|-------------|
| `<hostname>` | `string` (key) | Machine hostname, matched case-insensitively. |
| `exclude` | `string[]` | Additional patterns added to `globalExclude` on this machine. |
| `roots.<name>.exclude` | `string[]` | Additional patterns added to the named root's `exclude` on this machine. |

### How It Works

When rotunda loads the manifest, it checks `os.hostname()` against the keys in `machineOverrides` (case-insensitive). If a match is found:

1. The machine's `exclude` patterns are **merged** into `globalExclude`
2. Each root's override `exclude` patterns are **merged** into that root's `exclude`
3. Only one machine can match (first match wins)

This is additive-only — you can only add excludes per machine, not includes. This keeps the behavior predictable: every machine gets the base config minus its specific exclusions.

### Example: Work vs. Personal Machine

```json
{
  "version": 1,
  "roots": [
    {
      "name": "claude",
      "local": "~/.claude",
      "repo": ".claude",
      "include": ["skills/**", "agents/**", "hooks/**", "CLAUDE.md", "settings.json"],
      "exclude": ["node_modules", "cache"]
    },
    {
      "name": "copilot",
      "local": "~/.copilot",
      "repo": ".copilot",
      "include": ["agents/**", "extensions/**", "hooks/**", "config.json"],
      "exclude": ["node_modules"]
    }
  ],
  "globalExclude": ["node_modules", ".git"],
  "machineOverrides": {
    "wisp": {
      "exclude": [".npmrc"],
      "roots": {
        "claude": {
          "exclude": ["skills/odsp-web/**", "skills/rumone/**"]
        },
        "copilot": {
          "exclude": ["config.json"]
        }
      }
    }
  }
}
```

In this example, on the machine named `wisp`:
- `.npmrc` is excluded globally
- `skills/odsp-web/**` and `skills/rumone/**` are excluded from the claude root
- `config.json` is excluded from the copilot root
- All other machines get the full config

### Checking Which Overrides Applied

Run `rotunda doctor` to see which machine was matched:
```
Manifest ............ ✅ rotunda.json valid (2 roots, applied overrides for: wisp)
```

## VCS Backend

The optional `vcs` field selects how rotunda commits and pushes changes. It travels with the repo so every machine that clones it publishes the same way.

| Value    | Behavior |
|----------|----------|
| `"git"` (default) | Stage the changed paths, commit, and push with git. Used when `vcs` is absent. |
| `"soda"` | For [Soda](https://github.com/supermem613/soda)-managed repos. Soda 1.22 pins the inspected push endpoint, tip, and source. It can submit selected default-changelist paths, including case-only moves, and push the resulting commit in one call. Soda 1.20 needs a separate worktree check for case-only moves. Soda 1.19 submits and pushes separately. |

**Large path sets:** Rotunda passes literal paths over standard input, so Windows command-line limits do not split the submit. Older Soda versions use the `rotunda` changelist and split large path lists into `sd assign` batches.

**Auto-detection:** `rotunda bind` runs a soda preflight against the target repo. If the repo is soda-managed, bind writes `"vcs": "soda"` into `rotunda.json` for you, so you normally never set this field by hand.

**Approval:** With Soda 1.24 or later, Rotunda previews the exact paths, checks ownership and approved bytes or deletions, then submits and pushes with the preview token. Soda rejects a changed candidate before it commits. The guarded preview requires a publication binding. Soda 1.24 also requires a local HEAD. With Soda 1.25, Rotunda can publish the first commit if both local HEAD and the destination branch are absent.

**Recovery:** With Soda 1.23 and later, Rotunda checks the bound destination and reads filtered outgoing history once, whether the branch exists or not. It checks for pending changelist owners in a scoped file batch, without listing every opened file. Soda 1.24 requires the binding in the file call itself. Soda 1.25 does the same for history and lets Rotunda check both history and file status in one call for mixed retries. The checks use the live push endpoint, even when the fetch URL differs. Outgoing history checks both ends of a rename and excludes history published on other branches when the destination branch is new. A push-only retry pins the endpoint, local HEAD, and destination tip from the recovery check.

**HTTP redirects:** Soda 1.25 offers an opt-in `soda.noRedirects=true` Git setting. It blocks HTTP(S) redirects during publication. It uses public trust roots without native credential callbacks, so leave it off unless your remote supports this mode.

**Reads:** Status and diff use Git. Pull uses the selected backend (`sd pull` for Soda).

**Self-update:** `rotunda update` detects at runtime whether its own install repo is soda-managed and pulls with `sd` when it is, otherwise git. The install repo has no `rotunda.json`, so this is decided by probing soda directly rather than by the manifest `vcs` field.

**If the field is wrong:** In a soda-managed repo configured for git, soda's git hooks block raw git writes. Rotunda detects that and tells you to set `"vcs": "soda"` (or re-run `rotunda bind`).

## Default Configuration

When you run `rotunda init`, the following manifest is created if no `rotunda.json` exists:

```json
{
  "version": 1,
  "roots": [
    {
      "name": "claude",
      "local": "~/.claude",
      "repo": ".claude",
      "include": [
        "skills/**",
        "agents/**",
        "hooks/**",
        "CLAUDE.md",
        "settings.json",
        "mcp.json"
      ],
      "exclude": [
        "node_modules",
        "cache",
        "sessions",
        "history.jsonl",
        "*.credentials*",
        "telemetry",
        "debug",
        "downloads",
        "file-history",
        "paste-cache",
        "plans",
        "session-env",
        "shell-snapshots",
        "stats-cache.json",
        "statsig",
        "tasks",
        "todos",
        "transcripts",
        "ide",
        "backups",
        "commands",
        "plugins",
        "projects",
        "policy-limits.json",
        "settings.local.json",
        "config.json"
      ]
    },
    {
      "name": "copilot",
      "local": "~/.copilot",
      "repo": ".copilot",
      "include": [
        "agents/**",
        "extensions/**",
        "hooks/**",
        "config.json",
        "permissions-config.json"
      ],
      "exclude": [
        "node_modules",
        "logs",
        "session-state",
        "session-store*",
        "crash-context",
        "ide",
        "installed-plugins",
        "marketplace-cache",
        "mcp-oauth-config",
        "pkg",
        "restart",
        "command-history-state.json"
      ]
    }
  ],
  "globalExclude": [
    "node_modules",
    ".git",
    "**/*.log",
    "**/*.tmp",
    "__pycache__"
  ]
}
```

This default configuration syncs Claude Code and Copilot CLI customizations (skills, agents, hooks, settings) while excluding ephemeral data (sessions, caches, logs, telemetry).

## Examples

### Adding a Custom Root

To sync your Neovim configuration alongside Claude and Copilot:

```json
{
  "version": 1,
  "roots": [
    { "...existing roots..." },
    {
      "name": "nvim",
      "local": "~/.config/nvim",
      "repo": "nvim",
      "include": [],
      "exclude": ["plugin/packer_compiled.lua", "*.bak"]
    }
  ],
  "globalExclude": ["node_modules", ".git", "**/*.log", "**/*.tmp"]
}
```

Setting `include` to `[]` means every file in `~/.config/nvim` is tracked (except excluded patterns). The repo counterpart will be the `nvim/` directory in your dotfiles repo.

### Excluding Additional Patterns

To prevent large or sensitive files from syncing:

```json
{
  "exclude": [
    "node_modules",
    "*.credentials*",
    "*.secret",
    "large-model-weights/**",
    "*.db"
  ]
}
```

### Minimal Manifest

The simplest possible manifest tracks a single directory:

```json
{
  "version": 1,
  "roots": [
    {
      "name": "dotfiles",
      "local": "~/dotfiles-local",
      "repo": "dotfiles",
      "include": [],
      "exclude": []
    }
  ]
}
```

## Schema Versioning

The `version` field enables future evolution of the manifest format. Currently, the only supported version is `1`. If the schema changes in a future release, rotunda will validate against the declared version and provide migration guidance.

Rotunda validates the manifest on every command using [Zod](https://zod.dev/) schema validation. If the manifest is invalid, you will see a clear error message listing each issue:

```
Error: Invalid manifest at /path/to/rotunda.json:
  • version: unsupported manifest version (expected 1)
  • roots.0.name: root name must be non-empty
```

## Related

- [Command Reference](commands.md) — all rotunda commands
- [Architecture Guide](architecture.md) — how the manifest feeds into the sync engine
