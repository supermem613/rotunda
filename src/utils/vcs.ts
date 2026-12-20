import { existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import spawn from "cross-spawn";
import { loadManifestDocument } from "../core/manifest.js";
import { hashContent } from "./hash.js";
import {
  checkGitUnapprovedOutgoingPaths,
  gitCommitAndPush,
  gitPull,
  isGitRepo,
  getGitPublishedPaths,
  getGitUnapprovedOutgoingPaths,
  hasSharedGitRemoteUrl,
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

export interface PublishApproval {
  path: string;
  expectedHash: string | null;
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
  publishApproved?(
    cwd: string,
    approvals: readonly PublishApproval[],
    message: string,
    verifiedTarget?: VerifiedPushTarget,
  ): Promise<PublishResult>;
  /** Return the subset of repo-relative paths verified clean in HEAD and pushed to upstream. */
  getPublishedPaths?(cwd: string, paths: string[]): Promise<Set<string>>;
  inspectPending?(cwd: string, entries: readonly OutgoingPath[], driftedPaths: readonly string[]):
    Promise<(GitOutgoingCheckResult & { publishedPaths: Set<string> }) | null>;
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

export type SodaRunner = (args: string[], cwd: string, input?: string) => Promise<SodaRunResult>;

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
  detail?: { code?: string; submit?: { commit?: string } };
}

class SodaCommandError extends Error {
  constructor(message: string, readonly code?: string) {
    super(message);
  }
}

function sodaCommandError(command: string, envelope: SodaEnvelope<unknown>): SodaCommandError {
  return new SodaCommandError(
    partialSubmitFailure(envelope) ?? `sd ${command} failed: ${envelope.error ?? "unknown error"}`,
    envelope.detail?.code,
  );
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

interface SodaSchemaEnvelope {
  cliVersion?: string;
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
    initialized?: boolean;
    opened: number;
    ahead: number;
    head?: string | null;
    upstream?: string | null;
    remote?: string | null;
    remoteBranch?: string | null;
  };
  files: SodaStatusFile[];
}

interface SodaSubmitResult {
  commit: string;
  parents: string[];
  committedPaths: string[];
  remainingOpened: string[];
  caseOnlyMoves?: Array<{ before: string; after: string }>;
  push?: { status: string; commit: string; pushEndpointId?: string };
}

interface SodaSubmitPreview {
  head: string | null;
  headState?: string;
  tree: string | null;
  remote: string;
  remoteBranch: string;
  remoteTip: string | null;
  destinationExists: boolean;
  pushEndpointId: string;
  ahead: number;
  approvalToken: string | null;
  files: Array<{
    path: string;
    status: string;
    action?: string;
    source?: string | null;
    destination?: string | null;
    reason?: string;
    code?: string;
    owners: string[];
    worktreeExists?: boolean;
    worktreeSha256?: string;
    sha256?: string;
  }>;
}

interface SodaPushPreview {
  status: string;
  upstream: string;
  ahead: number;
  commit: string;
  remoteTip?: string;
  pushEndpointId?: string;
}

interface SodaFileStatus {
  path: string;
  tracked: boolean;
  ignored: boolean;
  opened: boolean;
  matchesRemoteTip: boolean | null;
  remoteExists?: boolean | null;
  owners?: string[];
}

interface SodaLiveFileStatus {
  files: SodaFileStatus[];
  ahead: number;
  remoteTip?: string | null;
  pushEndpointId: string;
  head?: string | null;
  headState?: string;
  destinationExists?: boolean;
  remote?: string;
  remoteBranch?: string;
}

interface SodaHistoryFile {
  path: string;
  oldPath?: string;
  status: string;
  sha256: string | null;
  crlfSha256?: string;
}

interface SodaOutgoingHistory {
  head: string | null;
  headState?: string;
  base: string | null;
  destinationExists?: boolean;
  fullHistory: boolean;
  remote: string;
  remoteBranch: string;
  pushEndpoint?: string | null;
  pushEndpointId?: string;
  commits: Array<{ files: SodaHistoryFile[] }>;
}

interface OutgoingPath {
  path: string;
  expectedHash: string | null;
  approvedHashes?: ReadonlyArray<string | null>;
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

function partialSubmitFailure(envelope: SodaEnvelope<unknown>): string | undefined {
  const commit = envelope.detail?.submit?.commit;
  if (typeof commit === "string" && /^[0-9a-f]{40}$/i.test(commit)) {
    return `sd submit created local commit ${commit} but did not confirm publication. ${envelope.error ?? ""}`.trim();
  }
}

// `sd` is installed as an npm bin, so on Windows it resolves to a `sd.cmd`
// shim rather than a native executable. Node's execFile neither searches
// PATHEXT nor (since the CVE-2024-27980 fix) spawns `.cmd` files without a
// shell, so a bare execFile("sd") fails with ENOENT/EINVAL. cross-spawn does
// the PATHEXT resolution and Windows argument quoting correctly, so soda paths
// with spaces survive intact.
const defaultSodaRunner: SodaRunner = (args, cwd, input) => {
  return new Promise((resolve, reject) => {
    const child = spawn("sd", args, { cwd });
    let stdout = "";
    let stderr = "";
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr?.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    child.on("error", reject);
    child.stdin?.on("error", (err: NodeJS.ErrnoException) => {
      // When sd rejects a command before reading stdin, its own error is clearer.
      if (err.code !== "EPIPE") {
        reject(err);
      }
    });
    child.stdin?.end(input);
    child.on("close", (code) => {
      if (code === 0) {
        resolve({ stdout, stderr });
        return;
      }
      try {
        const envelope = JSON.parse(stdout) as SodaEnvelope<unknown>;
        if (envelope.ok === false && (envelope.detail?.code || partialSubmitFailure(envelope))) {
          reject(sodaCommandError(args[0], envelope));
          return;
        }
      } catch {
        // Use process diagnostics when stdout does not report a Soda error.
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

type SodaPublishMode = "legacy" | "scoped" | "guarded" | "endpoint" | "snapshot" | "approval" | "recovery";
const nativeSodaSupport = new WeakMap<SodaRunner, Promise<SodaPublishMode>>();

function supportsApproval(mode: SodaPublishMode): boolean {
  return mode === "approval" || mode === "recovery";
}

function isSodaEndpointId(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/i.test(value);
}

function isSodaOid(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{40}$/i.test(value);
}

export class SodaBackend implements VcsBackend {
  private pushLeaseSupport: Promise<boolean> | null = null;

  constructor(
    private readonly run: SodaRunner = defaultSodaRunner,
    private readonly platform: NodeJS.Platform = process.platform,
  ) {}

  private async sd<T>(args: string[], cwd: string, paths?: readonly string[]): Promise<T> {
    const { stdout } = await this.run(args, cwd, paths?.join("\0"));
    const envelope = JSON.parse(stdout) as SodaEnvelope<T>;
    if (!envelope.ok) {
      throw sodaCommandError(args[0], envelope);
    }
    return envelope.data as T;
  }

  private publishMode(cwd: string): Promise<SodaPublishMode> {
    const cached = nativeSodaSupport.get(this.run);
    if (cached) {
      return cached;
    }
    const probe = (async (): Promise<SodaPublishMode> => {
      const { stdout } = await this.run(["schema", "submit"], cwd);
      const schema = JSON.parse(stdout) as SodaSchemaEnvelope;
      const flags = schema.commands?.find((command) => command.path?.join(" ") === "submit")?.input?.flags;
      if (!Array.isArray(flags)) {
        throw new Error("sd schema submit did not report submit flags.");
      }
      const names = new Set(flags.map((flag) => flag.name));
      if (!["-f", "-0", "-o"].every((name) => names.has(name))) {
        return "legacy";
      }
      if (!["-p", "-s", "-e", "-b"].every((name) => names.has(name))) {
        return "scoped";
      }
      if (!names.has("-E")) {
        return "guarded";
      }
      const version = schema.cliVersion?.match(/^(\d+)\.(\d+)\.\d+(?:\+[0-9a-z.-]+)?$/i);
      const atLeast = (minor: number) =>
        version !== undefined && version !== null &&
        (Number(version[1]) > 1 || (Number(version[1]) === 1 && Number(version[2]) >= minor));
      if (names.has("-n") && names.has("-A")) {
        return atLeast(25) ? "recovery" : "approval";
      }
      return atLeast(23) ? "snapshot" : "endpoint";
    })();
    nativeSodaSupport.set(this.run, probe);
    void probe.catch(() => nativeSodaSupport.delete(this.run));
    return probe;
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
        let parsed: SodaSchemaEnvelope;
        try {
          parsed = JSON.parse(stdout) as SodaSchemaEnvelope;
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

  private async publishScoped(
    cwd: string,
    status: SodaStatusData,
    intended: string[],
    selection: { assignPaths: string[]; committedPaths: string[] },
    message: string,
    mode: Exclude<SodaPublishMode, "legacy">,
    verifiedTarget?: VerifiedPushTarget,
  ): Promise<PublishResult> {
    const key = (path: string) => repoPathKey(path, this.platform);
    const binding = this.extractPushBinding(status.summary);
    if (verifiedTarget && (binding?.remote !== verifiedTarget.remote || binding.branch !== verifiedTarget.branch)) {
      throw new Error("Soda stream binding changed since history verification; retry to recheck outgoing commits.");
    }
    const head = status.summary.head;
    const guarded = mode !== "scoped";
    const endpointLease = mode === "endpoint" || mode === "snapshot" || supportsApproval(mode);
    if (verifiedTarget?.pushEndpointId && !endpointLease) {
      throw new Error("The installed Soda does not support the verified push endpoint lease.");
    }
    const headChanged = "Local HEAD changed since history verification; retry to recheck outgoing commits.";
    if (verifiedTarget?.verifiedHeadSha && head !== verifiedTarget.verifiedHeadSha) {
      throw new Error(headChanged);
    }
    const bindingArgs = binding && (guarded || verifiedTarget) ? ["-b", `${binding.remote}/${binding.branch}`] : [];
    let endpointId = verifiedTarget?.pushEndpointId;
    const leaseArgs = verifiedTarget ? ["-e", verifiedTarget.destinationTipSha ?? "none"] : [];
    if (endpointLease) {
      if (verifiedTarget && !isSodaEndpointId(endpointId)) {
        throw new Error("Soda history did not confirm the push endpoint; retry to recheck outgoing commits.");
      }
      if (!verifiedTarget && binding && head && (selection.assignPaths.length > 0 || status.summary.ahead > 0)) {
        const preview = await this.previewPush(cwd, binding);
        if (preview.commit !== head) {
          throw new Error(headChanged);
        }
        endpointId = preview.pushEndpointId;
        if (!isSodaEndpointId(endpointId)) {
          throw new Error("Soda preview did not confirm the push endpoint.");
        }
        leaseArgs.push("-e", preview.remoteTip ?? "none");
      }
      if (endpointId) {
        leaseArgs.push("-E", endpointId);
      }
    }
    const pushArgs = ["push", ...bindingArgs, ...leaseArgs];
    if (selection.assignPaths.length === 0) {
      const pushed = verifiedTarget
        ? verifiedTarget.destinationTipSha === null || verifiedTarget.destinationTipSha !== head
        : status.summary.ahead > 0;
      if (!pushed && verifiedTarget) {
        if (guarded && binding) {
          const preview = await this.previewPush(cwd, binding);
          if (preview.commit !== head || (preview.remoteTip ?? null) !== verifiedTarget.destinationTipSha ||
              (endpointLease && preview.pushEndpointId !== endpointId)) {
            throw new Error("Soda HEAD or push destination changed since history verification; retry.");
          }
        } else {
          await this.assertVerifiedTargetUnchanged(cwd, verifiedTarget, {
            expectedHeadSha: verifiedTarget.verifiedHeadSha ?? undefined,
          });
        }
      }
      if (pushed && !guarded && verifiedTarget?.verifiedHeadSha) {
        const fresh = await this.sd<SodaStatusData>(["status", "-s"], cwd);
        if (fresh.summary.head !== head) {
          throw new Error(headChanged);
        }
      }
      if (pushed) {
        await this.sd(guarded && head ? [...pushArgs, "-s", head] : pushArgs, cwd);
      }
      return { committedPaths: [], pushed };
    }

    const selected = new Set(selection.assignPaths.map(key));
    const scope = new Set<string>();
    const caseOnlyMoves = new Map<string, string>();
    for (const file of status.files) {
      if (!selected.has(key(file.path))) {
        continue;
      }
      if (file.cl !== "default") {
        throw new Error(`Cannot publish ${file.path}: it belongs to Soda changelist ${file.cl}.`);
      }
      scope.add(normalizeRepoPath(file.path));
      const source = file.oldPath ?? file.from;
      if (file.action === "move" && source) {
        scope.add(normalizeRepoPath(source));
        if (key(source) === key(file.path)) {
          caseOnlyMoves.set(normalizeRepoPath(source), normalizeRepoPath(file.path));
        }
      }
    }
    if (scope.size === 0) {
      throw new Error("Cannot determine the literal Soda submit scope.");
    }
    const combine = guarded && Boolean(head && binding) && (endpointLease || caseOnlyMoves.size === 0);
    const submitArgs = ["submit", "-d", message, "-f", "-", "-0", "-o"];
    if (combine && head) {
      submitArgs.push("-p", "-s", head, ...bindingArgs, ...leaseArgs);
    }
    const [submitted] = await this.sd<SodaSubmitResult[]>(submitArgs, cwd, [...scope]);
    if (!submitted?.commit || !Array.isArray(submitted.parents) ||
        !Array.isArray(submitted.committedPaths) || !Array.isArray(submitted.remainingOpened)) {
      throw new Error("sd submit did not confirm the commit scope and ancestry.");
    }
    if (head && (submitted.parents.length !== 1 || submitted.parents[0] !== head)) {
      throw new Error(headChanged);
    }
    const expected = new Set([...scope].map(key));
    const committed = new Set(submitted.committedPaths.map(key));
    const intendedKeys = new Set(intended.map(key));
    if (committed.size !== expected.size || [...committed].some((path) => !expected.has(path)) ||
        submitted.remainingOpened.some((path) => intendedKeys.has(key(path)))) {
      throw new Error("sd submit did not commit exactly the intended paths; run `sd status` before pushing.");
    }
    if (combine) {
      if (caseOnlyMoves.size > 0 &&
          (!Array.isArray(submitted.caseOnlyMoves) || submitted.caseOnlyMoves.length !== caseOnlyMoves.size ||
            new Map(submitted.caseOnlyMoves.map(({ before, after }) => [before, after])).size !== caseOnlyMoves.size ||
            submitted.caseOnlyMoves.some(({ before, after }) => caseOnlyMoves.get(before) !== after))) {
        throw new Error(`sd submit did not confirm the exact case-only moves in commit ${submitted.commit}.`);
      }
      if (submitted.push?.status !== "published" || submitted.push.commit !== submitted.commit ||
          (endpointLease && submitted.push.pushEndpointId !== endpointId)) {
        throw new Error(`sd submit did not confirm publication of local commit ${submitted.commit}.`);
      }
      return { committedPaths: selection.committedPaths, pushed: true };
    }
    const caseOnlyMove = caseOnlyMoves.size > 0;
    if (verifiedTarget || caseOnlyMove) {
      // Soda's result can fold case-only paths. Check the workspace as well in that case.
      const after = await this.sd<SodaStatusData>(caseOnlyMove ? ["status"] : ["status", "-s"], cwd);
      if (after.summary.head !== submitted.commit) {
        throw new Error(headChanged);
      }
      if (caseOnlyMove && (await this.findOpenedIntendedPaths(cwd, intended, after)).length > 0) {
        throw new Error("sd submit left intended files uncommitted; run `sd status` before pushing.");
      }
    }
    await this.sd(guarded ? [...pushArgs, "-s", submitted.commit] : pushArgs, cwd);
    return { committedPaths: selection.committedPaths, pushed: true };
  }

  async publishApproved(
    cwd: string,
    approvals: readonly PublishApproval[],
    message: string,
    verifiedTarget?: VerifiedPushTarget,
  ): Promise<PublishResult> {
    const hashes = new Map(approvals.map(({ path, expectedHash }) => [normalizeRepoPath(path), expectedHash]));
    const paths = [...hashes.keys()];
    if (paths.length === 0) {
      return this.publish(cwd, paths, message, verifiedTarget);
    }
    const mode = await this.publishMode(cwd);
    if (!supportsApproval(mode)) {
      return this.publish(cwd, paths, message, verifiedTarget);
    }

    const recovery = mode === "recovery";
    const scopeArgs = ["-p", "-o", "-f", "-", "-0"];
    let expectUnborn = recovery && verifiedTarget?.verifiedHeadSha === null && verifiedTarget.destinationTipSha === null;
    const firstLease: string[] = [];
    if (expectUnborn && verifiedTarget) {
      if (!isSodaEndpointId(verifiedTarget.pushEndpointId)) {
        throw new Error("Soda history did not confirm the push endpoint; retry to recheck outgoing commits.");
      }
      firstLease.push("-b", `${verifiedTarget.remote}/${verifiedTarget.branch}`, "-E", verifiedTarget.pushEndpointId);
    }
    const readPreview = async (scope: string[]) => {
      const inspect = () => this.sd<SodaSubmitPreview>(["submit", "-n", ...scopeArgs,
        ...(expectUnborn ? ["-s", "none", "-e", "none", ...firstLease] : []),
      ], cwd, scope);
      let result: SodaSubmitPreview;
      try {
        result = await inspect();
      } catch (error) {
        if (!recovery || verifiedTarget || expectUnborn || !(error instanceof SodaCommandError) || error.code !== "unborn") {
          throw error;
        }
        expectUnborn = true;
        result = await inspect();
      }
      const validHead = expectUnborn
        ? result?.headState === "unborn" && result.head === null && result.remoteTip === null
        : isSodaOid(result?.head) && (!recovery || result.headState === "present");
      if (!validHead || !this.extractPushBinding(result) ||
          (result.remoteTip !== null && !isSodaOid(result.remoteTip)) ||
          result.destinationExists !== (result.remoteTip !== null) ||
          !isSodaEndpointId(result.pushEndpointId) || !Number.isInteger(result.ahead) || result.ahead < 0 ||
          !Array.isArray(result.files) || result.files.length !== scope.length) {
        throw new Error("Soda did not confirm the scope and bound publish destination.");
      }
      const byPath = new Map(result.files.map(row => [row.path, row]));
      if (!scope.every(path => byPath.has(path))) {
        throw new Error("Soda did not confirm the exact requested paths.");
      }
      return { result, byPath };
    };
    let scope = paths;
    let { result: preview, byPath } = await readPreview(scope);
    const matchesTarget = (target: VerifiedPushTarget) =>
      preview.remote === target.remote && preview.remoteBranch === target.branch &&
      preview.remoteTip === target.destinationTipSha && preview.head === target.verifiedHeadSha &&
      preview.pushEndpointId === target.pushEndpointId;
    if (verifiedTarget && !matchesTarget(verifiedTarget)) {
      throw new Error("Soda HEAD or push destination changed since history verification; retry.");
    }

    // Soda 1.24 refuses paths already deleted in HEAD. Skip only an approved
    // absence with no owner, and pin any second preview to the first snapshot.
    const alreadyAbsent = recovery ? [] : paths.filter(path => {
      const row = byPath.get(path)!;
      return row.status === "refused" && row.reason === "not a submit file" &&
        Array.isArray(row.owners) && row.owners.length === 0 &&
        hashes.get(path) === null && !existsSync(join(cwd, path));
    });
    const omitted = new Set(alreadyAbsent);
    scope = paths.filter(path => !omitted.has(path));
    if (scope.length > 0 && omitted.size > 0 && preview.files.some(row => row.status === "included")) {
      const target = {
        remote: preview.remote, branch: preview.remoteBranch,
        destinationTipSha: preview.remoteTip, verifiedHeadSha: preview.head,
        pushEndpointId: preview.pushEndpointId, outgoingRangeArgs: [],
      };
      ({ result: preview, byPath } = await readPreview(scope));
      if (!matchesTarget(target)) {
        throw new Error("Soda HEAD or push destination changed during publish preview; retry.");
      }
    }

    const committedPaths: string[] = [];
    const caseMoves = new Map<string, string>();
    for (const path of scope) {
      const row = byPath.get(path)!;
      if (row.status === "ignored") {
        throw new Error(`Soda cannot publish ignored path ${path}.`);
      }
      if (recovery && (row.status === "alreadyAbsent" || row.status === "unchanged")) {
        const absent = row.worktreeExists === false && row.worktreeSha256 == null && hashes.get(path) === null;
        const matches = row.status !== "alreadyAbsent" && row.worktreeExists === true &&
          isSodaEndpointId(row.worktreeSha256) && row.worktreeSha256 === hashes.get(path);
        if (!Array.isArray(row.owners) || row.owners.length > 0 || (!absent && !matches)) {
          throw new Error(`Soda preview for ${path} no longer matches approved content.`);
        }
        continue;
      }
      if (row.status === "unchanged") {
        const bytes = await readFile(join(cwd, path)).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") {
            throw error;
          }
          return null;
        });
        if ((bytes === null ? null : hashContent(bytes)) !== hashes.get(path)) {
          throw new Error(`Soda preview for ${path} no longer matches approved content.`);
        }
        continue;
      }
      if (row.status !== "included" || !Array.isArray(row.owners) || row.owners.length !== 1 || row.owners[0] !== "default") {
        throw new Error(`Soda refused approved path ${path}: ${row.reason ?? row.code ?? "not exclusively owned by the default changelist"}.`);
      }
      let deleted = row.action === "delete";
      if (row.action === "move") {
        const { source, destination } = row;
        if (!source || !destination || source === destination || (path !== source && path !== destination) ||
            byPath.get(source)?.status !== "included" || byPath.get(destination)?.status !== "included" ||
            byPath.get(source)?.source !== source || byPath.get(destination)?.source !== source ||
            byPath.get(source)?.destination !== destination || byPath.get(destination)?.destination !== destination) {
          throw new Error(`Soda did not confirm both exact paths of move ${path}.`);
        }
        deleted = path === source;
        if (repoPathKey(source, this.platform) === repoPathKey(destination, this.platform)) {
          caseMoves.set(source, destination);
        }
      } else if (row.action !== "edit" && row.action !== "add" && !deleted) {
        throw new Error(`Soda did not confirm the intended change for ${path}.`);
      }
      if (deleted ? hashes.get(path) !== null || row.worktreeSha256 !== undefined || row.sha256 !== undefined
        : !isSodaEndpointId(row.worktreeSha256) || row.worktreeSha256 !== hashes.get(path) ||
          !isSodaEndpointId(row.sha256)) {
        throw new Error(`Soda preview for ${path} no longer matches approved content.`);
      }
      if (!deleted && row.sha256 !== row.worktreeSha256) {
        const bytes = await readFile(join(cwd, path));
        const text = bytes.toString("utf8");
        // Allow Git's CRLF cleanup, not arbitrary clean-filter transformations.
        if (hashContent(bytes) !== row.worktreeSha256 || !Buffer.from(text).equals(bytes) ||
            hashContent(text.replace(/\r\n/g, "\n")) !== row.sha256) {
          throw new Error(`Soda would change approved content for ${path} with a Git filter.`);
        }
      }
      committedPaths.push(path);
    }

    const lease = ["-b", `${preview.remote}/${preview.remoteBranch}`,
      "-e", preview.remoteTip ?? "none", "-E", preview.pushEndpointId, "-s", preview.head ?? "none"];
    if (alreadyAbsent.some(path => existsSync(join(cwd, path)))) {
      throw new Error("An approved deletion changed during Soda publish preview; retry.");
    }
    if (committedPaths.length === 0) {
      const pushed = preview.head !== null && (preview.ahead > 0 || preview.remoteTip === null);
      if (pushed) {
        await this.sd(["push", ...lease], cwd);
      } else if (preview.remoteTip !== preview.head) {
        throw new Error("Soda destination is ahead of local HEAD; update the workspace and retry.");
      }
      return { committedPaths, pushed };
    }
    if (!isSodaEndpointId(preview.approvalToken) || !isSodaOid(preview.tree)) {
      throw new Error("Soda did not confirm approval of the exact publish scope.");
    }
    const [submitted] = await this.sd<SodaSubmitResult[]>(
      ["submit", ...scopeArgs, "-A", preview.approvalToken, ...lease, "-d", message], cwd, scope,
    );
    const receiptKey = (path: string) => caseMoves.get(normalizeRepoPath(path)) ?? normalizeRepoPath(path);
    const expected = new Set(committedPaths.map(receiptKey));
    if (!isSodaOid(submitted?.commit) || !Array.isArray(submitted.parents) ||
        (preview.head === null ? submitted.parents.length !== 0
          : submitted.parents.length !== 1 || submitted.parents[0] !== preview.head) ||
        !Array.isArray(submitted.committedPaths) || new Set(submitted.committedPaths.map(receiptKey)).size !== expected.size ||
        submitted.committedPaths.some(path => !expected.has(receiptKey(path))) ||
        !Array.isArray(submitted.remainingOpened) || submitted.remainingOpened.some(path => hashes.has(normalizeRepoPath(path))) ||
        (caseMoves.size > 0 && (submitted.caseOnlyMoves?.length !== caseMoves.size ||
          [...caseMoves].some(([before, after]) => !submitted.caseOnlyMoves?.some(move => move.before === before && move.after === after)))) ||
        submitted.push?.status !== "published" || submitted.push.commit !== submitted.commit ||
        submitted.push.pushEndpointId !== preview.pushEndpointId) {
      throw new Error("Soda did not confirm the approved commit scope and publication.");
    }
    return { committedPaths, pushed: true };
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
    if (status.summary.initialized && !this.hasLegacyOpaqueMove(status)) {
      const mode = await this.publishMode(cwd);
      if (mode !== "legacy") {
        return this.publishScoped(cwd, status, uniquePaths, { assignPaths, committedPaths }, message, mode, verifiedTarget);
      }
    }
    if (verifiedTarget?.pushEndpointId) {
      throw new Error("Cannot publish with the verified Soda endpoint because the selected paths cannot be scoped.");
    }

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

  private extractPushBinding(summary: Pick<SodaStatusData["summary"], "remote" | "remoteBranch">): GitPushTargetOverride | null {
    const remote = summary.remote?.trim();
    const branch = summary.remoteBranch?.trim();
    if (!remote || !branch) {
      return null;
    }
    return { remote, branch };
  }

  private async previewPush(cwd: string, target: GitPushTargetOverride): Promise<SodaPushPreview> {
    const binding = `${target.remote}/${target.branch}`;
    const [preview] = await this.sd<SodaPushPreview[]>(["push", "-n", "-b", binding], cwd);
    if (preview?.status !== "preview" || preview.upstream !== binding ||
        !Number.isInteger(preview.ahead) || preview.ahead < 0 ||
        (preview.remoteTip !== undefined && !preview.remoteTip)) {
      throw new Error("sd push did not return a live preview for the bound destination.");
    }
    return preview;
  }

  private async inspectionMode(cwd: string, status: SodaStatusData, binding: GitPushTargetOverride): Promise<SodaPublishMode> {
    const mode = status.summary.initialized === true ? await this.publishMode(cwd) : "legacy";
    // Soda 1.19 previews the fetch URL instead of the push URL.
    return mode === "scoped" && !await hasSharedGitRemoteUrl(cwd, binding.remote) ? "legacy" : mode;
  }

  async getPublishedPaths(cwd: string, paths: string[]): Promise<Set<string>> {
    const published = new Set<string>();
    if (paths.length === 0) {
      return published;
    }
    const nativeMode = await this.publishMode(cwd);
    if (supportsApproval(nativeMode)) {
      const normalized = [...new Set(paths.map(normalizeRepoPath))];
      let batch: SodaLiveFileStatus;
      try {
        batch = await this.sd(["files", "-s", "-p", "-B", "-f", "-", "-0"], cwd, normalized);
      } catch (error) {
        if (nativeMode === "recovery"
          ? error instanceof SodaCommandError && error.code === "unbound"
          : error instanceof Error && error.message.includes("soda: no publication binding")) {
          return published;
        }
        throw error;
      }
      return this.publishedFromFileStatus(cwd, paths, batch);
    }
    const snapshotMode = nativeMode === "snapshot";
    let status = await this.sd<SodaStatusData>(snapshotMode ? ["status", "-s"] : ["status"], cwd);
    const binding = this.extractPushBinding(status.summary);
    if (!binding) {
      return published;
    }
    const scopedSnapshot = snapshotMode && status.summary.initialized === true;
    if (snapshotMode && !scopedSnapshot) {
      status = await this.sd<SodaStatusData>(["status"], cwd);
      if (status.summary.remote !== binding.remote || status.summary.remoteBranch !== binding.branch) {
        return published;
      }
    }
    const mode = scopedSnapshot ? "snapshot"
      : this.hasLegacyOpaqueMove(status) ? "legacy" : await this.inspectionMode(cwd, status, binding);
    if (mode !== "legacy") {
      const pathArgs = ["-b", `${binding.remote}/${binding.branch}`, "-f", "-", "-0"];
      const normalized = paths.map(normalizeRepoPath);
      let rows: SodaFileStatus[];
      if (mode === "endpoint" || mode === "snapshot") {
        const batch = await this.sd<SodaLiveFileStatus>(["files", "-s", "-p", ...pathArgs], cwd, normalized);
        if (!batch.remoteTip || !/^[0-9a-f]{40}$/i.test(batch.remoteTip) ||
            batch.ahead !== 0 || !isSodaEndpointId(batch.pushEndpointId)) {
          return published;
        }
        if (scopedSnapshot && (!batch.head || batch.head !== status.summary.head ||
            batch.remote !== binding.remote || batch.remoteBranch !== binding.branch || !Array.isArray(batch.files))) {
          return published;
        }
        rows = batch.files;
      } else {
        const preview = await this.previewPush(cwd, binding);
        if (!preview.remoteTip || preview.ahead !== 0) {
          return published;
        }
        rows = await this.sd<SodaFileStatus[]>(["files", "-s", "-r", preview.remoteTip, ...pathArgs], cwd, normalized);
      }
      const byPath = new Map(rows.map((row) => [row.path, row]));
      const opened = scopedSnapshot ? null : collectOpenedKeys(status.files, this.platform);
      const deletions: string[] = [];
      for (const path of paths) {
        const normalized = normalizeRepoPath(path);
        const row = byPath.get(normalized);
        if (!row || row.ignored !== false || row.opened !== false || opened?.has(repoPathKey(path, this.platform)) ||
            (scopedSnapshot && (!Array.isArray(row.owners) || row.owners.length !== 0))) {
          continue;
        }
        if (row.tracked === true && row.matchesRemoteTip === true) {
          published.add(path);
        }
        if (row.tracked === false && !existsSync(join(cwd, path))) {
          if (mode === "scoped") {
            // Soda 1.19 cannot distinguish remote absence from a content mismatch.
            deletions.push(path);
          } else if (row.remoteExists === false) {
            published.add(path);
          }
        }
      }
      if (deletions.length > 0) {
        for (const path of await getGitPublishedPaths(cwd, deletions, binding)) {
          published.add(path);
        }
      }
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

  private publishedFromFileStatus(cwd: string, paths: readonly string[], batch: SodaLiveFileStatus): Set<string> {
    const published = new Set<string>();
    if (!isSodaOid(batch.head) || !isSodaOid(batch.remoteTip) || batch.ahead !== 0 ||
        !isSodaEndpointId(batch.pushEndpointId) || !this.extractPushBinding(batch) || !Array.isArray(batch.files)) {
      return published;
    }
    const rows = new Map(batch.files.map(row => [row.path, row]));
    for (const path of paths) {
      const row = rows.get(normalizeRepoPath(path));
      if (!row || row.opened !== false || row.ignored !== false || !Array.isArray(row.owners) || row.owners.length !== 0) {
        continue;
      }
      if ((row.tracked === true && row.matchesRemoteTip === true) ||
          (row.tracked === false && row.remoteExists === false && !existsSync(join(cwd, path)))) {
        published.add(path);
      }
    }
    return published;
  }

  async inspectPending(cwd: string, entries: readonly OutgoingPath[], driftedPaths: readonly string[]):
    Promise<(GitOutgoingCheckResult & { publishedPaths: Set<string> }) | null> {
    if (await this.publishMode(cwd) !== "recovery") {
      return null;
    }
    const unverified = {
      unapprovedPaths: new Set(entries.map(entry => entry.path)),
      verifiedTarget: null,
      publishedPaths: new Set<string>(),
    };
    try {
      const paths = [...new Set([...entries.map(entry => entry.path), ...driftedPaths].map(normalizeRepoPath))];
      const batch = await this.sd<SodaLiveFileStatus & Pick<SodaOutgoingHistory, "commits" | "fullHistory">>(
        ["files", "-s", "-p", "-B", "-H", "-f", "-", "-0"], cwd, paths,
      );
      const { remote, remoteBranch, head, remoteTip, destinationExists } = batch;
      if (!remote || !remoteBranch || head === undefined || remoteTip === undefined) {
        return unverified;
      }
      const history = this.checkBoundHistory(entries, { ...batch, remote, remoteBranch, head, base: remoteTip, destinationExists });
      if (!history) {
        return unverified;
      }
      return {
        ...history,
        publishedPaths: this.publishedFromFileStatus(cwd, [...driftedPaths, ...history.unapprovedPaths], batch),
      };
    } catch {
      return unverified;
    }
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
    entries: readonly OutgoingPath[],
  ): Promise<GitOutgoingCheckResult> {
    if (entries.length === 0) {
      return { unapprovedPaths: new Set<string>(), verifiedTarget: null };
    }
    const unverified = { unapprovedPaths: new Set(entries.map((entry) => entry.path)), verifiedTarget: null };
    try {
      if (await this.publishMode(cwd) === "recovery") {
        const paths = [...new Set(entries.map((entry) => normalizeRepoPath(entry.path)))];
        const history = await this.sd<SodaOutgoingHistory>(["history", "-o", "-B", "-a", "-f", "-", "-0"], cwd, paths);
        return this.checkBoundHistory(entries, history) ?? unverified;
      }
      const status = await this.sd<SodaStatusData>(["status", "-s"], cwd);
      const binding = this.extractPushBinding(status.summary);
      if (!binding) {
        return unverified;
      }
      const mode = await this.inspectionMode(cwd, status, binding);
      if (mode === "guarded" || mode === "endpoint" || mode === "snapshot" || mode === "approval") {
        const endpointLease = mode !== "guarded";
        const autoRange = mode === "snapshot" || mode === "approval";
        const args = ["-b", `${binding.remote}/${binding.branch}`, "-f", "-", "-0"];
        const paths = [...new Set(entries.map((entry) => normalizeRepoPath(entry.path)))];
        const valid = (history: SodaOutgoingHistory) => history.fullHistory === true &&
          history.remote === binding.remote && history.remoteBranch === binding.branch && Boolean(history.pushEndpoint) &&
          isSodaOid(history.head) && (history.base === null || isSodaOid(history.base)) &&
          (!endpointLease || isSodaEndpointId(history.pushEndpointId));
        const historyArgs = autoRange ? ["history", "-o", "-a"] : ["history", "-o"];
        let history = await this.sd<SodaOutgoingHistory>([...historyArgs, ...args], cwd, paths);
        if (!valid(history) || (autoRange && history.destinationExists !== (history.base !== null))) {
          return unverified;
        }
        if (history.base === null && mode === "endpoint") {
          // Soda requires an absent destination for -n; use the first read to establish absence.
          const reduced = await this.sd<SodaOutgoingHistory>(["history", "-o", "-n", ...args], cwd, paths);
          if (!valid(reduced) || reduced.base !== null || reduced.head !== history.head ||
              reduced.pushEndpointId !== history.pushEndpointId) {
            return unverified;
          }
          history = reduced;
        }
        if (history.base !== null || endpointLease) {
          const verifiedTarget: VerifiedPushTarget = {
            ...binding,
            destinationTipSha: history.base,
            verifiedHeadSha: history.head,
            ...(endpointLease ? { pushEndpointId: history.pushEndpointId } : {}),
            outgoingRangeArgs: history.base === null ? [] : [`${history.base}..${history.head}`],
          };
          const unapprovedPaths = this.checkHistoryPaths(entries, history, true);
          return unapprovedPaths ? { unapprovedPaths, verifiedTarget } : unverified;
        }
      } else if (mode === "scoped") {
        const preview = await this.previewPush(cwd, binding);
        if (preview.remoteTip) {
          if (!preview.commit) {
            return unverified;
          }
          const verifiedTarget: VerifiedPushTarget = {
            ...binding,
            destinationTipSha: preview.remoteTip,
            verifiedHeadSha: preview.commit,
            outgoingRangeArgs: [`${preview.remoteTip}..${preview.commit}`],
          };
          const unapprovedPaths = preview.ahead > 0
            ? await this.inspectOutgoingPaths(cwd, entries, verifiedTarget, preview.remoteTip, preview.ahead)
            : new Set<string>();
          if (unapprovedPaths) {
            return { unapprovedPaths, verifiedTarget };
          }
        }
      }
      // For a new branch, Git excludes history already published on other branches.
      return await checkGitUnapprovedOutgoingPaths(cwd, entries, binding);
    } catch {
      return unverified;
    }
  }

  private checkBoundHistory(entries: readonly OutgoingPath[], history: SodaOutgoingHistory): GitOutgoingCheckResult | null {
    const binding = this.extractPushBinding(history);
    const unborn = history.headState === "unborn" && history.head === null && history.base === null &&
      Array.isArray(history.commits) && history.commits.length === 0;
    if (!binding || history.fullHistory !== true ||
        (!unborn && (history.headState !== "present" || !isSodaOid(history.head))) ||
        (history.base !== null && !isSodaOid(history.base)) || history.destinationExists !== (history.base !== null) ||
        !isSodaEndpointId(history.pushEndpointId) || !Array.isArray(history.commits)) {
      return null;
    }
    const unapprovedPaths = this.checkHistoryPaths(entries, history, true);
    if (!unapprovedPaths) {
      return null;
    }
    return {
      unapprovedPaths,
      verifiedTarget: {
        ...binding,
        destinationTipSha: history.base,
        verifiedHeadSha: history.head,
        pushEndpointId: history.pushEndpointId,
        outgoingRangeArgs: history.base === null ? [] : [`${history.base}..${history.head}`],
      },
    };
  }

  private async inspectOutgoingPaths(
    cwd: string,
    entries: readonly OutgoingPath[],
    target: VerifiedPushTarget,
    base: string,
    ahead: number,
  ): Promise<Set<string> | null> {
    const history = await this.sd<SodaOutgoingHistory>(
      ["history", "-o", "-r", base, "-b", `${target.remote}/${target.branch}`],
      cwd,
    );
    if (history.fullHistory !== true || history.base !== base || history.head !== target.verifiedHeadSha ||
        history.remote !== target.remote || history.remoteBranch !== target.branch) {
      throw new Error("sd history no longer matches the verified destination or local HEAD.");
    }
    if (history.commits.length !== ahead) {
      return null;
    }
    return this.checkHistoryPaths(entries, history, false);
  }

  private checkHistoryPaths(
    entries: readonly OutgoingPath[],
    history: SodaOutgoingHistory,
    hasRenameSources: boolean,
  ): Set<string> | null {
    const byPath = new Map<string, OutgoingPath[]>();
    for (const entry of entries) {
      const path = normalizeRepoPath(entry.path);
      const group = byPath.get(path);
      if (group) {
        group.push(entry);
      } else {
        byPath.set(path, [entry]);
      }
    }
    const unapproved = new Set<string>();
    for (const commit of history.commits) {
      for (const file of commit.files) {
        if (file.status === "renamed") {
          if (!hasRenameSources || !file.oldPath) {
            return null;
          }
          for (const entry of byPath.get(file.oldPath) ?? []) {
            if (entry.expectedHash !== null && !entry.approvedHashes?.includes(null)) {
              unapproved.add(entry.path);
            }
          }
        }
        for (const entry of byPath.get(file.path) ?? []) {
          const allowed = [entry.expectedHash, ...(entry.approvedHashes ?? [])];
          const matches = file.sha256 === null
            ? file.status === "deleted" && allowed.includes(null)
            : allowed.includes(file.sha256) || Boolean(file.crlfSha256 && allowed.includes(file.crlfSha256));
          if (!matches) {
            unapproved.add(entry.path);
          }
        }
      }
    }
    return unapproved;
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
