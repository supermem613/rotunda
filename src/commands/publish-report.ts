import chalk from "chalk";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import type { PublishApproval, VcsBackend } from "../utils/vcs.js";
import type {
  Manifest,
  PendingPublish,
  PendingPublishEntry,
  PendingStateDelta,
  SyncState,
} from "../core/types.js";
import { isGitRepo, type VerifiedPushTarget } from "../utils/git.js";
import {
  loadState,
  saveState,
  loadPendingPublish,
  savePendingPublish,
  clearPendingPublish,
  buildPendingPublishEntries,
  validatePendingPublishEntries,
  applyPendingPublishEntries,
  computePendingStateDelta,
  mergePendingStateDeltas,
  applyPendingStateDelta,
  hashPathOrNull,
} from "../core/state.js";

export interface PublishReportOptions {
  failureMessage: string;
  leadingNewline?: boolean;
  log?: (line: string) => void;
  /** Internal: set by sync/push recovery paths that already checked pending drift. */
  skipPendingDriftGuard?: boolean;
  /** Verified destination snapshot from outgoing-history check so push enforces the same tip. */
  verifiedTarget?: VerifiedPushTarget;
  approvals?: readonly PublishApproval[];
}

export async function publishAndReport(
  backend: VcsBackend,
  cwd: string,
  paths: string[],
  commitMsg: string,
  options: PublishReportOptions,
): Promise<boolean> {
  const log = options.log ?? console.log;
  const prefix = options.leadingNewline ? "\n  " : "  ";

  if (!options.skipPendingDriftGuard) {
    try {
      const pending = await loadPendingPublish(cwd);
      if (pending && pending.entries.length > 0) {
        const pendingPaths = pending.entries.map((entry) => entry.path);
        const published = backend.getPublishedPaths
          ? await backend.getPublishedPaths(cwd, pendingPaths)
          : new Set<string>();
        const unpublished = pending.entries.filter((entry) => !published.has(entry.path));
        if (unpublished.length > 0) {
          reportPendingPublishBlock(
            unpublished.map((entry) => entry.path),
            Boolean(options.leadingNewline),
            log,
          );
          log(chalk.yellow(`${prefix}⚠ ${options.failureMessage}`));
          return false;
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log(chalk.yellow(`${prefix}⚠ ${options.failureMessage}`));
      log(chalk.dim("    " + msg.split("\n").join("\n    ")));
      return false;
    }
  }

  try {
    const result = backend.publishApproved && options.approvals
      ? await backend.publishApproved(cwd, options.approvals, commitMsg, options.verifiedTarget)
      : options.verifiedTarget
        ? await backend.publish(cwd, paths, commitMsg, options.verifiedTarget)
        : await backend.publish(cwd, paths, commitMsg);
    if (result.committedPaths.length > 0) {
      const count = result.committedPaths.length;
      if (result.pushed) {
        log(chalk.green(`${prefix}✓ Committed and pushed ${count} file(s): "${commitMsg}"`));
      } else {
        log(chalk.green(`${prefix}✓ Committed ${count} file(s) (not pushed): "${commitMsg}"`));
      }
    } else if (result.pushed) {
      log(chalk.green(`${prefix}✓ No new repo changes to commit; pushed pending commits.`));
    } else {
      log(chalk.dim(`${prefix}No repo changes to commit (working tree already matched).`));
    }
    return true;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log(chalk.yellow(`${prefix}⚠ ${options.failureMessage}`));
    log(chalk.dim("    " + msg.split("\n").join("\n    ")));
    return false;
  }
}

function reportPendingPublishBlock(
  pendingPaths: string[],
  leadingNewline: boolean,
  log: (line: string) => void,
): void {
  const prefix = leadingNewline ? "\n  " : "  ";
  const preview = pendingPaths.slice(0, 5).join(", ");
  const extra = pendingPaths.length > 5 ? ` (+${pendingPaths.length - 5} more)` : "";
  log(
    chalk.yellow(
      `${prefix}⚠ Refusing to publish while earlier pending repo file(s) remain unpublished: ${preview}${extra}.`,
    ),
  );
  log(
    chalk.dim(
      "    Resolve or publish those pending changes (via `rotunda sync` or manual review/push) before publishing other changes.",
    ),
  );
}

function reportDriftedPending(
  driftedPaths: string[],
  leadingNewline: boolean,
  log: (line: string) => void,
): void {
  const prefix = leadingNewline ? "\n  " : "  ";
  const preview = driftedPaths.slice(0, 5).join(", ");
  const extra = driftedPaths.length > 5 ? ` (+${driftedPaths.length - 5} more)` : "";
  log(
    chalk.yellow(
      `${prefix}⚠ Pending repo file(s) changed outside rotunda since the last failed publish: ${preview}${extra}.`,
    ),
  );
  log(
    chalk.dim(
      "    Refusing to auto-publish unreviewed changes. Review, commit, and push them manually (or revert to the pending version), then re-run `rotunda sync`.",
    ),
  );
}

interface ReconcileDriftedResult {
  reconciled: PendingPublishEntry[];
  unresolvedDrifted: PendingPublishEntry[];
  reconciledStateEntries: PendingPublishEntry[];
}

/**
 * Reconcile drifted pending entries that the user has explicitly committed and
 * pushed outside rotunda. Never auto-publishes drifted bytes; only clears the
 * block when the backend verifies the path is clean in HEAD and pushed upstream.
 * Advances state.json for a reconciled path only when local and repo bytes match.
 */
async function reconcileDriftedEntries(
  backend: VcsBackend,
  cwd: string,
  drifted: PendingPublishEntry[],
  manifest?: Manifest,
  observedPublished?: ReadonlySet<string>,
): Promise<ReconcileDriftedResult> {
  if (drifted.length === 0) {
    return { reconciled: [], unresolvedDrifted: drifted, reconciledStateEntries: [] };
  }

  const publishedPaths = observedPublished ?? await backend.getPublishedPaths?.(cwd, drifted.map(entry => entry.path));
  const reconciled: PendingPublishEntry[] = [];
  const unresolvedDrifted: PendingPublishEntry[] = [];
  const reconciledStateEntries: PendingPublishEntry[] = [];
  const now = new Date().toISOString();

  for (const entry of drifted) {
    if (!publishedPaths?.has(entry.path)) {
      unresolvedDrifted.push(entry);
      continue;
    }
    reconciled.push(entry);

    if (!manifest) {
      continue;
    }
    const rootDef = manifest.roots.find((root) => entry.stateKey.startsWith(root.repo + "/"));
    if (!rootDef) {
      continue;
    }
    const relPath = entry.stateKey.slice(rootDef.repo.length + 1);
    const [localHash, repoHash] = await Promise.all([
      hashPathOrNull(join(rootDef.local, relPath)),
      hashPathOrNull(join(cwd, entry.path)),
    ]);
    if (localHash === repoHash) {
      reconciledStateEntries.push({
        ...entry,
        expectedHash: repoHash,
        fileState: repoHash ? { hash: repoHash, size: 0, syncedAt: now } : null,
      });
    }
  }

  return { reconciled, unresolvedDrifted, reconciledStateEntries };
}

function reportReconciledPending(
  reconciledPaths: string[],
  leadingNewline: boolean,
  log: (line: string) => void,
): void {
  const prefix = leadingNewline ? "\n  " : "  ";
  const preview = reconciledPaths.slice(0, 5).join(", ");
  const extra = reconciledPaths.length > 5 ? ` (+${reconciledPaths.length - 5} more)` : "";
  log(
    chalk.green(
      `${prefix}✓ Reconciled ${reconciledPaths.length} manually published file(s): ${preview}${extra}.`,
    ),
  );
}

/**
 * Verify local-side state deltas actually exist on local disk before replaying
 * them into state.json so an interrupted sync cannot advance a baseline for a
 * pull or local deletion that never ran.
 */
async function filterVerifiedStateDeltas(
  deltas: PendingStateDelta[] | undefined,
  manifest?: Manifest,
): Promise<PendingStateDelta[]> {
  if (!deltas || deltas.length === 0 || !manifest) {
    return deltas ?? [];
  }
  const verified: PendingStateDelta[] = [];
  for (const delta of deltas) {
    const expectedHash = delta.fileState?.hash ?? null;
    if (expectedHash === delta.baseHash && delta.deferred !== undefined) {
      verified.push(delta);
      continue;
    }
    const rootDef = manifest.roots.find((root) => delta.stateKey.startsWith(root.repo + "/"));
    if (!rootDef) {
      verified.push(delta);
      continue;
    }
    const relPath = delta.stateKey.slice(rootDef.repo.length + 1);
    const localPath = join(rootDef.local, relPath);
    const localHash = await hashPathOrNull(localPath);
    if (localHash === expectedHash) {
      if (delta.fileState && delta.fileState.size === 0) {
        try {
          const info = await stat(localPath);
          verified.push({
            ...delta,
            fileState: { ...delta.fileState, size: info.size },
          });
          continue;
        } catch {
          // Fall through with original delta if stat fails.
        }
      }
      verified.push(delta);
    }
  }
  return verified;
}

async function checkOutgoingHistory(
  backend: VcsBackend,
  cwd: string,
  entries: ReadonlyArray<PendingPublishEntry>,
  diskDrifted: ReadonlyArray<PendingPublishEntry>,
  publishingFresh = false,
): Promise<{ unapprovedPaths: Set<string>; verifiedTarget?: VerifiedPushTarget; publishedPaths?: Set<string> }> {
  if (diskDrifted.length > 0 && (entries.length > 0 || publishingFresh)) {
    const observed = await backend.inspectPending?.(cwd, entries, diskDrifted.map(entry => entry.path));
    if (observed) {
      return { ...observed, verifiedTarget: observed.verifiedTarget ?? undefined };
    }
  }
  if (backend.checkUnapprovedOutgoingPaths) {
    const result = await backend.checkUnapprovedOutgoingPaths(cwd, entries);
    return {
      unapprovedPaths: result.unapprovedPaths,
      verifiedTarget: result.verifiedTarget ?? undefined,
    };
  }
  const unapprovedPaths = backend.getUnapprovedOutgoingPaths
    ? await backend.getUnapprovedOutgoingPaths(cwd, entries)
    : new Set<string>();
  return { unapprovedPaths };
}

export interface RetryPendingOptions {
  commandLabel: string;
  failureMessage: string;
  manifest?: Manifest;
  leadingNewline?: boolean;
  log?: (line: string) => void;
}

/**
 * Shared pending-publish recovery when a command finds no new changes to apply.
 * Validates on-disk repo bytes against the original approved hashes, reconciles
 * drifted entries only when verified manually committed and pushed, blocks
 * publication while any unresolved drift exists so unpushed local commits cannot
 * ride along on push, and verifies local-only state deltas before replaying.
 */
export async function retryPendingPublish(
  backend: VcsBackend,
  cwd: string,
  pending: PendingPublish | null,
  options: RetryPendingOptions,
): Promise<boolean> {
  if (!pending || pending.entries.length === 0 || !(await isGitRepo(cwd))) {
    return false;
  }

  const log = options.log ?? console.log;
  const { valid: diskValid, drifted: diskDrifted } = await validatePendingPublishEntries(cwd, pending.entries);
  const { unapprovedPaths: unapprovedOutgoing, verifiedTarget, publishedPaths } = await checkOutgoingHistory(
    backend,
    cwd,
    diskValid,
    diskDrifted,
  );
  const valid = diskValid.filter((entry) => !unapprovedOutgoing.has(entry.path));
  const drifted = [
    ...diskDrifted,
    ...diskValid.filter((entry) => unapprovedOutgoing.has(entry.path)),
  ];
  const { reconciled, unresolvedDrifted, reconciledStateEntries } = await reconcileDriftedEntries(
    backend,
    cwd,
    drifted,
    options.manifest,
    publishedPaths,
  );
  // A mixed observation shares the lease checked by the publish attempt.
  const reconciliationNeedsPublish = publishedPaths !== undefined &&
    unresolvedDrifted.length === 0 && valid.length > 0;
  if (unresolvedDrifted.length > 0) {
    reportDriftedPending(
      unresolvedDrifted.map((entry) => entry.path),
      Boolean(options.leadingNewline),
      log,
    );
  }

  let publishOk = true;
  if (unresolvedDrifted.length > 0) {
    // Do not commit/push other pending files while unresolved drift exists;
    // a push would also publish any unpushed local commits of drifted files.
    if (reconciled.length > 0) {
      if (reconciledStateEntries.length > 0) {
        const currentState = await loadState(cwd);
        await saveState(cwd, applyPendingPublishEntries(currentState, reconciledStateEntries));
      }
      await savePendingPublish(cwd, {
        message: pending.message,
        entries: [...unresolvedDrifted, ...valid],
        ...(pending.stateDelta && pending.stateDelta.length > 0 ? { stateDelta: pending.stateDelta } : {}),
      });
    }
  } else if (valid.length > 0) {
    publishOk = await publishAndReport(
      backend,
      cwd,
      valid.map((entry) => entry.path),
      pending.message,
      {
        failureMessage: options.failureMessage,
        leadingNewline: options.leadingNewline,
        log,
        skipPendingDriftGuard: true,
        verifiedTarget,
        approvals: valid,
      },
    );
    if (publishOk) {
      const currentState = await loadState(cwd);
      const withEntries = applyPendingPublishEntries(currentState, [...valid, ...reconciledStateEntries]);
      const verifiedDeltas = await filterVerifiedStateDeltas(pending.stateDelta, options.manifest);
      const finalState = applyPendingStateDelta(withEntries, verifiedDeltas);
      await saveState(cwd, finalState);
      await clearPendingPublish(cwd);
    } else if (!reconciliationNeedsPublish && reconciled.length > 0) {
      if (reconciledStateEntries.length > 0) {
        const currentState = await loadState(cwd);
        await saveState(cwd, applyPendingPublishEntries(currentState, reconciledStateEntries));
      }
      await savePendingPublish(cwd, {
        message: pending.message,
        entries: valid,
        ...(pending.stateDelta && pending.stateDelta.length > 0 ? { stateDelta: pending.stateDelta } : {}),
      });
    }
  } else if (reconciled.length > 0) {
    const currentState = await loadState(cwd);
    const withReconciled = reconciledStateEntries.length > 0
      ? applyPendingPublishEntries(currentState, reconciledStateEntries)
      : currentState;
    const verifiedDeltas = await filterVerifiedStateDeltas(pending.stateDelta, options.manifest);
    const finalState = applyPendingStateDelta(withReconciled, verifiedDeltas);
    await saveState(cwd, finalState);
    await clearPendingPublish(cwd);
  }

  if (reconciled.length > 0 && (!reconciliationNeedsPublish || publishOk)) {
    reportReconciledPending(reconciled.map((entry) => entry.path), Boolean(options.leadingNewline), log);
  }
  if (publishOk && unresolvedDrifted.length === 0) {
    log(chalk.green(`  ✓ ${options.commandLabel} complete.`));
  } else {
    process.exitCode = 1;
    log(chalk.yellow(`  ⚠ ${options.commandLabel} finished with unpublished repo changes.`));
  }
  return true;
}

export interface PublishTransactionOptions {
  commandLabel: string;
  pendingPublish: PendingPublish | null;
  baseState: SyncState;
  newRepoPaths: string[];
  plannedEntries?: readonly PendingPublishEntry[];
  repoExists?: boolean;
  nextState: SyncState;
  manifest?: Manifest;
  buildCommitMessage: (totalPathCount: number) => string;
  failureMessage: string;
  leadingNewline?: boolean;
  log?: (line: string) => void;
}

/**
 * Shared publish + state persistence lifecycle for sync and push.
 * Writes pending-publish.json ahead of backend.publish for crash safety,
 * validates carried-over pending entries, reconciles manually published drift,
 * blocks publication while any unresolved drift exists so unpushed local
 * commits cannot ride along on push, and saves state.json only after verified
 * publish success.
 */
function carryApprovedHashes(
  freshEntry: PendingPublishEntry,
  priorEntry: PendingPublishEntry | undefined,
): PendingPublishEntry {
  if (!priorEntry) {
    return freshEntry;
  }
  const priorApproved = [priorEntry.expectedHash, ...(priorEntry.approvedHashes ?? [])];
  const merged: Array<string | null> = [];
  for (const hash of priorApproved) {
    if (hash !== freshEntry.expectedHash && !merged.includes(hash)) {
      merged.push(hash);
    }
  }
  return merged.length > 0 ? { ...freshEntry, approvedHashes: merged } : freshEntry;
}

export async function publishTransactionWithPending(
  backend: VcsBackend,
  cwd: string,
  options: PublishTransactionOptions,
): Promise<void> {
  const log = options.log ?? console.log;
  const rawFreshEntries = await buildPendingPublishEntries(cwd, options.newRepoPaths, options.nextState, options.plannedEntries);
  const freshKeys = new Set(rawFreshEntries.map((entry) => entry.stateKey));
  const allPrior = options.pendingPublish?.entries ?? [];
  const priorPending = allPrior.filter((entry) => !freshKeys.has(entry.stateKey));
  const supersededPrior = allPrior.filter((entry) => freshKeys.has(entry.stateKey));
  const supersededByKey = new Map(supersededPrior.map((entry) => [entry.stateKey, entry]));
  const freshEntries = rawFreshEntries.map((entry) =>
    carryApprovedHashes(entry, supersededByKey.get(entry.stateKey)),
  );

  const { valid: diskValidPrior, drifted: diskDrifted } = await validatePendingPublishEntries(cwd, priorPending);
  const { unapprovedPaths: unapprovedOutgoing, verifiedTarget, publishedPaths } = await checkOutgoingHistory(
    backend,
    cwd,
    [...diskValidPrior, ...supersededPrior],
    diskDrifted,
    freshEntries.length > 0,
  );
  const validPrior = diskValidPrior.filter((entry) => !unapprovedOutgoing.has(entry.path));
  const drifted = [
    ...diskDrifted,
    ...diskValidPrior.filter((entry) => unapprovedOutgoing.has(entry.path)),
    ...supersededPrior.filter((entry) => unapprovedOutgoing.has(entry.path)),
  ];
  const { reconciled, unresolvedDrifted, reconciledStateEntries } = await reconcileDriftedEntries(
    backend,
    cwd,
    drifted,
    options.manifest,
    publishedPaths,
  );
  if (unresolvedDrifted.length > 0) {
    reportDriftedPending(
      unresolvedDrifted.map((entry) => entry.path),
      Boolean(options.leadingNewline),
      log,
    );
  }

  const entriesToPublish = [...validPrior, ...freshEntries];
  const publishKeys = new Set(entriesToPublish.map((entry) => entry.stateKey));
  const canPublish = entriesToPublish.length > 0 && (options.repoExists ?? await isGitRepo(cwd));
  const reconciliationNeedsPublish = publishedPaths !== undefined && canPublish && unresolvedDrifted.length === 0;
  // Prefer freshly approved replacement entries in the journal so once the user
  // clears an unapproved outgoing commit, the next sync publishes the approved
  // working-tree replacement rather than remaining stuck on the stale prior hash.
  const pendingEntriesForJournal = [
    ...(reconciliationNeedsPublish ? reconciled : unresolvedDrifted).filter((entry) => !publishKeys.has(entry.stateKey)),
    ...entriesToPublish,
  ];
  const priorStateDeltas = options.pendingPublish?.stateDelta ?? [];
  const freshStateDelta = computePendingStateDelta(options.baseState, options.nextState, publishKeys);
  const freshDeltaKeys = new Set(freshStateDelta.map((delta) => delta.stateKey));
  const mergedStateDelta = mergePendingStateDeltas(priorStateDeltas, freshStateDelta, publishKeys);
  const priorOnlyDeltas = priorStateDeltas.filter(
    (delta) => !publishKeys.has(delta.stateKey) && !freshDeltaKeys.has(delta.stateKey),
  );
  let publishOk = true;

  if (canPublish) {
    const commitMsg = freshEntries.length > 0
      ? options.buildCommitMessage(entriesToPublish.length)
      : options.pendingPublish!.message;
    // Write-ahead before backend.publish so a crash or kill mid-commit/push
    // still leaves a verifiable recovery journal on disk.
    await savePendingPublish(cwd, {
      message: commitMsg,
      entries: pendingEntriesForJournal,
      ...(mergedStateDelta.length > 0 ? { stateDelta: mergedStateDelta } : {}),
    });

    if (unresolvedDrifted.length > 0) {
      // Do not publish entriesToPublish while unresolved drift exists; a push
      // would also publish any unpushed local commits of the drifted files.
      if (reconciledStateEntries.length > 0) {
        const currentState = await loadState(cwd);
        await saveState(cwd, applyPendingPublishEntries(currentState, reconciledStateEntries));
      }
      publishOk = false;
    } else {
      publishOk = await publishAndReport(
        backend,
        cwd,
        entriesToPublish.map((entry) => entry.path),
        commitMsg,
        {
          failureMessage: options.failureMessage,
          leadingNewline: options.leadingNewline,
          log,
          skipPendingDriftGuard: true,
          verifiedTarget,
          approvals: entriesToPublish,
        },
      );
      if (publishOk) {
        const stateEntriesToApply = [...validPrior, ...reconciledStateEntries];
        const withEntries = stateEntriesToApply.length > 0
          ? applyPendingPublishEntries(options.nextState, stateEntriesToApply)
          : options.nextState;
        const verifiedPriorDeltas = await filterVerifiedStateDeltas(priorOnlyDeltas, options.manifest);
        const finalState = applyPendingStateDelta(withEntries, verifiedPriorDeltas);
        await saveState(cwd, finalState);
        await clearPendingPublish(cwd);
      }
    }
  } else {
    const withReconciled = reconciledStateEntries.length > 0
      ? applyPendingPublishEntries(options.nextState, reconciledStateEntries)
      : options.nextState;
    const verifiedPriorDeltas = await filterVerifiedStateDeltas(priorOnlyDeltas, options.manifest);
    const finalState = applyPendingStateDelta(withReconciled, verifiedPriorDeltas);
    await saveState(cwd, finalState);
    if (unresolvedDrifted.length > 0) {
      await savePendingPublish(cwd, {
        message: options.pendingPublish?.message ?? options.buildCommitMessage(unresolvedDrifted.length),
        entries: unresolvedDrifted,
      });
    } else {
      // Clear any pre-apply or prior pending journal when nothing remains pending.
      await clearPendingPublish(cwd);
    }
  }

  if (reconciled.length > 0 && (!reconciliationNeedsPublish || publishOk)) {
    reportReconciledPending(reconciled.map((entry) => entry.path), Boolean(options.leadingNewline), log);
  }
  if (publishOk && unresolvedDrifted.length === 0) {
    log(chalk.green(`  ✓ ${options.commandLabel} complete.`));
  } else {
    process.exitCode = 1;
    log(chalk.yellow(`  ⚠ ${options.commandLabel} finished with unpublished repo changes.`));
  }
}

export interface ApplyAndPublishOptions {
  commandLabel: string;
  pendingPublish: PendingPublish | null;
  baseState: SyncState;
  plannedEntries: PendingPublishEntry[];
  plannedStateDelta?: PendingStateDelta[];
  manifest?: Manifest;
  buildCommitMessage: (totalPathCount: number) => string;
  apply: () => Promise<{ newRepoPaths: string[]; nextState: SyncState }>;
  failureMessage: string;
  leadingNewline?: boolean;
  log?: (line: string) => void;
}

/**
 * Record the approved repo-write intent in pending-publish.json BEFORE apply()
 * touches the repo working tree so an interruption mid-copy cannot leave
 * matching local and repo files with no recovery journal, then apply and publish.
 */
export async function applyAndPublishTransaction(
  backend: VcsBackend,
  cwd: string,
  options: ApplyAndPublishOptions,
): Promise<void> {
  const repoExists = options.plannedEntries.length > 0 ? await isGitRepo(cwd) : undefined;
  if (repoExists) {
    const plannedKeys = new Set(options.plannedEntries.map((entry) => entry.stateKey));
    const priorByKey = new Map((options.pendingPublish?.entries ?? []).map((entry) => [entry.stateKey, entry]));
    const priorEntries = (options.pendingPublish?.entries ?? []).filter(
      (entry) => !plannedKeys.has(entry.stateKey),
    );
    const plannedWithApproved = options.plannedEntries.map((entry) =>
      carryApprovedHashes(entry, priorByKey.get(entry.stateKey)),
    );
    const combinedEntries = [...priorEntries, ...plannedWithApproved];
    const combinedStateDelta = mergePendingStateDeltas(
      options.pendingPublish?.stateDelta ?? [],
      options.plannedStateDelta ?? [],
      new Set(combinedEntries.map((entry) => entry.stateKey)),
    );
    await savePendingPublish(cwd, {
      message: options.buildCommitMessage(combinedEntries.length),
      entries: combinedEntries,
      ...(combinedStateDelta.length > 0 ? { stateDelta: combinedStateDelta } : {}),
    });
  }

  const { newRepoPaths, nextState } = await options.apply();

  await publishTransactionWithPending(backend, cwd, {
    commandLabel: options.commandLabel,
    pendingPublish: options.pendingPublish,
    baseState: options.baseState,
    newRepoPaths,
    plannedEntries: options.plannedEntries,
    repoExists,
    nextState,
    manifest: options.manifest,
    buildCommitMessage: options.buildCommitMessage,
    failureMessage: options.failureMessage,
    leadingNewline: options.leadingNewline,
    log: options.log,
  });
}
