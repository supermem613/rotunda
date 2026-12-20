import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { lstat, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface GitResult {
  stdout: string;
  stderr: string;
}

const GIT_GLOBAL_OPTIONS_WITH_VALUE = new Set([
  "-c",
  "-C",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--super-prefix",
  "--config-env",
]);

function gitSubcommand(args: string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--") {
      return undefined;
    }
    if (GIT_GLOBAL_OPTIONS_WITH_VALUE.has(arg)) {
      i++;
      continue;
    }
    if (arg.startsWith("-")) {
      continue;
    }
    return arg;
  }
  return undefined;
}

/**
 * Run a git command in the given directory.
 */
export async function git(
  args: string[],
  cwd: string
): Promise<GitResult> {
  try {
    const result = await execFileAsync("git", args, {
      cwd,
      maxBuffer: 10 * 1024 * 1024, // 10MB
    });
    return { stdout: result.stdout, stderr: result.stderr };
  } catch (err: unknown) {
    const error = err as Error & { stdout?: string; stderr?: string; code?: number };
    // git diff --no-index exits with 1 when files differ — that's not an error
    if (gitSubcommand(args) === "diff" && error.code === 1) {
      return { stdout: error.stdout ?? "", stderr: error.stderr ?? "" };
    }
    throw err;
  }
}

/**
 * Check if a directory is the root of a git repository
 * (has its own .git, not merely nested inside another repo).
 */
export async function isGitRepo(dir: string): Promise<boolean> {
  try {
    const { stdout } = await git(["rev-parse", "--show-toplevel"], dir);
    return normalizePath(stdout.trim()) === normalizePath(dir);
  } catch {
    return false;
  }
}

/**
 * Normalise a filesystem path for equality comparison: resolve symlinks and
 * Windows 8.3 short names via realpath, unify separators, strip trailing
 * separators, and lowercase on case-insensitive filesystems (Windows).
 */
function normalizePath(p: string): string {
  let resolved = p;
  try {
    resolved = realpathSync.native(p);
  } catch {
    // Path may not exist or be inaccessible; fall back to the input.
  }
  resolved = resolved.replace(/\\/g, "/").replace(/\/+$/, "");
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/**
 * Get the git status (porcelain) for specific paths.
 */
export async function gitStatus(
  cwd: string,
  paths: string[]
): Promise<string> {
  const result = await git(
    ["status", "--porcelain", ...paths],
    cwd
  );
  return result.stdout.trim();
}

function isLineEndingConversionError(err: unknown): boolean {
  const error = err as Error & { stdout?: string; stderr?: string };
  const combined = [
    error.message ?? "",
    error.stdout ?? "",
    error.stderr ?? "",
  ].join("\n");

  return combined.includes("LF would be replaced by CRLF") ||
    combined.includes("CRLF would be replaced by LF");
}

async function gitAddWithTransientLineEndingConfig(
  cwd: string,
  paths: string[],
): Promise<void> {
  await git([
    "--literal-pathspecs",
    "-c", "core.autocrlf=false",
    "-c", "core.safecrlf=false",
    "add", "--", ...paths,
  ], cwd);
}

export interface GitPublishResult {
  committedPaths: string[];
  pushed: boolean;
}

export interface GitPushTargetOverride {
  remote: string;
  branch: string;
}

async function gitNonInteractive(args: string[], cwd: string): Promise<GitResult> {
  const result = await execFileAsync("git", args, {
    cwd,
    maxBuffer: 10 * 1024 * 1024,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
  return { stdout: result.stdout, stderr: result.stderr };
}

async function readGitConfigValue(cwd: string, key: string): Promise<string | null> {
  try {
    const value = (await git(["config", "--get", key], cwd)).stdout.trim();
    return value.length > 0 ? value : null;
  } catch {
    return null;
  }
}

async function readGitConfigAll(cwd: string, key: string): Promise<string[]> {
  try {
    return (await git(["config", "--get-all", key], cwd)).stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

function parseTrackingRef(
  fullRef: string,
  remotes: Set<string>,
): { remote: string; branch: string } | null {
  const prefix = "refs/remotes/";
  if (!fullRef.startsWith(prefix)) {
    return null;
  }
  const remainder = fullRef.slice(prefix.length);
  // Match longest remote name first so remote names containing "/" resolve accurately.
  const ordered = [...remotes].sort((a, b) => b.length - a.length);
  for (const remote of ordered) {
    if (remainder.startsWith(`${remote}/`)) {
      const branch = remainder.slice(remote.length + 1);
      return branch.length > 0 ? { remote, branch } : null;
    }
  }
  return null;
}

function hasStandardHeadsFetchSpec(fetchSpecs: string[], remote: string): boolean {
  const expected = `refs/heads/*:refs/remotes/${remote}/*`;
  return fetchSpecs.some((spec) => spec.replace(/^\+/, "") === expected);
}

export interface VerifiedPushTarget {
  remote: string;
  branch: string;
  /** Live tip SHA of refs/heads/<branch> on the push remote at verification time, or null if absent. */
  destinationTipSha: string | null;
  /** Local HEAD commit SHA inspected during verification, used to keep check and push bound to one commit. */
  verifiedHeadSha?: string | null;
  /** Opaque identity from live Soda inspection, when the installed version supports endpoint leases. */
  pushEndpointId?: string;
  outgoingRangeArgs: string[];
}

export async function hasSharedGitRemoteUrl(cwd: string, remote: string): Promise<boolean> {
  try {
    const fetchUrls: string[] = [];
    const pushUrls: string[] = [];
    const { stdout } = await git(["remote", "-v"], cwd);
    for (const line of stdout.split(/\r?\n/)) {
      const match = /^([^\t]+)\t(.+) \((fetch|push)\)$/.exec(line);
      if (match?.[1] === remote) {
        (match[3] === "fetch" ? fetchUrls : pushUrls).push(match[2]);
      }
    }
    return fetchUrls.length === 1 && pushUrls.length === 1 && fetchUrls[0] === pushUrls[0];
  } catch {
    return false;
  }
}

async function resolveHeadCommitSha(cwd: string): Promise<string | null> {
  try {
    const sha = (await git(["rev-parse", "--verify", "HEAD^{commit}"], cwd)).stdout.trim();
    return sha.length > 0 ? sha : null;
  } catch {
    return null;
  }
}

/**
 * Return true iff `childSha` is a non-merge commit whose sole parent is `parentSha`.
 */
export async function isDirectChildCommit(
  cwd: string,
  childSha: string,
  parentSha: string,
): Promise<boolean> {
  try {
    const tokens = (await git(["rev-list", "--parents", "-n", "1", childSha], cwd)).stdout
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    return tokens.length === 2 && tokens[0] === childSha && tokens[1] === parentSha;
  } catch {
    return false;
  }
}

export interface GitOutgoingCheckResult {
  unapprovedPaths: Set<string>;
  verifiedTarget: VerifiedPushTarget | null;
}

async function resolvePushRemoteAndBranch(
  cwd: string,
  remotes: Set<string>,
  targetOverride?: GitPushTargetOverride,
): Promise<{ remote: string; branch: string } | null> {
  if (targetOverride) {
    if (!targetOverride.remote || !targetOverride.branch || !remotes.has(targetOverride.remote)) {
      return null;
    }
    return { remote: targetOverride.remote, branch: targetOverride.branch };
  }

  // Reject multi-ref or disabled push defaults before consulting @{push},
  // because @{push} resolves only the current branch even when argumentless
  // push configuration would span multiple branches.
  const pushDefault = (await readGitConfigValue(cwd, "push.default"))?.toLowerCase();
  if (pushDefault === "matching" || pushDefault === "nothing") {
    return null;
  }

  try {
    const pushFullRef = (
      await git(["--literal-pathspecs", "rev-parse", "--verify", "--symbolic-full-name", "@{push}"], cwd)
    ).stdout.trim();
    const parsed = parseTrackingRef(pushFullRef, remotes);
    if (parsed) {
      // Custom remote.<name>.push refspecs may push additional branches or
      // non-branch refs alongside @{push}; fail closed.
      if ((await readGitConfigAll(cwd, `remote.${parsed.remote}.push`)).length > 0) {
        return null;
      }
      const fetchSpecs = await readGitConfigAll(cwd, `remote.${parsed.remote}.fetch`);
      if (hasStandardHeadsFetchSpec(fetchSpecs, parsed.remote)) {
        return parsed;
      }
      // Non-standard fetch refspec: tracking ref name may not match remote branch name.
      return null;
    }
  } catch {
    // @{push} is unavailable when no upstream is configured or when the target
    // remote does not yet have a tracking ref for the push destination branch.
  }

  let branch: string;
  try {
    branch = (await git(["symbolic-ref", "--short", "HEAD"], cwd)).stdout.trim();
    if (!branch) {
      return null;
    }
  } catch {
    return null;
  }

  const pushRemote =
    (await readGitConfigValue(cwd, `branch.${branch}.pushRemote`))
    ?? (await readGitConfigValue(cwd, "remote.pushDefault"))
    ?? (await readGitConfigValue(cwd, `branch.${branch}.remote`))
    ?? (remotes.has("origin") ? "origin" : null);

  if (!pushRemote || !remotes.has(pushRemote)) {
    return null;
  }

  // Reject custom push refspecs so publication cannot fan out across multiple refs.
  if ((await readGitConfigAll(cwd, `remote.${pushRemote}.push`)).length > 0) {
    return null;
  }

  if (pushDefault === "upstream" || pushDefault === "tracking") {
    const upstreamRemote = await readGitConfigValue(cwd, `branch.${branch}.remote`);
    const upstreamMerge = await readGitConfigValue(cwd, `branch.${branch}.merge`);
    if (upstreamRemote !== pushRemote || !upstreamMerge?.startsWith("refs/heads/")) {
      return null;
    }
    return { remote: pushRemote, branch: upstreamMerge.slice("refs/heads/".length) };
  }

  // Under Git's default "simple" mode, pushing to the same remote as the
  // configured upstream requires the upstream branch name to match the local
  // branch name. Preserve that refusal instead of silently pushing to a
  // newly-named remote branch.
  if (!pushDefault || pushDefault === "simple") {
    const upstreamRemote = await readGitConfigValue(cwd, `branch.${branch}.remote`);
    const upstreamMerge = await readGitConfigValue(cwd, `branch.${branch}.merge`);
    if (upstreamRemote === pushRemote && upstreamMerge) {
      if (!upstreamMerge.startsWith("refs/heads/") || upstreamMerge.slice("refs/heads/".length) !== branch) {
        return null;
      }
    }
  }

  return { remote: pushRemote, branch };
}

/**
 * Resolve the live tip of the actual push destination via `git ls-remote` so
 * ahead, published, and outgoing-history checks reflect the real destination
 * (even when local tracking refs are stale, a push remote was rewound,
 * `pushurl` diverges from fetch URL, or Soda's stream binding differs from
 * Git's upstream). Fails closed (returns null) when the live destination
 * cannot be verified.
 */
export async function resolveGitPushTarget(
  cwd: string,
  targetOverride?: GitPushTargetOverride,
): Promise<VerifiedPushTarget | null> {
  let remotes: Set<string>;
  try {
    const remoteList = (await git(["remote"], cwd)).stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    remotes = new Set(remoteList);
    if (remotes.size === 0) {
      return null;
    }
  } catch {
    return null;
  }

  const destination = await resolvePushRemoteAndBranch(cwd, remotes, targetOverride);
  if (!destination) {
    return null;
  }

  let pushUrl: string;
  try {
    const pushUrls = (await git(["remote", "get-url", "--push", "--all", destination.remote], cwd)).stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    // Fail closed if no push URL exists or multiple push URLs fan out to
    // different repositories that could have divergent branch tips.
    if (pushUrls.length !== 1) {
      return null;
    }
    pushUrl = pushUrls[0];
  } catch {
    return null;
  }

  const headSha = await resolveHeadCommitSha(cwd);
  if (!headSha) {
    return null;
  }

  const expectedRef = `refs/heads/${destination.branch}`;
  let remoteTipSha: string | null = null;
  try {
    const lsRemote = await gitNonInteractive(["ls-remote", "--", pushUrl, expectedRef], cwd);
    for (const line of lsRemote.stdout.split(/\r?\n/)) {
      const [sha, ref] = line.trim().split(/\s+/);
      if (sha && ref === expectedRef) {
        remoteTipSha = sha;
        break;
      }
    }
  } catch {
    return null;
  }

  if (remoteTipSha) {
    try {
      // Ensure the live remote tip exists in the local object database before
      // constructing a commit range against it.
      await git(["cat-file", "-e", `${remoteTipSha}^{commit}`], cwd);
      return {
        remote: destination.remote,
        branch: destination.branch,
        destinationTipSha: remoteTipSha,
        verifiedHeadSha: headSha,
        outgoingRangeArgs: [`${remoteTipSha}..${headSha}`],
      };
    } catch {
      return null;
    }
  }

  // Destination branch does not exist on the push remote yet: exclude any
  // other live branch tips on the push remote that exist locally.
  try {
    const allHeads = await gitNonInteractive(["ls-remote", "--heads", "--", pushUrl], cwd);
    const localRemoteShas: string[] = [];
    const seen = new Set<string>();
    for (const line of allHeads.stdout.split(/\r?\n/)) {
      const [sha] = line.trim().split(/\s+/);
      if (!sha || seen.has(sha)) {
        continue;
      }
      seen.add(sha);
      try {
        await git(["cat-file", "-e", `${sha}^{commit}`], cwd);
        localRemoteShas.push(sha);
      } catch {
        // Remote branch commit not present locally; cannot be an ancestor of HEAD.
      }
    }
    return {
      remote: destination.remote,
      branch: destination.branch,
      destinationTipSha: null,
      verifiedHeadSha: headSha,
      outgoingRangeArgs: localRemoteShas.length > 0 ? [headSha, "--not", ...localRemoteShas] : [headSha],
    };
  } catch {
    return null;
  }
}

async function pushToVerifiedTarget(
  cwd: string,
  target: VerifiedPushTarget | null,
  sourceSha?: string,
): Promise<void> {
  if (!target) {
    throw new Error(
      "Unable to resolve a single verified Git push destination (check remote, push.default, and remote.<name>.push refspecs).",
    );
  }
  // Resolve the source commit once so both the ancestry check and the leased
  // push operate on the exact same commit SHA instead of re-resolving HEAD.
  const resolvedSourceSha = sourceSha ?? (await resolveHeadCommitSha(cwd));
  if (!resolvedSourceSha) {
    throw new Error("Unable to resolve local HEAD commit for push.");
  }
  const remoteRef = `refs/heads/${target.branch}`;
  if (target.destinationTipSha !== null) {
    // Preserve fast-forward semantics before using --force-with-lease as an
    // atomic expected-tip guard: if destinationTipSha is an ancestor of
    // resolvedSourceSha, an accepted lease update is strictly fast-forward
    // while a rewound or moved remote tip is atomically rejected.
    try {
      await git(["merge-base", "--is-ancestor", target.destinationTipSha, resolvedSourceSha], cwd);
    } catch {
      throw new Error(
        `Push destination ${target.remote}/${target.branch} diverged (non-fast-forward); pull or reconcile before publishing.`,
      );
    }
    await git(
      [
        "push",
        "--no-follow-tags",
        `--force-with-lease=${remoteRef}:${target.destinationTipSha}`,
        target.remote,
        `${resolvedSourceSha}:${remoteRef}`,
      ],
      cwd,
    );
    return;
  }
  // Empty expected OID requires the remote ref to still be absent on push.
  await git(
    [
      "push",
      "--no-follow-tags",
      `--force-with-lease=${remoteRef}:`,
      target.remote,
      `${resolvedSourceSha}:${remoteRef}`,
    ],
    cwd,
  );
}

/**
 * Return the subset of repo-relative paths confirmed clean in HEAD (no staged,
 * unstaged, untracked, or ignored changes) and matching the live push destination.
 */
export async function getGitPublishedPaths(
  cwd: string,
  paths: string[],
  targetOverride?: GitPushTargetOverride,
): Promise<Set<string>> {
  const published = new Set<string>();
  if (paths.length === 0) {
    return published;
  }
  const target = await resolveGitPushTarget(cwd, targetOverride);
  if (!target?.destinationTipSha) {
    return published;
  }
  try {
    const countStr = (await git(["rev-list", "--count", ...target.outgoingRangeArgs], cwd)).stdout.trim();
    if (Number.parseInt(countStr, 10) !== 0) {
      return published;
    }
  } catch {
    return published;
  }
  for (const repoPath of paths) {
    try {
      // Force -uall so status.showUntrackedFiles=no cannot hide untracked files,
      // and --ignored=matching so gitignored files cannot look clean.
      const status = await git(
        [
          "--literal-pathspecs",
          "-c", "core.quotepath=false",
          "status", "--porcelain", "-uall", "--ignored=matching",
          "--", repoPath,
        ],
        cwd,
      );
      if (status.stdout.length !== 0) {
        continue;
      }
      if (existsSync(join(cwd, repoPath))) {
        await git(["--literal-pathspecs", "ls-files", "--error-unmatch", "--", repoPath], cwd);
      }
      await git(["--literal-pathspecs", "diff", "--quiet", target.destinationTipSha, "--", repoPath], cwd);
      published.add(repoPath);
    } catch {
      // If status, tracking, or push-target diff check fails, keep it unverified.
    }
  }
  return published;
}

function sha256Buffer(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

function blobMatchesExpectedHash(blob: Buffer, expectedHash: string): boolean {
  if (sha256Buffer(blob) === expectedHash) {
    return true;
  }
  // Under core.autocrlf=true on Windows, Git stores LF blobs while working-tree
  // expectedHash may have been computed from CRLF bytes.
  const text = blob.toString("utf-8");
  if (Buffer.from(text, "utf-8").equals(blob) && text.includes("\n") && !text.includes("\r\n")) {
    const crlfBuf = Buffer.from(text.replace(/\n/g, "\r\n"), "utf-8");
    return sha256Buffer(crlfBuf) === expectedHash;
  }
  return false;
}

/**
 * Inspect outgoing commits destined for the actual push target for any pending
 * path whose committed history contains bytes different from the approved
 * `expectedHash`. Uses `--full-history` so side-branch commits hidden behind
 * merges cannot slip through, and fails closed if the push target cannot be
 * verified.
 */
export async function checkGitUnapprovedOutgoingPaths(
  cwd: string,
  entries: ReadonlyArray<{
    path: string;
    expectedHash: string | null;
    approvedHashes?: ReadonlyArray<string | null>;
  }>,
  targetOverride?: GitPushTargetOverride,
): Promise<GitOutgoingCheckResult> {
  const unapproved = new Set<string>();
  if (entries.length === 0) {
    return { unapprovedPaths: unapproved, verifiedTarget: null };
  }

  const target = await resolveGitPushTarget(cwd, targetOverride);
  if (!target) {
    for (const entry of entries) {
      unapproved.add(entry.path);
    }
    return { unapprovedPaths: unapproved, verifiedTarget: null };
  }
  const rangeArgs = target.outgoingRangeArgs;

  let allOutgoing: string;
  try {
    allOutgoing = (await git(["--literal-pathspecs", "rev-list", ...rangeArgs], cwd)).stdout.trim();
  } catch {
    // Fail closed if the outgoing commit range cannot be established.
    for (const entry of entries) {
      unapproved.add(entry.path);
    }
    return { unapprovedPaths: unapproved, verifiedTarget: null };
  }
  if (!allOutgoing) {
    return { unapprovedPaths: unapproved, verifiedTarget: target };
  }

  for (const entry of entries) {
    const allowedHashes = [entry.expectedHash, ...(entry.approvedHashes ?? [])];
    const allowsDeletion = allowedHashes.includes(null);
    const allowedBlobHashes = allowedHashes.filter((h): h is string => h !== null);
    try {
      // --full-history prevents Git's default TREESAME merge simplification
      // from pruning side-branch commits that modified entry.path.
      const revList = await git(
        ["--literal-pathspecs", "rev-list", "--full-history", ...rangeArgs, "--", entry.path],
        cwd,
      );
      const commits = revList.stdout.split(/\r?\n/).filter(Boolean);
      for (const sha of commits) {
        const tree = await git(
          ["--literal-pathspecs", "ls-tree", "-z", sha, "--", entry.path],
          cwd,
        );
        if (tree.stdout.length === 0) {
          if (!allowsDeletion) {
            unapproved.add(entry.path);
            break;
          }
          continue;
        }
        if (allowedBlobHashes.length === 0) {
          unapproved.add(entry.path);
          break;
        }
        const blobResult = await execFileAsync(
          "git",
          ["--literal-pathspecs", "cat-file", "blob", `${sha}:${entry.path}`],
          { cwd, encoding: "buffer", maxBuffer: 10 * 1024 * 1024 },
        );
        const blob = Buffer.isBuffer(blobResult.stdout)
          ? blobResult.stdout
          : Buffer.from(blobResult.stdout);
        if (!allowedBlobHashes.some((hash) => blobMatchesExpectedHash(blob, hash))) {
          unapproved.add(entry.path);
          break;
        }
      }
    } catch {
      // Fail closed if outgoing history for a pending path cannot be inspected.
      unapproved.add(entry.path);
    }
  }
  return { unapprovedPaths: unapproved, verifiedTarget: target };
}

export async function getGitUnapprovedOutgoingPaths(
  cwd: string,
  entries: ReadonlyArray<{
    path: string;
    expectedHash: string | null;
    approvedHashes?: ReadonlyArray<string | null>;
  }>,
  targetOverride?: GitPushTargetOverride,
): Promise<Set<string>> {
  const { unapprovedPaths } = await checkGitUnapprovedOutgoingPaths(cwd, entries, targetOverride);
  return unapprovedPaths;
}

/**
 * Stage, commit, and optionally push.
 */
export async function gitCommitAndPush(
  cwd: string,
  paths: string[],
  message: string,
  push = false,
  verifiedTarget?: VerifiedPushTarget,
): Promise<GitPublishResult> {
  let usedCrlfFallback = false;
  try {
    await git(["--literal-pathspecs", "add", "--", ...paths], cwd);
  } catch (err) {
    if (!isLineEndingConversionError(err)) {
      throw err;
    }
    usedCrlfFallback = true;
    await gitAddWithTransientLineEndingConfig(cwd, paths);
  }

  // Use --literal-pathspecs so bracket/glob filenames (e.g. [a].md) match only
  // themselves, --no-renames so both sides of a rename are listed, and -z so
  // literal filenames (including spaces) survive verbatim.
  const staged = await git(
    [
      "--literal-pathspecs",
      "-c", "core.quotepath=false",
      "diff", "--cached", "--no-renames", "--name-only", "-z",
      "--", ...paths,
    ],
    cwd,
  );
  const committedPaths = staged.stdout
    .split("\0")
    .filter((entry) => entry.length > 0)
    .map((entry) => entry.replace(/\\/g, "/"));

  if (committedPaths.length === 0) {
    if (push) {
      const target = verifiedTarget ?? (await resolveGitPushTarget(cwd));
      if (!target) {
        await pushToVerifiedTarget(cwd, null);
      } else {
        const sourceSha = await resolveHeadCommitSha(cwd);
        if (!sourceSha) {
          throw new Error("Unable to resolve local HEAD commit for push.");
        }
        if (verifiedTarget?.verifiedHeadSha && sourceSha !== verifiedTarget.verifiedHeadSha) {
          throw new Error(
            "Local HEAD changed since history verification; retry to recheck outgoing commits.",
          );
        }
        if (target.destinationTipSha === null || sourceSha !== target.destinationTipSha) {
          await pushToVerifiedTarget(cwd, target, sourceSha);
          return { committedPaths: [], pushed: true };
        }
        if (verifiedTarget) {
          // Confirm the destination tip did not change since verification even
          // when no local commits are ahead of it.
          const current = await resolveGitPushTarget(cwd, {
            remote: verifiedTarget.remote,
            branch: verifiedTarget.branch,
          });
          if (!current || current.destinationTipSha !== verifiedTarget.destinationTipSha) {
            throw new Error(
              `Push destination ${verifiedTarget.remote}/${verifiedTarget.branch} changed since history verification; retry to recheck outgoing commits.`,
            );
          }
        }
      }
    }
    return { committedPaths: [], pushed: false };
  }

  if (push && verifiedTarget?.verifiedHeadSha) {
    const preCommitHead = await resolveHeadCommitSha(cwd);
    if (preCommitHead !== verifiedTarget.verifiedHeadSha) {
      throw new Error(
        "Local HEAD changed since history verification; retry to recheck outgoing commits.",
      );
    }
  }

  // Scope the commit to committedPaths with --only and --literal-pathspecs so
  // unrelated files already staged by the user remain staged and out of commit.
  const commitArgs = usedCrlfFallback
    ? ["--literal-pathspecs", "-c", "core.autocrlf=false", "-c", "core.safecrlf=false", "commit", "--only", "-m", message, "--", ...committedPaths]
    : ["--literal-pathspecs", "commit", "--only", "-m", message, "--", ...committedPaths];
  await git(commitArgs, cwd);
  if (push) {
    const postCommitSha = await resolveHeadCommitSha(cwd);
    if (!postCommitSha) {
      throw new Error("Unable to resolve local HEAD commit after commit.");
    }
    if (verifiedTarget?.verifiedHeadSha) {
      if (!(await isDirectChildCommit(cwd, postCommitSha, verifiedTarget.verifiedHeadSha))) {
        throw new Error(
          "Local HEAD changed since history verification; retry to recheck outgoing commits.",
        );
      }
    }
    const target = verifiedTarget ?? (await resolveGitPushTarget(cwd));
    await pushToVerifiedTarget(cwd, target, postCommitSha);
    return { committedPaths, pushed: true };
  }
  return { committedPaths, pushed: false };
}

/**
 * Detect git's "nothing was pulled" message. Modern git prints "Already up to
 * date." while git before 2.34 printed "Already up-to-date." — both must count
 * as a no-op so callers do not treat an idempotent pull as new changes.
 */
export function isGitPullNoOp(output: string): boolean {
  return /already up[- ]to[- ]date/i.test(output);
}

/**
 * Pull the latest changes from the remote.
 * Returns true if new changes were pulled, false if already up to date.
 * Throws if the pull fails (e.g., merge conflicts).
 */
export async function gitPull(cwd: string): Promise<boolean> {
  const result = await git(["pull", "--ff-only"], cwd);
  const output = result.stdout + result.stderr;
  return !isGitPullNoOp(output);
}

/**
 * Check whether a path would be ignored by git (via .gitignore, core.excludesFile,
 * .git/info/exclude, etc). Uses `git check-ignore`, which honours all ignore
 * sources rather than just the repo-root .gitignore.
 *
 * Returns true if the path is ignored, false otherwise. Returns false (rather
 * than throwing) if `cwd` is not a git repository or git is not available.
 */
export async function isPathIgnored(path: string, cwd: string): Promise<boolean> {
  // Bypass the git() wrapper so we can read the raw exit code.
  // git check-ignore exits 0 if path is ignored, 1 if not, 128 on error.
  return new Promise((resolve) => {
    execFile(
      "git",
      ["check-ignore", "-q", "--", path],
      { cwd },
      (err) => {
        if (!err) {
          resolve(true);
          return;
        }
        const code = (err as Error & { code?: number }).code;
        if (code === 1) {
          resolve(false);
          return;
        }
        // 128 (or other) → not a git repo / git missing → treat as "unknown",
        // fall back to "not ignored" so callers don't false-alarm.
        resolve(false);
      },
    );
  });
}

/**
 * Get a unified diff between two files using git diff --no-index.
 * Disables autocrlf, external diff drivers, and textconv so raw byte differences
 * (such as CRLF vs LF) match hashFile() instead of returning empty output.
 */
export async function gitDiffFiles(
  file1: string,
  file2: string,
  color = false
): Promise<string> {
  const args = [
    "-c", "core.autocrlf=false",
    "-c", "core.safecrlf=false",
    "diff", "--no-index", "--no-ext-diff", "--no-textconv",
    color ? "--color" : "--no-color",
    "--", file1, file2,
  ];

  // git diff --no-index doesn't need a repo, cwd doesn't matter
  const result = await git(args, ".");
  return result.stdout;
}

export type DiffSide = {
  path: string;
  role: string;
  isSymlink: boolean;
  target?: string;
};

async function getDiffSide(path: string, role: string): Promise<DiffSide> {
  try {
    const entry = await lstat(path);
    if (!entry.isSymbolicLink()) {
      return { path, role, isSymlink: false };
    }

    let target: string | undefined;
    try {
      target = realpathSync.native(path).replace(/\\/g, "/");
    } catch {
      target = undefined;
    }
    return { path, role, isSymlink: true, target };
  } catch {
    return { path, role, isSymlink: false };
  }
}

export function renderSymlinkNotes(sides: DiffSide[]): string[] {
  return sides
    .filter((side) => side.isSymlink)
    .map((side) => `  (${side.role} is symlink -> ${side.target ?? side.path.replace(/\\/g, "/")})`);
}

export function rewriteDiffPaths(diff: string, replacements: Array<{ from: string; to: string }>): string {
  let rewritten = diff;
  for (const replacement of replacements) {
    const variants = new Set([
      replacement.from,
      replacement.from.replace(/\\/g, "\\\\"),
      replacement.from.replace(/\\/g, "/"),
    ]);
    for (const variant of variants) {
      rewritten = rewritten.split(variant).join(replacement.to);
    }
  }
  return rewritten;
}

export function formatSymlinkAwareDiff(
  diff: string,
  sides: DiffSide[],
  replacements: Array<{ from: string; to: string }>,
): string {
  const notes = renderSymlinkNotes(sides);
  const rewritten = rewriteDiffPaths(diff, replacements);

  if (notes.length === 0) {
    return rewritten;
  }
  if (!rewritten) {
    return notes.join("\n");
  }
  return `${notes.join("\n")}\n${rewritten}`;
}

/**
 * Render a modified/conflict diff, dereferencing symlink content when needed so
 * the output reflects file contents rather than file-vs-symlink mode changes.
 */
export async function renderContentDiff(
  file1: string,
  file2: string,
  options?: {
    color?: boolean;
    file1Role?: string;
    file2Role?: string;
  },
): Promise<string> {
  const color = options?.color ?? false;
  const sides = await Promise.all([
    getDiffSide(file1, options?.file1Role ?? "left"),
    getDiffSide(file2, options?.file2Role ?? "right"),
  ]);

  if (!sides.some((side) => side.isSymlink)) {
    return gitDiffFiles(file1, file2, color);
  }

  const tempDir = await mkdtemp(join(tmpdir(), "rotunda-diff-"));
  const leftTemp = join(tempDir, "left");
  const rightTemp = join(tempDir, "right");

  try {
    const [leftContent, rightContent] = await Promise.all([
      readFile(file1),
      readFile(file2),
    ]);
    await Promise.all([
      writeFile(leftTemp, leftContent),
      writeFile(rightTemp, rightContent),
    ]);

    const diff = await gitDiffFiles(leftTemp, rightTemp, color);
    return formatSymlinkAwareDiff(diff, sides, [
      { from: leftTemp, to: file1 },
      { from: rightTemp, to: file2 },
    ]);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}
