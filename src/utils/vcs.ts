import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import spawn from "cross-spawn";
import { loadManifestDocument } from "../core/manifest.js";
import {
  checkGitUnapprovedOutgoingPaths,
  gitCommitAndPush,
  gitPull,
  isGitRepo,
  getGitPublishedPaths,
  getGitUnapprovedOutgoingPaths,
  isDirectChildCommit,
  isPathIgnored,
  resolveGitPushTarget,
  type GitOutgoingCheckResult,
  type GitPushTargetOverride,
  type VerifiedPushTarget,
} from "./git.js";

export interface PublishResult {
  committedPaths: string[];
  pushed: boolean;
}

/**
 * Publish is one atomic verb (stage + commit + push), not separate git steps,
 * to prevent over-commit leakage in future backends.
 */
export interface VcsBackend {
  isRepo(cwd: string): Promise<boolean>;
  pull(cwd: string): Promise<boolean>;
  publish(
    cwd: string,
    paths: string[],
    message: string,
    verifiedTarget?: VerifiedPushTarget,
  ): Promise<PublishResult>;
  /** Return the subset of repo-relative paths verified clean in HEAD and pushed to upstream. */
  getPublishedPaths?(cwd: string, paths: string[]): Promise<Set<string>>;
  /** Return pending paths whose unpushed outgoing commits contain bytes other than expectedHash. */
  getUnapprovedOutgoingPaths?(
    cwd: string,
    entries: ReadonlyArray<{
      path: string;
      expectedHash: string | null;
      approvedHashes?: ReadonlyArray<string | null>;
    }>,
  ): Promise<Set<string>>;
  /** Check outgoing history and return both unapproved paths and the verified push destination snapshot. */
  checkUnapprovedOutgoingPaths?(
    cwd: string,
    entries: ReadonlyArray<{
      path: string;
      expectedHash: string | null;
      approvedHashes?: ReadonlyArray<string | null>;
    }>,
  ): Promise<GitOutgoingCheckResult>;
}

export interface SodaRunResult {
  stdout: string;
  stderr: string;
}

export type SodaRunner = (args: string[], cwd: string) => Promise<SodaRunResult>;

export interface SodaCapability {
  ok: boolean;
  reason?: string;
}

interface SodaEnvelope<TData> {
  ok: boolean;
  command: string;
  schemaVersion: number;
  timingMs: number;
  data?: TData;
  error?: string;
  hint?: string;
}

interface SodaStatusFile {
  cl: string;
  action: string;
  path: string;
  type: string;
  auto: boolean;
  oldPath?: string;
  from?: string;
}

interface SodaSchemaPushEnvelope {
  commands?: Array<{
    path?: string[];
    input?: {
      flags?: Array<{ name?: string }>;
    };
  }>;
}

interface SodaDiffEntry {
  kind?: string;
  action?: string;
  path?: string;
}

interface SodaStatusData {
  summary: {
    opened: number;
    ahead: number;
    head?: string | null;
    upstream?: string | null;
    remote?: string | null;
    remoteBranch?: string | null;
  };
  files: SodaStatusFile[];
}

/**
 * `sd pull` reports one reconcile outcome per branch. `worktreeUpdated` is true
 * only when remote commits were actually brought into the working tree, which
 * is the signal rotunda uses to decide whether the manifest and backend need
 * reloading. `up-to-date`, `ahead`, `published`, and `refuse` outcomes leave the
 * working tree untouched and report worktreeUpdated false.
 */
interface SodaPullOutcome {
  status: string;
  worktreeUpdated?: boolean;
  worktree?: boolean;
}

// `sd` is installed as an npm bin, so on Windows it resolves to a `sd.cmd`
// shim rather than a native executable. Node's execFile neither searches
// PATHEXT nor (since the CVE-2024-27980 fix) spawns `.cmd` files without a
// shell, so a bare execFile("sd") fails with ENOENT/EINVAL. cross-spawn does
// the PATHEXT resolution and Windows argument quoting correctly, so soda paths
// with spaces survive intact.
const defaultSodaRunner: SodaRunner = (args: string[], cwd: string): Promise<SodaRunResult> => {
  return new Promise((resolve, reject) => {
    const child = spawn("sd", args, { cwd });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr?.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) {
        resolve({ stdout, stderr });
        return;
      }
      const detail = stderr.trim() || stdout.trim() || `exit code ${code}`;
      reject(new Error(`sd ${args[0]} failed: ${detail}`));
    });
  });
};

/**
 * soda's git-interlock hooks block raw git writes in an sd-powered repo.
 * We detect that guard so we can tell the user to select the soda backend
 * instead of surfacing a cryptic git hook failure.
 */
export function isSodaHookBlock(message: string): boolean {
  return message.includes("sd-powered repo");
}

export async function sodaPreflight(cwd: string, run: SodaRunner = defaultSodaRunner): Promise<SodaCapability> {
  try {
    const result = await run(["status"], cwd);
    try {
      const envelope = JSON.parse(result.stdout) as { ok: boolean; error?: string; data?: { summary?: { repoRoot?: string } } };
      if (!envelope.ok) {
        return { ok: false, reason: envelope.error ?? "sd status failed" };
      }
      if (envelope.data?.summary?.repoRoot) {
        return { ok: true };
      }
      return { ok: false, reason: "sd status missing repoRoot" };
    } catch {
      return { ok: false, reason: "unparseable sd status output" };
    }
  } catch {
    return { ok: false, reason: "sd command not available" };
  }
}

export class GitBackend implements VcsBackend {
  async isRepo(cwd: string): Promise<boolean> {
    return isGitRepo(cwd);
  }

  async pull(cwd: string): Promise<boolean> {
    return gitPull(cwd);
  }

  async publish(
    cwd: string,
    paths: string[],
    message: string,
    verifiedTarget?: VerifiedPushTarget,
  ): Promise<PublishResult> {
    try {
      return await gitCommitAndPush(cwd, paths, message, true, verifiedTarget);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      if (isSodaHookBlock(detail)) {
        throw new Error(
          `This repository is soda-managed, so raw git writes are blocked. ` +
            `Set "vcs": "soda" in rotunda.json (or run \`rotunda bind\` to auto-detect) to publish through soda.`,
          { cause: err },
        );
      }
      throw err;
    }
  }

  async getPublishedPaths(cwd: string, paths: string[]): Promise<Set<string>> {
    return getGitPublishedPaths(cwd, paths);
  }

  async checkUnapprovedOutgoingPaths(
    cwd: string,
    entries: ReadonlyArray<{
      path: string;
      expectedHash: string | null;
      approvedHashes?: ReadonlyArray<string | null>;
    }>,
  ): Promise<GitOutgoingCheckResult> {
    return checkGitUnapprovedOutgoingPaths(cwd, entries);
  }

  async getUnapprovedOutgoingPaths(
    cwd: string,
    entries: ReadonlyArray<{
      path: string;
      expectedHash: string | null;
      approvedHashes?: ReadonlyArray<string | null>;
    }>,
  ): Promise<Set<string>> {
    return getGitUnapprovedOutgoingPaths(cwd, entries);
  }
}

// Measured 2026-08-07 on Windows with the same cross-spawn("sd", args) path
// SodaBackend uses: plain join of ["sd", ...args] first failed at joinedLen
// 7748 (~70-char paths x 112) and 7868 (~110-char paths x 72). CreateProcess
// ceiling is 8191; cmd quoting eats the rest. Budget sits under the observed
// floor with headroom for special-character quoting.
export const SODA_ASSIGN_ARGV_JOIN_BUDGET = 6000;

/**
 * Pack paths into greedy batches whose `sd ${args.join(" ")}` length stays at
 * or under the Windows cmdline budget. Prefix is the fixed head of the argv
 * (for example ["assign", "-c", "rotunda"]).
 */
export function batchPathsForArgvBudget(
  prefix: readonly string[],
  paths: readonly string[],
  budget: number = SODA_ASSIGN_ARGV_JOIN_BUDGET,
): string[][] {
  if (paths.length === 0) {
    return [];
  }

  const joinedLen = (batch: readonly string[]): number =>
    ["sd", ...prefix, ...batch].join(" ").length;

  const batches: string[][] = [];
  let current: string[] = [];

  for (const path of paths) {
    const candidate = [...current, path];
    if (current.length > 0 && joinedLen(candidate) > budget) {
      batches.push(current);
      current = [path];
      continue;
    }
    current = candidate;
  }
  if (current.length > 0) {
    batches.push(current);
  }
  return batches;
}

function normalizeRepoPath(path: string): string {
  return path.replace(/\\/g, "/");
}

function repoPathKey(path: string, platform: NodeJS.Platform): string {
  const normalized = normalizeRepoPath(path);
  return platform === "win32" ? normalized.toLowerCase() : normalized;
}

function collectOpenedKeys(
  files: readonly SodaStatusFile[],
  platform: NodeJS.Platform,
): Set<string> {
  const keys = new Set<string>();
  for (const file of files) {
    keys.add(repoPathKey(file.path, platform));
    if (file.oldPath) {
      keys.add(repoPathKey(file.oldPath, platform));
    }
    if (file.from) {
      keys.add(repoPathKey(file.from, platform));
    }
  }
  return keys;
}

function isSodaNoWorktreeChangesError(message: string): boolean {
  return /no worktree changes/i.test(message);
}

export class SodaBackend implements VcsBackend {
  private pushLeaseSupport: Promise<boolean> | null = null;

  constructor(
    private readonly run: SodaRunner = defaultSodaRunner,
    private readonly platform: NodeJS.Platform = process.platform,
  ) {}

  private async sd<T>(args: string[], cwd: string): Promise<T> {
    const { stdout } = await this.run(args, cwd);
    const envelope = JSON.parse(stdout) as SodaEnvelope<T>;
    if (!envelope.ok) {
      throw new Error(`sd ${args[0]} failed: ${envelope.error ?? "unknown error"}`);
    }
    return envelope.data as T;
  }

  private async hasHiddenWorktreeChange(cwd: string, relPath: string): Promise<boolean> {
    try {
      const { stdout } = await this.run(["diff", relPath], cwd);
      const envelope = JSON.parse(stdout) as SodaEnvelope<SodaDiffEntry[]>;
      if (!envelope.ok) {
        const message = envelope.error ?? "unknown error";
        if (isSodaNoWorktreeChangesError(message)) {
          return false;
        }
        throw new Error(`sd diff failed: ${message}`);
      }
      return Array.isArray(envelope.data) && envelope.data.some((entry) => entry.kind === "file");
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (isSodaNoWorktreeChangesError(message)) {
        return false;
      }
      throw err;
    }
  }

  async isRepo(cwd: string): Promise<boolean> {
    return (await sodaPreflight(cwd, this.run)).ok;
  }

  async pull(cwd: string): Promise<boolean> {
    const outcomes = await this.sd<SodaPullOutcome[]>(["pull"], cwd);
    return outcomes.some((outcome) => outcome.worktreeUpdated === true || outcome.worktree === true);
  }

  private supportsAtomicPushLease(cwd: string): Promise<boolean> {
    if (!this.pushLeaseSupport) {
      const probe = (async () => {
        let stdout: string;
        try {
          ({ stdout } = await this.run(["schema", "push"], cwd));
        } catch (err) {
          const detail = err instanceof Error ? err.message : String(err);
          throw new Error(`sd schema push failed while checking push lease support: ${detail}`, {
            cause: err,
          });
        }
        let parsed: SodaSchemaPushEnvelope;
        try {
          parsed = JSON.parse(stdout) as SodaSchemaPushEnvelope;
        } catch (err) {
          const detail = err instanceof Error ? err.message : String(err);
          throw new Error(`sd schema push returned invalid JSON: ${detail}`, { cause: err });
        }
        const pushCmd = parsed.commands?.find(
          (cmd) => Array.isArray(cmd.path) && cmd.path.length === 1 && cmd.path[0] === "push",
        );
        if (!pushCmd || !Array.isArray(pushCmd.input?.flags)) {
          throw new Error("sd schema push returned an unrecognized schema without push flags.");
        }
        const flagNames = new Set<string>();
        for (const flag of pushCmd.input.flags) {
          if (
            !flag ||
            typeof flag !== "object" ||
            typeof flag.name !== "string" ||
            flag.name.trim().length === 0
          ) {
            throw new Error(
              "sd schema push returned a malformed flag entry without a valid flag name.",
            );
          }
          flagNames.add(flag.name);
        }
        return flagNames.has("-e") && flagNames.has("-b");
      })();
      this.pushLeaseSupport = probe;
      void probe.catch(() => {
        if (this.pushLeaseSupport === probe) {
          this.pushLeaseSupport = null;
        }
      });
    }
    return this.pushLeaseSupport;
  }

  private async buildPushArgs(
    cwd: string,
    verifiedTarget?: VerifiedPushTarget,
  ): Promise<string[]> {
    if (!verifiedTarget) {
      return ["push"];
    }
    if (!(await this.supportsAtomicPushLease(cwd))) {
      return ["push"];
    }
    return [
      "push",
      "-e",
      verifiedTarget.destinationTipSha ?? "none",
      "-b",
      `${verifiedTarget.remote}/${verifiedTarget.branch}`,
    ];
  }

  private hasLegacyOpaqueMove(status: SodaStatusData): boolean {
    return status.files.some((file) => file.action === "move" && !file.oldPath && !file.from);
  }

  private async findOpenedIntendedPaths(
    cwd: string,
    uniquePaths: string[],
    status: SodaStatusData,
  ): Promise<string[]> {
    const opened = collectOpenedKeys(status.files, this.platform);
    const matched: string[] = [];
    const unmatched: string[] = [];
    for (const path of uniquePaths) {
      if (opened.has(repoPathKey(path, this.platform))) {
        matched.push(path);
      } else {
        unmatched.push(path);
      }
    }

    // Legacy sd (< 1.12.0) collapses delete+add renames into one action="move"
    // entry without oldPath/from; probe unmatched paths via sd diff in that case.
    if (unmatched.length > 0 && this.hasLegacyOpaqueMove(status)) {
      for (const candidate of unmatched) {
        if (await this.hasHiddenWorktreeChange(cwd, candidate)) {
          matched.push(candidate);
        }
      }
    }

    return matched;
  }

  private async findAssignableIntendedPaths(
    cwd: string,
    uniquePaths: string[],
    status: SodaStatusData,
  ): Promise<{ assignPaths: string[]; committedPaths: string[] }> {
    const directOpenedKeys = new Set(
      status.files.map((file) => repoPathKey(file.path, this.platform)),
    );
    const moveSourceToDest = new Map<string, string>();
    const moveDestToSource = new Map<string, string>();
    const moveDestSpelling = new Map<string, string>();
    const caseOnlyMoves = new Map<string, { source: string; dest: string }>();
    for (const file of status.files) {
      if (file.action !== "move") {
        continue;
      }
      const source = file.oldPath ?? file.from;
      if (source) {
        const normalizedDest = normalizeRepoPath(file.path);
        const normalizedSource = normalizeRepoPath(source);
        const destKey = repoPathKey(normalizedDest, this.platform);
        const sourceKey = repoPathKey(normalizedSource, this.platform);
        if (destKey === sourceKey && normalizedSource !== normalizedDest) {
          caseOnlyMoves.set(destKey, { source: normalizedSource, dest: normalizedDest });
        } else {
          moveSourceToDest.set(sourceKey, normalizedDest);
          moveDestToSource.set(destKey, normalizedSource);
          moveDestSpelling.set(destKey, normalizedDest);
        }
      }
    }
    const uniqueExact = new Set(uniquePaths);
    const uniqueKeys = new Set(uniquePaths.map((p) => repoPathKey(p, this.platform)));

    const assignPaths: string[] = [];
    const committedPaths: string[] = [];
    const unmatched: string[] = [];

    for (const path of uniquePaths) {
      const key = repoPathKey(path, this.platform);
      const caseOnlyMove = caseOnlyMoves.get(key);
      if (caseOnlyMove) {
        if (path === caseOnlyMove.source) {
          if (uniqueExact.has(caseOnlyMove.dest)) {
            committedPaths.push(path);
            continue;
          }
          throw new Error(
            `sd status paired deleted intended file ${path} with unrelated move destination ${caseOnlyMove.dest}; ` +
              `run \`sd status\` in ${cwd} to inspect and commit manually.`,
          );
        }
        if (path === caseOnlyMove.dest) {
          if (uniqueExact.has(caseOnlyMove.source)) {
            assignPaths.push(caseOnlyMove.dest);
            committedPaths.push(path);
            continue;
          }
          throw new Error(
            `sd status paired move destination ${path} with unrelated deleted source ${caseOnlyMove.source}; ` +
              `run \`sd status\` in ${cwd} to inspect and commit manually.`,
          );
        }
        throw new Error(
          `sd status reported case-only move ${caseOnlyMove.source} -> ${caseOnlyMove.dest} which does not match intended spelling ${path}; ` +
            `run \`sd status\` in ${cwd} to inspect and commit manually.`,
        );
      }
      if (directOpenedKeys.has(key)) {
        const pairedSource = moveDestToSource.get(key);
        if (pairedSource && !uniqueKeys.has(repoPathKey(pairedSource, this.platform))) {
          throw new Error(
            `sd status paired move destination ${path} with unrelated deleted source ${pairedSource}; ` +
              `run \`sd status\` in ${cwd} to inspect and commit manually.`,
          );
        }
        assignPaths.push(moveDestSpelling.get(key) ?? path);
        committedPaths.push(path);
        continue;
      }
      const pairedDest = moveSourceToDest.get(key);
      if (pairedDest) {
        if (uniqueKeys.has(repoPathKey(pairedDest, this.platform))) {
          // sd >= 1.12.0 co-assigns oldPath when the move destination is assigned;
          // passing oldPath directly to sd assign fails with "file is not opened".
          committedPaths.push(path);
          continue;
        }
        throw new Error(
          `sd status paired deleted intended file ${path} with unrelated move destination ${pairedDest}; ` +
            `run \`sd status\` in ${cwd} to inspect and commit manually.`,
        );
      }
      unmatched.push(path);
    }

    if (unmatched.length > 0 && this.hasLegacyOpaqueMove(status)) {
      for (const candidate of unmatched) {
        if (await this.hasHiddenWorktreeChange(cwd, candidate)) {
          assignPaths.push(candidate);
          committedPaths.push(candidate);
        }
      }
    }

    return { assignPaths, committedPaths };
  }

  async publish(
    cwd: string,
    paths: string[],
    message: string,
    verifiedTarget?: VerifiedPushTarget,
  ): Promise<PublishResult> {
    const changelist = "rotunda";
    const status = await this.sd<SodaStatusData>(["status"], cwd);

    // soda opens only files whose content actually changed, so rotunda's
    // intended-path list can name a file it rewrote to identical content.
    // Passing such a literal path to assign throws "not opened on this
    // client" and aborts the whole publish. Restrict the changelist to the
    // intersection of rotunda's paths and the files soda actually opened.
    // Scoping to rotunda's own paths instead of a blanket wildcard keeps any
    // unrelated user edits in the worktree out of rotunda's submit.
    // Match case-insensitively on win32 for compatibility with sd < 1.12.0.
    const uniquePaths = [...new Set(paths.map(normalizeRepoPath))];
    const { assignPaths, committedPaths } = await this.findAssignableIntendedPaths(
      cwd,
      uniquePaths,
      status,
    );

    if (assignPaths.length === 0) {
      // Nothing rotunda changed is open for edit. Push when HEAD differs from
      // the verified live remote tip (avoiding stale local ahead counts), or
      // fall back to sd status ahead when no verifiedTarget was supplied.
      const currentHead = status.summary.head ?? verifiedTarget?.verifiedHeadSha ?? null;
      const needsPush = verifiedTarget
        ? verifiedTarget.destinationTipSha === null ||
          (currentHead !== null && verifiedTarget.destinationTipSha !== currentHead)
        : status.summary.ahead > 0;
      const pushArgs = needsPush ? await this.buildPushArgs(cwd, verifiedTarget) : null;
      await this.assertVerifiedTargetUnchanged(cwd, verifiedTarget, {
        expectedHeadSha: verifiedTarget?.verifiedHeadSha ?? undefined,
      });
      if (pushArgs) {
        await this.sd(pushArgs, cwd);
        return { committedPaths: [], pushed: true };
      }
      return { committedPaths: [], pushed: false };
    }

    const pushArgs = await this.buildPushArgs(cwd, verifiedTarget);
    await this.assertVerifiedTargetUnchanged(cwd, verifiedTarget, {
      expectedHeadSha: verifiedTarget?.verifiedHeadSha ?? undefined,
    });
    await this.sd(["change", changelist], cwd);
    // Windows CreateProcess / cmd.exe kill a single oversized assign spawn
    // with "The command line is too long." Batch under the measured budget
    // so large skill-tree syncs still land in one changelist submit.
    const assignPrefix = ["assign", "-c", changelist] as const;
    for (const batch of batchPathsForArgvBudget(assignPrefix, assignPaths)) {
      await this.sd([...assignPrefix, ...batch], cwd);
    }
    await this.sd(["submit", "-c", changelist, "-d", message], cwd);

    // Verify no intended paths stayed opened in the worktree before pushing,
    // including any deleted source hidden behind an unrelated action="move".
    // Unrelated user edits stay untouched because only uniquePaths are checked.
    const afterSubmit = await this.sd<SodaStatusData>(["status"], cwd);
    const leftoverPaths = await this.findOpenedIntendedPaths(cwd, uniquePaths, afterSubmit);
    if (leftoverPaths.length > 0) {
      const preview = leftoverPaths.slice(0, 5).join(", ");
      const extra = leftoverPaths.length > 5 ? ` (+${leftoverPaths.length - 5} more)` : "";
      throw new Error(
        `sd submit left ${leftoverPaths.length} intended file(s) uncommitted: ${preview}${extra}. ` +
          `Run \`sd status\` in ${cwd} to inspect and finish committing before pushing.`,
      );
    }

    // Verify that sd submit landed directly on the verified HEAD (no concurrent
    // commit snuck in during change/assign) and pin that submitted commit as the
    // expected stream tip for the final pre-push check.
    let expectedPostSubmitHead: string | undefined;
    if (verifiedTarget?.verifiedHeadSha) {
      const submittedHead = afterSubmit.summary.head?.trim() ?? "";
      if (!submittedHead || !(await isDirectChildCommit(cwd, submittedHead, verifiedTarget.verifiedHeadSha))) {
        throw new Error(
          "Local HEAD changed since history verification; retry to recheck outgoing commits.",
        );
      }
      expectedPostSubmitHead = submittedHead;
    }

    // Re-verify Soda's stream binding, stream tip, and live remote tip, then
    // enforce the caller-verified tip lease (-e) and binding (-b) atomically in sd push.
    await this.assertVerifiedTargetUnchanged(cwd, verifiedTarget, {
      expectedHeadSha: expectedPostSubmitHead,
    });
    await this.sd(pushArgs, cwd);
    return { committedPaths, pushed: true };
  }

  private extractPushBinding(summary: SodaStatusData["summary"]): GitPushTargetOverride | null {
    const remote = summary.remote?.trim();
    const branch = summary.remoteBranch?.trim();
    if (!remote || !branch) {
      return null;
    }
    return { remote, branch };
  }

  async getPublishedPaths(cwd: string, paths: string[]): Promise<Set<string>> {
    const published = new Set<string>();
    if (paths.length === 0) {
      return published;
    }
    const status = await this.sd<SodaStatusData>(["status"], cwd);
    const binding = this.extractPushBinding(status.summary);
    if (!binding) {
      return published;
    }
    const normalizedPaths = paths.map((p) => p.replace(/\\/g, "/"));
    const opened = await this.findOpenedIntendedPaths(cwd, normalizedPaths, status);
    const openedKeys = new Set(opened.map((p) => repoPathKey(p, this.platform)));
    const cleanCandidates: string[] = [];
    for (const p of paths) {
      const norm = normalizeRepoPath(p);
      if (!openedKeys.has(repoPathKey(norm, this.platform)) && !(await isPathIgnored(norm, cwd))) {
        cleanCandidates.push(p);
      }
    }
    if (cleanCandidates.length === 0) {
      return published;
    }
    // Verify against the live tip of Soda's bound remote/branch so stale local
    // ahead counts or divergent Git upstreams cannot falsely confirm publication.
    return getGitPublishedPaths(cwd, cleanCandidates, binding);
  }

  private async assertVerifiedTargetUnchanged(
    cwd: string,
    verifiedTarget?: VerifiedPushTarget,
    options?: { expectedHeadSha?: string },
  ): Promise<void> {
    if (!verifiedTarget) {
      return;
    }
    const freshStatus = await this.sd<SodaStatusData>(["status", "-s"], cwd);
    const binding = this.extractPushBinding(freshStatus.summary);
    if (
      !binding ||
      binding.remote !== verifiedTarget.remote ||
      binding.branch !== verifiedTarget.branch
    ) {
      throw new Error(
        `Soda stream binding changed since history verification (expected ${verifiedTarget.remote}/${verifiedTarget.branch}); retry to recheck outgoing commits.`,
      );
    }
    if (options?.expectedHeadSha) {
      const freshHead = freshStatus.summary.head?.trim();
      if (!freshHead || freshHead !== options.expectedHeadSha) {
        throw new Error(
          "Local HEAD changed since history verification; retry to recheck outgoing commits.",
        );
      }
    }
    const current = await resolveGitPushTarget(cwd, binding);
    if (!current || current.destinationTipSha !== verifiedTarget.destinationTipSha) {
      throw new Error(
        `Push destination ${verifiedTarget.remote}/${verifiedTarget.branch} changed since history verification; retry to recheck outgoing commits.`,
      );
    }
    if (options?.expectedHeadSha && current.verifiedHeadSha !== options.expectedHeadSha) {
      throw new Error(
        "Local HEAD changed since history verification; retry to recheck outgoing commits.",
      );
    }
  }

  async checkUnapprovedOutgoingPaths(
    cwd: string,
    entries: ReadonlyArray<{
      path: string;
      expectedHash: string | null;
      approvedHashes?: ReadonlyArray<string | null>;
    }>,
  ): Promise<GitOutgoingCheckResult> {
    if (entries.length === 0) {
      return { unapprovedPaths: new Set<string>(), verifiedTarget: null };
    }
    let binding: GitPushTargetOverride | null;
    try {
      const status = await this.sd<SodaStatusData>(["status", "-s"], cwd);
      binding = this.extractPushBinding(status.summary);
    } catch {
      binding = null;
    }
    if (!binding) {
      return {
        unapprovedPaths: new Set(entries.map((entry) => entry.path)),
        verifiedTarget: null,
      };
    }
    return checkGitUnapprovedOutgoingPaths(cwd, entries, binding);
  }

  async getUnapprovedOutgoingPaths(
    cwd: string,
    entries: ReadonlyArray<{
      path: string;
      expectedHash: string | null;
      approvedHashes?: ReadonlyArray<string | null>;
    }>,
  ): Promise<Set<string>> {
    const { unapprovedPaths } = await this.checkUnapprovedOutgoingPaths(cwd, entries);
    return unapprovedPaths;
  }
}

/**
 * Backend selection for dotfiles repos is driven by the committed manifest
 * `vcs` field. A repo with no rotunda.json defaults to git.
 */
export function resolveBackend(cwd: string): VcsBackend {
  if (!existsSync(join(cwd, "rotunda.json"))) {
    return new GitBackend();
  }
  const doc = loadManifestDocument(cwd);
  return doc.vcs === "soda" ? new SodaBackend() : new GitBackend();
}

/**
 * Backend selection for rotunda's own self-update (`rotunda update`).
 *
 * The rotunda install repo has no rotunda.json, so manifest-driven selection
 * does not apply. Detect soda via sd status OR local .sd workspace markers so a
 * missing sd binary cannot be mistaken for a plain checkout. Callers that still
 * land on git and hit soda interlock hooks should retry once with SodaBackend.
 */
export async function resolveSelfUpdateBackend(
  cwd: string,
  run: SodaRunner = defaultSodaRunner,
  hasMarkers: (dir: string) => boolean = hasSodaWorkspaceMarkers,
): Promise<VcsBackend> {
  return (await isSodaManagedRepo(cwd, run, hasMarkers)) ? new SodaBackend(run) : new GitBackend();
}

export function hasSodaWorkspaceMarkers(dir: string): boolean {
  const workspaceDir = join(dir, ".sd");
  const metaPath = join(workspaceDir, "meta.json");
  const repoIdPath = join(workspaceDir, "repo-id");
  if (!existsSync(metaPath) || !existsSync(repoIdPath)) {
    return false;
  }
  try {
    return readFileSync(repoIdPath, "utf8").trim().length > 0;
  } catch {
    return false;
  }
}

export function isSodaGitInterlockError(message: string): boolean {
  return /sd-powered repo/i.test(message) || /raw git .* blocked/i.test(message);
}

async function probeSodaStatus(cwd: string, run: SodaRunner): Promise<boolean> {
  try {
    const result = await run(["status"], cwd);
    const envelope = JSON.parse(result.stdout) as SodaEnvelope<{
      summary?: { initialized?: boolean };
    }>;
    return envelope.ok === true && envelope.data?.summary?.initialized === true;
  } catch {
    return false;
  }
}

export async function isSodaManagedRepo(
  cwd: string,
  run: SodaRunner = defaultSodaRunner,
  hasMarkers: (dir: string) => boolean = hasSodaWorkspaceMarkers,
): Promise<boolean> {
  return (await probeSodaStatus(cwd, run)) || hasMarkers(cwd);
}
