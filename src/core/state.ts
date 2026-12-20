import { readFile, writeFile, mkdir, rename, access, rm } from "node:fs/promises";
import { join, dirname } from "node:path";
import type { SyncState, DeferredEntry, PendingPublish, PendingPublishEntry, PendingStateDelta } from "./types.js";
import { hashFile } from "../utils/hash.js";

const STATE_DIR = ".rotunda";
const STATE_FILE = "state.json";
const PENDING_PUBLISH_FILE = "pending-publish.json";

/**
 * Get the path to the state file for a given repo.
 */
export function getStatePath(repoPath: string): string {
  return join(repoPath, STATE_DIR, STATE_FILE);
}

/**
 * Get the path to the state directory for a given repo.
 */
export function getStateDir(repoPath: string): string {
  return join(repoPath, STATE_DIR);
}

/**
 * Create an empty initial state.
 */
export function emptyState(): SyncState {
  return {
    lastSync: new Date().toISOString(),
    files: {},
    deferred: {},
  };
}

/**
 * Load the sync state from disk.
 * Returns an empty state if the file doesn't exist.
 */
export async function loadState(repoPath: string): Promise<SyncState> {
  const statePath = getStatePath(repoPath);

  try {
    await access(statePath);
  } catch {
    return emptyState();
  }

  try {
    const raw = await readFile(statePath, "utf-8");
    const parsed = JSON.parse(raw) as SyncState;

    // Validate basic structure
    if (!parsed.lastSync || typeof parsed.files !== "object") {
      console.warn("Warning: state file has invalid structure, starting fresh.");
      return emptyState();
    }

    // Backfill optional fields added in newer schema versions so the rest of
    // the codebase can treat them as required.
    if (!parsed.deferred || typeof parsed.deferred !== "object") {
      parsed.deferred = {};
    }

    return parsed;
  } catch (err) {
    console.warn(`Warning: failed to read state file: ${err}. Starting fresh.`);
    return emptyState();
  }
}

/**
 * Save the sync state to disk atomically.
 * Writes to a temp file first, then renames — prevents corruption
 * if the process is interrupted.
 */
export async function saveState(
  repoPath: string,
  state: SyncState
): Promise<void> {
  const statePath = getStatePath(repoPath);
  const stateDir = dirname(statePath);
  const tempPath = statePath + ".tmp";

  await mkdir(stateDir, { recursive: true });

  const content = JSON.stringify(state, null, 2) + "\n";
  await writeFile(tempPath, content, "utf-8");

  try {
    await rename(tempPath, statePath);
  } catch {
    // On Windows, rename can fail if the target exists. Fallback to direct write.
    await writeFile(statePath, content, "utf-8");
  }
}

/**
 * Update the state after a successful sync operation.
 * Records the hash for each synced file.
 */
export function updateStateFiles(
  state: SyncState,
  rootRepo: string,
  syncedFiles: Map<string, string> // relativePath → hash
): SyncState {
  const updated = { ...state, files: { ...state.files } };

  for (const [relPath, hash] of syncedFiles) {
    const stateKey = rootRepo + "/" + relPath;
    updated.files[stateKey] = {
      hash,
      size: 0, // We don't track size for now
      syncedAt: new Date().toISOString(),
    };
  }

  updated.lastSync = new Date().toISOString();
  return updated;
}

/**
 * Remove files from state that were deleted during sync.
 */
export function removeFromState(
  state: SyncState,
  rootRepo: string,
  deletedPaths: string[]
): SyncState {
  const updated = {
    ...state,
    files: { ...state.files },
    deferred: { ...(state.deferred ?? {}) },
  };

  for (const relPath of deletedPaths) {
    const stateKey = rootRepo + "/" + relPath;
    delete updated.files[stateKey];
    // A deleted file can no longer be deferred-as-conflict; clear the marker
    // so a future sync doesn't surface a phantom row.
    delete updated.deferred[stateKey];
  }

  updated.lastSync = new Date().toISOString();
  return updated;
}

/**
 * Mark a root-prefixed path as deferred. Idempotent.
 * Used by the conflict toolbox 'defer' action — the file's snapshots are
 * written to .rotunda/conflicts/<root>/<path>/ separately.
 */
export function setDeferred(
  state: SyncState,
  stateKey: string,
  reason: DeferredEntry["reason"] = "conflict"
): SyncState {
  const updated = {
    ...state,
    deferred: { ...(state.deferred ?? {}) },
  };
  updated.deferred[stateKey] = {
    reason,
    capturedAt: new Date().toISOString(),
  };
  return updated;
}

/**
 * Clear a deferral marker. Used when the user resolves a deferred row
 * (e.g. by editing the working file and re-running sync, then picking a side).
 */
export function clearDeferred(state: SyncState, stateKey: string): SyncState {
  if (!state.deferred?.[stateKey]) {
    return state;
  }
  const updated = {
    ...state,
    deferred: { ...state.deferred },
  };
  delete updated.deferred[stateKey];
  return updated;
}

export function getPendingPublishPath(repoPath: string): string {
  return join(repoPath, STATE_DIR, PENDING_PUBLISH_FILE);
}

function normalizePendingPath(repoRelPath: string): string {
  return repoRelPath.replace(/\\/g, "/");
}

export async function hashPathOrNull(absPath: string): Promise<string | null> {
  try {
    await access(absPath);
  } catch {
    return null;
  }
  return hashFile(absPath);
}

async function hashRepoFileOrNull(repoPath: string, repoRelPath: string): Promise<string | null> {
  return hashPathOrNull(join(repoPath, repoRelPath));
}

/**
 * Capture the per-path hash and state delta for a pending publish so retries
 * verify on-disk bytes and advance only this transaction's baseline entries.
 */
export async function buildPendingPublishEntries(
  repoPath: string,
  repoPaths: string[],
  nextState: SyncState,
  plannedEntries: readonly PendingPublishEntry[] = [],
): Promise<PendingPublishEntry[]> {
  const unique = [...new Set(repoPaths.map(normalizePendingPath))];
  const plannedByPath = new Map(plannedEntries.map(entry => [normalizePendingPath(entry.path), entry]));
  const entries: PendingPublishEntry[] = [];
  for (const path of unique) {
    const planned = plannedByPath.get(path);
    const expectedHash = planned ? planned.expectedHash : await hashRepoFileOrNull(repoPath, path);
    const fileState = nextState.files[path] ?? null;
    entries.push({
      path,
      stateKey: path,
      expectedHash,
      fileState,
    });
  }
  return entries;
}

/**
 * Verify each pending entry still matches the approved repo bytes or deletion
 * before republishing.
 */
export async function validatePendingPublishEntries(
  repoPath: string,
  entries: PendingPublishEntry[],
): Promise<{ valid: PendingPublishEntry[]; drifted: PendingPublishEntry[] }> {
  const valid: PendingPublishEntry[] = [];
  const drifted: PendingPublishEntry[] = [];
  for (const entry of entries) {
    const actualHash = await hashRepoFileOrNull(repoPath, entry.path);
    if (actualHash === entry.expectedHash) {
      valid.push(entry);
    } else {
      drifted.push(entry);
    }
  }
  return { valid, drifted };
}

/**
 * Apply only the published transaction's delta entries onto the latest saved
 * SyncState, preserving unrelated baseline updates (e.g. from an intervening pull).
 */
export function applyPendingPublishEntries(
  currentState: SyncState,
  entries: PendingPublishEntry[],
): SyncState {
  const updated: SyncState = {
    ...currentState,
    files: { ...currentState.files },
    deferred: { ...(currentState.deferred ?? {}) },
  };
  for (const entry of entries) {
    if (entry.fileState) {
      updated.files[entry.stateKey] = entry.fileState;
    } else {
      delete updated.files[entry.stateKey];
    }
    delete updated.deferred![entry.stateKey];
  }
  updated.lastSync = new Date().toISOString();
  return updated;
}

/**
 * Compute non-publish state.json changes (e.g. pulled files or deferred conflicts)
 * between baseState and nextState so a mixed sync does not lose those baseline
 * updates when publish fails and retries later.
 */
export function computePendingStateDelta(
  baseState: SyncState,
  nextState: SyncState,
  excludeKeys: Set<string>,
): PendingStateDelta[] {
  const keys = new Set<string>([
    ...Object.keys(baseState.files),
    ...Object.keys(nextState.files),
    ...Object.keys(baseState.deferred ?? {}),
    ...Object.keys(nextState.deferred ?? {}),
  ]);
  const deltas: PendingStateDelta[] = [];
  for (const stateKey of keys) {
    if (excludeKeys.has(stateKey)) {
      continue;
    }
    const baseFile = baseState.files[stateKey] ?? null;
    const nextFile = nextState.files[stateKey] ?? null;
    const baseHash = baseFile?.hash ?? null;
    const nextHash = nextFile?.hash ?? null;
    const fileChanged = baseHash !== nextHash;

    const baseDeferred = baseState.deferred?.[stateKey] ?? null;
    const nextDeferred = nextState.deferred?.[stateKey] ?? null;
    const deferredChanged = JSON.stringify(baseDeferred) !== JSON.stringify(nextDeferred);

    if (fileChanged || deferredChanged) {
      const delta: PendingStateDelta = {
        stateKey,
        baseHash,
        fileState: nextFile,
      };
      if (deferredChanged) {
        delta.deferred = nextDeferred;
      }
      deltas.push(delta);
    }
  }
  return deltas;
}

/**
 * Merge carried-over and newly computed non-publish state deltas, keeping the
 * newest delta per stateKey while dropping keys now owned by publish entries.
 */
export function mergePendingStateDeltas(
  priorDeltas: PendingStateDelta[],
  newDeltas: PendingStateDelta[],
  excludeKeys: Set<string>,
): PendingStateDelta[] {
  const merged = new Map<string, PendingStateDelta>();
  for (const delta of priorDeltas) {
    if (!excludeKeys.has(delta.stateKey)) {
      merged.set(delta.stateKey, delta);
    }
  }
  for (const delta of newDeltas) {
    if (!excludeKeys.has(delta.stateKey)) {
      merged.set(delta.stateKey, delta);
    }
  }
  return [...merged.values()];
}

/**
 * Apply non-publish state deltas onto currentState only when each key's current
 * hash still matches the delta's baseHash so intervening pulls are never reverted.
 */
export function applyPendingStateDelta(
  currentState: SyncState,
  deltas: PendingStateDelta[] | undefined,
): SyncState {
  if (!deltas || deltas.length === 0) {
    return currentState;
  }
  const updated: SyncState = {
    ...currentState,
    files: { ...currentState.files },
    deferred: { ...(currentState.deferred ?? {}) },
  };
  for (const delta of deltas) {
    const currentHash = updated.files[delta.stateKey]?.hash ?? null;
    if (currentHash !== delta.baseHash) {
      continue;
    }
    if (delta.fileState) {
      updated.files[delta.stateKey] = delta.fileState;
    } else {
      delete updated.files[delta.stateKey];
    }
    if (delta.deferred !== undefined) {
      if (delta.deferred) {
        updated.deferred![delta.stateKey] = delta.deferred;
      } else {
        delete updated.deferred![delta.stateKey];
      }
    }
  }
  updated.lastSync = new Date().toISOString();
  return updated;
}

function isValidFileState(value: unknown): boolean {
  if (!value || typeof value !== "object") {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.hash === "string" &&
    candidate.hash.length > 0 &&
    typeof candidate.size === "number" &&
    Number.isFinite(candidate.size) &&
    typeof candidate.syncedAt === "string"
  );
}

function isValidDeferredEntry(value: unknown): boolean {
  if (!value || typeof value !== "object") {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return (
    (candidate.reason === "conflict" || candidate.reason === "user") &&
    typeof candidate.capturedAt === "string"
  );
}

function isValidPendingPublish(value: unknown): value is PendingPublish {
  if (!value || typeof value !== "object") {
    return false;
  }
  const parsed = value as Partial<PendingPublish>;
  if (
    typeof parsed.message !== "string" ||
    !Array.isArray(parsed.entries) ||
    parsed.entries.some((entry) => {
      if (!entry || typeof entry !== "object") {
        return true;
      }
      const candidate = entry as unknown as Record<string, unknown>;
      return (
        typeof candidate.path !== "string" ||
        candidate.path.length === 0 ||
        typeof candidate.stateKey !== "string" ||
        candidate.stateKey.length === 0 ||
        (candidate.expectedHash !== null && typeof candidate.expectedHash !== "string") ||
        (candidate.approvedHashes !== undefined &&
          (!Array.isArray(candidate.approvedHashes) ||
            candidate.approvedHashes.some((h) => h !== null && typeof h !== "string"))) ||
        (candidate.fileState !== null && !isValidFileState(candidate.fileState))
      );
    })
  ) {
    return false;
  }
  if (
    parsed.stateDelta !== undefined &&
    (!Array.isArray(parsed.stateDelta) ||
      parsed.stateDelta.some((delta) => {
        if (!delta || typeof delta !== "object") {
          return true;
        }
        const candidate = delta as unknown as Record<string, unknown>;
        return (
          typeof candidate.stateKey !== "string" ||
          candidate.stateKey.length === 0 ||
          (candidate.baseHash !== null && typeof candidate.baseHash !== "string") ||
          (candidate.fileState !== null && !isValidFileState(candidate.fileState)) ||
          (candidate.deferred !== undefined &&
            candidate.deferred !== null &&
            !isValidDeferredEntry(candidate.deferred))
        );
      }))
  ) {
    return false;
  }
  return true;
}

/**
 * Load repo paths and state delta saved before/after a publish attempt so a
 * retry can verify bytes, finish publishing, and advance state.json only on
 * success. Only ENOENT is treated as absent; unreadable or malformed journals
 * throw visibly and are preserved on disk for recovery.
 */
export async function loadPendingPublish(repoPath: string): Promise<PendingPublish | null> {
  const pendingPath = getPendingPublishPath(repoPath);
  let raw: string;
  try {
    raw = await readFile(pendingPath, "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return null;
    }
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Failed to read pending publish journal (${pendingPath}): ${detail}. ` +
        `Inspect unpublished repo changes before repairing or removing it.`,
      { cause: err },
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Malformed pending publish journal (${pendingPath}): ${detail}. ` +
        `Inspect unpublished repo changes before repairing or removing it.`,
      { cause: err },
    );
  }

  if (!isValidPendingPublish(parsed)) {
    throw new Error(
      `Invalid pending publish journal schema (${pendingPath}). ` +
        `Inspect unpublished repo changes before repairing or removing it.`,
    );
  }
  return parsed;
}

export async function savePendingPublish(
  repoPath: string,
  pending: PendingPublish,
): Promise<void> {
  const pendingPath = getPendingPublishPath(repoPath);
  const stateDir = dirname(pendingPath);
  const tempPath = pendingPath + ".tmp";

  await mkdir(stateDir, { recursive: true });
  const content = JSON.stringify(pending, null, 2) + "\n";
  await writeFile(tempPath, content, "utf-8");

  try {
    await rename(tempPath, pendingPath);
  } catch {
    await writeFile(pendingPath, content, "utf-8");
  }
}

export async function clearPendingPublish(repoPath: string): Promise<void> {
  await rm(getPendingPublishPath(repoPath), { force: true });
}
