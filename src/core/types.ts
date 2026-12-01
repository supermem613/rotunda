/**
 * Core types for rotunda sync engine.
 */

/** A sync root: maps a local directory to a repo directory. */
export interface SyncRoot {
  name: string;
  local: string; // absolute path after ~ resolution
  repo: string; // relative path within the repo
  include: string[];
  exclude: string[];
  /**
   * Controls whether rotunda removes empty parent directories after deletes
   * in this root, and where the prune walk stops.
   *
   *   - `false` / omitted (default): no pruning. Empty parents stay.
   *   - `true`: prune any empty parent up to (but not including) the root
   *     directory itself. Applies to both local and repo sides symmetrically.
   *   - `string[]`: each entry is a sub-path relative to the root. A delete
   *     only prunes if the file sits under one of these sub-paths, and the
   *     walk stops at the matching sub-path (longest prefix wins). Use this
   *     when you want a root with mixed semantics, e.g. prune under
   *     `skills/` but leave the rest of the root alone.
   *
   * Sub-path strings are literal path segments (not globs). They are
   * resolved against both `local` and `repo` so the behavior stays
   * symmetric across sides.
   */
  pruneEmptyDirs?: boolean | string[];
}

/** Per-root override within a machine override. */
export interface MachineRootOverride {
  exclude?: string[];
}

/** Per-machine overrides — matched case-insensitively against os.hostname(). */
export interface MachineOverride {
  exclude?: string[];
  roots?: Record<string, MachineRootOverride>;
}

/** The rotunda manifest (rotunda.json). */
export interface Manifest {
  version: number;
  roots: SyncRoot[];
  globalExclude: string[];
  /** Raw machine overrides from the manifest (before applying). */
  machineOverrides?: Record<string, MachineOverride>;
  /** VCS backend for the write path. Absent means "git". */
  vcs?: "git" | "soda";
  /** The hostname that was matched (if any), for display purposes. */
  appliedMachine?: string;
}

/** Action type for a file change. */
export type ChangeAction =
  | "added"
  | "modified"
  | "deleted"
  | "conflict";

/** Which side originated the change. */
export type ChangeSide = "local" | "repo" | "both";

/** A detected file change between local, state, and repo. */
export interface FileChange {
  /** Relative path within the sync root (e.g., "skills/commit/SKILL.md"). */
  relativePath: string;
  /** Which sync root this file belongs to. */
  rootName: string;
  /** What kind of change. */
  action: ChangeAction;
  /** Which side changed. */
  side: ChangeSide;
  /** SHA256 hash of the local version (if exists). */
  localHash?: string;
  /** SHA256 hash of the repo version (if exists). */
  repoHash?: string;
  /** SHA256 hash from the last sync state (if exists). */
  stateHash?: string;
}

/** Per-file state record from the last sync. */
export interface FileState {
  hash: string;
  size: number;
  syncedAt: string; // ISO 8601
}

/** A file whose conflict resolution has been deferred to a later sync. */
export interface DeferredEntry {
  /** Why this row is deferred. 'conflict' = user pressed defer in TUI; 'user' = reserved. */
  reason: "conflict" | "user";
  /** ISO 8601 timestamp when the deferral was captured. */
  capturedAt: string;
}

/** The full sync state for a machine. */
export interface SyncState {
  lastSync: string; // ISO 8601
  files: Record<string, FileState>;
  /**
   * Map of root-prefixed path → deferral metadata. Sync skips deferred rows
   * in the apply pass and surfaces them in the TUI as 'deferred (resolve via
   * .rotunda/conflicts/...)'. Optional for backward compatibility with state
   * files written by earlier rotunda versions.
   */
  deferred?: Record<string, DeferredEntry>;
}

/** One repo path and state delta awaiting a verified publish. */
export interface PendingPublishEntry {
  path: string;
  stateKey: string;
  /** Expected SHA-256 hash of the repo file on disk, or null when deleted. */
  expectedHash: string | null;
  /** Earlier rotunda-approved hashes for this path that may still exist in unpushed commits. */
  approvedHashes?: Array<string | null>;
  /** FileState to apply to state.json once publish succeeds, or null to delete. */
  fileState: FileState | null;
}

/** One non-publish state.json change (e.g. a pulled file or deferral) carried by a pending transaction. */
export interface PendingStateDelta {
  stateKey: string;
  /** Hash in state.json before this transaction, or null if absent. */
  baseHash: string | null;
  /** FileState to apply to state.json once publish succeeds, or null to delete. */
  fileState: FileState | null;
  /** DeferredEntry change to apply once publish succeeds, null to delete, or omitted if unchanged. */
  deferred?: DeferredEntry | null;
}

/** Transaction delta waiting for a verified publish before advancing state.json. */
export interface PendingPublish {
  message: string;
  entries: PendingPublishEntry[];
  /** Non-publish state changes from the same transaction (e.g. pulled files in a mixed sync). */
  stateDelta?: PendingStateDelta[];
}

/** Result of a doctor check. */
export type CheckStatus = "pass" | "warn" | "fail";

export interface DoctorCheck {
  name: string;
  status: CheckStatus;
  message: string;
  details?: string[];
}

/** LLM review decision for a file. */
export type ReviewDecision = "approve" | "reject" | "reshape" | "skip";

/** Result of reviewing a single file change. */
export interface ReviewResult {
  change: FileChange;
  decision: ReviewDecision;
  /** If reshaped, the new file content. */
  reshapedContent?: string;
}
