/**
 * Shared side-by-side LOCAL vs. REMOTE diff parser and renderer.
 *
 * Used by both `rotunda sync` (TUI diff modal) and `rotunda diff` (CLI output).
 * Spatial contract:
 *   - LOCAL (this machine) always on the left
 *   - REMOTE (dotfiles repo) always on the right
 *
 * Pure and side-effect free: accepts unified diff text (or single-side file content)
 * and produces aligned, terminal-cell-width-bounded lines suitable for ConPTY and POSIX TTYs.
 */

import chalk from "chalk";
import type { FileChange } from "../core/types.js";

export type DiffViewMode = "side-by-side" | "unified";
export type DiffDirection = "push" | "pull" | "conflict";

export interface DiffSideCell {
  lineNumber: number;
  text: string;
}

export interface DiffRow {
  kind: "context" | "modified" | "local-only" | "remote-only" | "hunk" | "notice";
  local?: DiffSideCell;
  remote?: DiffSideCell;
  header?: string;
}

export interface ParsedDiffStats {
  localOnly: number;
  remoteOnly: number;
  modified: number;
}

export interface ParsedDiff {
  structured: boolean;
  isBinary: boolean;
  notices: string[];
  rows: DiffRow[];
  stats: ParsedDiffStats;
}

export interface IntralineSpan {
  text: string;
  changed: boolean;
}

export interface IntralineRange {
  start: number;
  end: number;
}

export interface IntralineResult {
  left: IntralineSpan[];
  right: IntralineSpan[];
}

export interface RenderSideBySideOptions {
  width: number;
  color: boolean;
  mode?: DiffViewMode;
  change?: Pick<FileChange, "action" | "side" | "localHash" | "repoHash">;
  resolvedAction?: string;
}

export interface SideBySideRenderResult {
  headerLines: string[];
  bodyLines: string[];
  totalBodyLines: number;
  effectiveMode: DiffViewMode;
}

/**
 * Width threshold for side-by-side rendering.
 * 79 matches `cols - 1` on a standard 80-column terminal (the TUI ConPTY safety margin),
 * ensuring 80-col terminals render side-by-side while narrower viewports (< 80 cols)
 * automatically fall back to the labeled unified view.
 */
export const MIN_SIDE_BY_SIDE_WIDTH = 79;

const GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, { granularity: "grapheme" });
// eslint-disable-next-line no-control-regex
const ANSI_CSI_RE = /\x1b\[[0-9;]*[A-Za-z]/g;
const EXTENDED_PICTOGRAPHIC_RE = /\p{Extended_Pictographic}/u;
const MARK_RE = /\p{Mark}/u;

function isZeroWidthCodePoint(cp: number): boolean {
  return (
    cp === 0x00ad ||
    (cp >= 0x200b && cp <= 0x200f) ||
    (cp >= 0x202a && cp <= 0x202e) ||
    (cp >= 0x2060 && cp <= 0x206f) ||
    (cp >= 0xfe00 && cp <= 0xfe0f) ||
    cp === 0xfeff
  );
}

function isZeroWidthGrapheme(grapheme: string): boolean {
  if (!grapheme) {
    return true;
  }
  for (const ch of grapheme) {
    const cp = ch.codePointAt(0);
    if (cp === undefined) {
      continue;
    }
    if (!isZeroWidthCodePoint(cp) && !MARK_RE.test(ch)) {
      return false;
    }
  }
  return true;
}

// ────────────────────────────────────────────────────────────
// Terminal sanitization & cell-width math
// ────────────────────────────────────────────────────────────

/**
 * Escape C0/C1 control characters in untrusted file-derived text so terminal
 * escape sequences (CSI/OSC/BEL/BS/etc.) render visibly instead of executing.
 * Caller handles `\t` and `\r` normalization before or alongside this helper.
 */
export function sanitizeTerminalText(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 0x1b) {
      out += "^[";
    } else if (code < 0x20) {
      out += "^" + String.fromCharCode(code + 64);
    } else if (code === 0x7f) {
      out += "^?";
    } else if (code >= 0x80 && code <= 0x9f) {
      out += "\\u" + code.toString(16).padStart(4, "0");
    } else {
      out += text[i];
    }
  }
  return out;
}

function isEastAsianWideCodePoint(cp: number): boolean {
  return (
    (cp >= 0x1100 && cp <= 0x115f) ||
    cp === 0x2329 ||
    cp === 0x232a ||
    (cp >= 0x2e80 && cp <= 0x303e) ||
    (cp >= 0x3040 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe19) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f1e6 && cp <= 0x1f1ff) ||
    (cp >= 0x1f300 && cp <= 0x1faff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  );
}

/** Terminal cell width of a single grapheme cluster (0, 1, or 2). */
export function graphemeCellWidth(grapheme: string): number {
  if (isZeroWidthGrapheme(grapheme)) {
    return 0;
  }
  if (
    grapheme.includes("\u20E3") ||
    grapheme.includes("\uFE0F") ||
    EXTENDED_PICTOGRAPHIC_RE.test(grapheme)
  ) {
    return grapheme.includes("\uFE0E") ? 1 : 2;
  }
  const cp = grapheme.codePointAt(0);
  if (cp === undefined) {
    return 0;
  }
  return isEastAsianWideCodePoint(cp) ? 2 : 1;
}

/** Compute terminal display width (in cells) of a string, ignoring CSI ANSI escapes. */
export function displayWidth(text: string): number {
  const plain = text.replace(ANSI_CSI_RE, "");
  let cells = 0;
  for (const { segment } of GRAPHEME_SEGMENTER.segment(plain)) {
    cells += graphemeCellWidth(segment);
  }
  return cells;
}

/**
 * Truncate a string (potentially containing CSI ANSI escape sequences) to at most
 * `maxCells` terminal cells without splitting grapheme clusters or surrogate pairs.
 */
export function truncateCells(text: string, maxCells: number): string {
  if (maxCells <= 0) {
    return "";
  }
  let out = "";
  let usedCells = 0;
  let i = 0;
  let sawAnsi = false;

  while (i < text.length) {
    const escIdx = text.indexOf("\x1b[", i);
    const plainEnd = escIdx === -1 ? text.length : escIdx;

    if (plainEnd > i) {
      const chunk = text.slice(i, plainEnd);
      for (const { segment } of GRAPHEME_SEGMENTER.segment(chunk)) {
        const w = graphemeCellWidth(segment);
        if (usedCells + w > maxCells) {
          return sawAnsi ? out + "\x1b[0m" : out;
        }
        out += segment;
        usedCells += w;
      }
      i = plainEnd;
    }

    if (escIdx !== -1 && i === escIdx) {
      let j = i + 2;
      while (j < text.length && !/[A-Za-z]/.test(text[j])) {
        j++;
      }
      if (j >= text.length) {
        break;
      }
      out += text.slice(i, j + 1);
      sawAnsi = true;
      i = j + 1;
    }
  }

  return sawAnsi ? out + "\x1b[0m" : out;
}

interface WrappedSegment {
  text: string;
  cells: number;
  startOffset: number;
  endOffset: number;
}

function wrapTextByCells(text: string, maxCells: number): WrappedSegment[] {
  const limit = Math.max(1, maxCells);
  if (text.length === 0) {
    return [{ text: "", cells: 0, startOffset: 0, endOffset: 0 }];
  }

  const segments: WrappedSegment[] = [];
  let curText = "";
  let curCells = 0;
  let curStart = 0;

  for (const { segment, index } of GRAPHEME_SEGMENTER.segment(text)) {
    const w = graphemeCellWidth(segment);
    if (curText.length > 0 && curCells + w > limit) {
      segments.push({
        text: curText,
        cells: curCells,
        startOffset: curStart,
        endOffset: index,
      });
      curText = segment;
      curCells = w;
      curStart = index;
    } else {
      curText += segment;
      curCells += w;
    }
  }

  segments.push({
    text: curText,
    cells: curCells,
    startOffset: curStart,
    endOffset: text.length,
  });

  return segments;
}

function fitTextToCells(text: string, targetCells: number): string {
  if (targetCells <= 0) {
    return "";
  }
  let out = "";
  let used = 0;
  for (const { segment } of GRAPHEME_SEGMENTER.segment(text)) {
    const w = graphemeCellWidth(segment);
    if (used + w > targetCells) {
      break;
    }
    out += segment;
    used += w;
  }
  return used < targetCells ? out + " ".repeat(targetCells - used) : out;
}

function normalizeDisplayLine(raw: string): string {
  const cleaned = raw.replace(/\r/g, "").replace(/\t/g, "    ");
  return sanitizeTerminalText(cleaned);
}

function visualizeWhitespaceLine(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === "\t") {
      out += "⇥   ";
    } else if (ch === "\r") {
      out += "␍";
    } else {
      out += ch;
    }
  }
  const trailingSpaces = out.match(/ +$/);
  if (trailingSpaces) {
    out = out.slice(0, out.length - trailingSpaces[0].length) + "·".repeat(trailingSpaces[0].length);
  }
  return sanitizeTerminalText(out);
}

// ────────────────────────────────────────────────────────────
// Direction resolution
// ────────────────────────────────────────────────────────────

export function resolveDiffDirection(
  change?: Pick<FileChange, "action" | "side">,
  resolvedAction?: string,
): DiffDirection {
  if (resolvedAction === "push" || resolvedAction === "keep-local" || resolvedAction === "delete-repo") {
    return "push";
  }
  if (resolvedAction === "pull" || resolvedAction === "keep-repo" || resolvedAction === "delete-local") {
    return "pull";
  }
  if (resolvedAction === "conflict") {
    return "conflict";
  }
  if (change?.action === "conflict" || change?.side === "both") {
    return "conflict";
  }
  if (change?.side === "repo") {
    return "pull";
  }
  return "push";
}

// ────────────────────────────────────────────────────────────
// Parsing
// ────────────────────────────────────────────────────────────

function computeDiffStats(rows: DiffRow[]): ParsedDiffStats {
  let localOnly = 0;
  let remoteOnly = 0;
  let modified = 0;
  for (const r of rows) {
    if (r.kind === "local-only") {
      localOnly++;
    } else if (r.kind === "remote-only") {
      remoteOnly++;
    } else if (r.kind === "modified") {
      modified++;
    }
  }
  return { localOnly, remoteOnly, modified };
}

export function buildSingleSideDiff(
  content: string,
  presentSide: "local" | "repo",
  options?: { isBinary?: boolean; notices?: string[] },
): ParsedDiff {
  const notices = (options?.notices ?? []).map((n) => normalizeDisplayLine(n));
  if (options?.isBinary) {
    const rows: DiffRow[] = [{ kind: "notice", header: "Binary file — content diff not shown" }];
    return {
      structured: true,
      isBinary: true,
      notices,
      rows,
      stats: computeDiffStats(rows),
    };
  }

  const rawLines = content.split("\n");
  // Drop a single trailing empty element produced by a final newline, unless file is empty.
  if (rawLines.length > 1 && rawLines[rawLines.length - 1] === "") {
    rawLines.pop();
  }

  const rows: DiffRow[] = [];
  if (rawLines.length === 1 && rawLines[0] === "") {
    rows.push({
      kind: "notice",
      header: presentSide === "local" ? "(empty file in LOCAL)" : "(empty file in REMOTE)",
    });
    return { structured: true, isBinary: false, notices, rows, stats: computeDiffStats(rows) };
  }

  for (let i = 0; i < rawLines.length; i++) {
    const cell: DiffSideCell = { lineNumber: i + 1, text: normalizeDisplayLine(rawLines[i]) };
    if (presentSide === "local") {
      rows.push({ kind: "local-only", local: cell });
    } else {
      rows.push({ kind: "remote-only", remote: cell });
    }
  }

  return { structured: true, isBinary: false, notices, rows, stats: computeDiffStats(rows) };
}

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/;
const SYMLINK_NOTE_RE = /^\s*\((?:local|repo|left|right) is symlink -> .*\)$/;

interface RawPendingLine {
  lineNumber: number;
  raw: string;
  noNewline: boolean;
}

/**
 * Parse unified diff text (from `renderContentDiff(repoFile, localFile)` or synthetic
 * single-side TUI strings) into structured LOCAL (left) vs REMOTE (right) rows.
 *
 * Defaults to `leftIs: "repo"` matching `renderContentDiff(repoFile, localFile)`
 * where `-` lines come from the repo (REMOTE) and `+` lines come from local (LOCAL).
 */
export function parseUnifiedDiff(
  rawDiff: string,
  options?: { leftIs?: "repo" | "local" },
): ParsedDiff {
  const leftIs = options?.leftIs ?? "repo";
  const rawLines = rawDiff.split("\n");

  const firstRaw = (rawLines[0] ?? "").replace(/\r$/, "");
  if (
    firstRaw === "+++ local (new file)" ||
    firstRaw === "+++ repo (new file)" ||
    firstRaw === "--- local (deleted)" ||
    firstRaw === "--- repo (deleted)"
  ) {
    const presentSide: "local" | "repo" =
      firstRaw === "+++ local (new file)" || firstRaw === "--- repo (deleted)"
        ? "local"
        : "repo";
    const stripped = rawLines
      .slice(1)
      .map((line) => (line.startsWith("+ ") || line.startsWith("- ") ? line.slice(2) : line))
      .join("\n");
    return buildSingleSideDiff(stripped, presentSide);
  }

  const notices: string[] = [];
  const rows: DiffRow[] = [];
  let isBinary = false;
  let sawHunk = false;

  let oldLine = 0;
  let newLine = 0;
  let pendingMinus: RawPendingLine[] = [];
  let pendingPlus: RawPendingLine[] = [];
  let lastSideAdded: "minus" | "plus" | "context" | null = null;

  const flushPending = (): void => {
    if (pendingMinus.length === 0 && pendingPlus.length === 0) {
      return;
    }
    const localItems = leftIs === "repo" ? pendingPlus : pendingMinus;
    const remoteItems = leftIs === "repo" ? pendingMinus : pendingPlus;
    const count = Math.max(localItems.length, remoteItems.length);

    for (let i = 0; i < count; i++) {
      const l = localItems[i];
      const r = remoteItems[i];
      if (l && r) {
        let localText = normalizeDisplayLine(l.raw);
        let remoteText = normalizeDisplayLine(r.raw);
        if (localText.trimEnd() === remoteText.trimEnd() && l.raw !== r.raw) {
          localText = visualizeWhitespaceLine(l.raw);
          remoteText = visualizeWhitespaceLine(r.raw);
        }
        rows.push({
          kind: "modified",
          local: { lineNumber: l.lineNumber, text: localText },
          remote: { lineNumber: r.lineNumber, text: remoteText },
        });
        if (l.noNewline && r.noNewline) {
          rows.push({
            kind: "notice",
            header: "No trailing newline in LOCAL or REMOTE",
          });
        } else if (l.noNewline !== r.noNewline) {
          rows.push({
            kind: "notice",
            header: l.noNewline
              ? "No trailing newline in LOCAL (REMOTE has trailing newline)"
              : "No trailing newline in REMOTE (LOCAL has trailing newline)",
          });
        }
      } else if (l) {
        rows.push({
          kind: "local-only",
          local: { lineNumber: l.lineNumber, text: normalizeDisplayLine(l.raw) },
        });
        if (l.noNewline) {
          rows.push({ kind: "notice", header: "No trailing newline in LOCAL" });
        }
      } else if (r) {
        rows.push({
          kind: "remote-only",
          remote: { lineNumber: r.lineNumber, text: normalizeDisplayLine(r.raw) },
        });
        if (r.noNewline) {
          rows.push({ kind: "notice", header: "No trailing newline in REMOTE" });
        }
      }
    }

    pendingMinus = [];
    pendingPlus = [];
  };

  for (let i = 0; i < rawLines.length; i++) {
    const rawLine = rawLines[i];
    const lineNoCr = rawLine.replace(/\r$/, "");

    if (!sawHunk) {
      if (lineNoCr.startsWith("# ") || SYMLINK_NOTE_RE.test(lineNoCr)) {
        notices.push(normalizeDisplayLine(lineNoCr.trim()));
        continue;
      }
      if (
        lineNoCr.startsWith("Binary files ") ||
        lineNoCr.startsWith("GIT binary patch")
      ) {
        isBinary = true;
        continue;
      }
      if (
        lineNoCr.startsWith("diff --git ") ||
        lineNoCr.startsWith("index ") ||
        lineNoCr.startsWith("--- ") ||
        lineNoCr.startsWith("+++ ") ||
        lineNoCr.startsWith("old mode ") ||
        lineNoCr.startsWith("new mode ") ||
        lineNoCr.startsWith("new file mode ") ||
        lineNoCr.startsWith("deleted file mode ")
      ) {
        continue;
      }
    }

    const hunkMatch = HUNK_HEADER_RE.exec(lineNoCr);
    if (hunkMatch) {
      flushPending();
      sawHunk = true;
      lastSideAdded = null;
      oldLine = Number.parseInt(hunkMatch[1], 10);
      const oldCount = hunkMatch[2] ? Number.parseInt(hunkMatch[2], 10) : 1;
      newLine = Number.parseInt(hunkMatch[3], 10);
      const newCount = hunkMatch[4] ? Number.parseInt(hunkMatch[4], 10) : 1;
      const tail = sanitizeTerminalText(hunkMatch[5].trim());

      const localStart = leftIs === "repo" ? newLine : oldLine;
      const localCount = leftIs === "repo" ? newCount : oldCount;
      const remoteStart = leftIs === "repo" ? oldLine : newLine;
      const remoteCount = leftIs === "repo" ? oldCount : newCount;

      const localRange = formatLineRange(localStart, localCount);
      const remoteRange = formatLineRange(remoteStart, remoteCount);
      const header = tail
        ? `@@ LOCAL ${localRange}  ↔  REMOTE ${remoteRange} @@ ${tail}`
        : `@@ LOCAL ${localRange}  ↔  REMOTE ${remoteRange} @@`;
      rows.push({ kind: "hunk", header });
      continue;
    }

    if (!sawHunk) {
      continue;
    }

    if (lineNoCr.startsWith("\\ No newline at end of file")) {
      if (lastSideAdded === "minus" && pendingMinus.length > 0) {
        pendingMinus[pendingMinus.length - 1].noNewline = true;
      } else if (lastSideAdded === "plus" && pendingPlus.length > 0) {
        pendingPlus[pendingPlus.length - 1].noNewline = true;
      } else if (lastSideAdded === "context") {
        rows.push({ kind: "notice", header: "No trailing newline at end of file" });
      }
      continue;
    }

    if (rawLine.startsWith("-")) {
      pendingMinus.push({ lineNumber: oldLine++, raw: rawLine.slice(1), noNewline: false });
      lastSideAdded = "minus";
    } else if (rawLine.startsWith("+")) {
      pendingPlus.push({ lineNumber: newLine++, raw: rawLine.slice(1), noNewline: false });
      lastSideAdded = "plus";
    } else if (rawLine.startsWith(" ")) {
      flushPending();
      const text = normalizeDisplayLine(rawLine.slice(1));
      const localNum = leftIs === "repo" ? newLine : oldLine;
      const remoteNum = leftIs === "repo" ? oldLine : newLine;
      oldLine++;
      newLine++;
      rows.push({
        kind: "context",
        local: { lineNumber: localNum, text },
        remote: { lineNumber: remoteNum, text },
      });
      lastSideAdded = "context";
    } else if (rawLine === "" && i === rawLines.length - 1) {
      // Trailing newline from split("\n")
      continue;
    } else if (lineNoCr.startsWith("diff --git ")) {
      flushPending();
      sawHunk = false;
      lastSideAdded = null;
    }
  }

  flushPending();

  if (isBinary) {
    const binaryRows: DiffRow[] = [{ kind: "notice", header: "Binary files differ — content diff not shown" }];
    return {
      structured: true,
      isBinary: true,
      notices,
      rows: binaryRows,
      stats: computeDiffStats(binaryRows),
    };
  }

  if (!sawHunk) {
    if (
      rawDiff.trim() === "" ||
      (notices.length > 0 && rawLines.every((l) => l.trim() === "" || l.startsWith("# ") || SYMLINK_NOTE_RE.test(l)))
    ) {
      const noticeRows: DiffRow[] = [{ kind: "notice", header: "No content differences" }];
      return {
        structured: true,
        isBinary: false,
        notices,
        rows: noticeRows,
        stats: computeDiffStats(noticeRows),
      };
    }
    const fallbackRows: DiffRow[] = rawLines.map((l) => ({
      kind: "notice",
      header: normalizeDisplayLine(l),
    }));
    return {
      structured: false,
      isBinary: false,
      notices: [],
      rows: fallbackRows,
      stats: computeDiffStats(fallbackRows),
    };
  }

  return {
    structured: true,
    isBinary: false,
    notices,
    rows,
    stats: computeDiffStats(rows),
  };
}

function formatLineRange(start: number, count: number): string {
  if (count <= 0) {
    return `L${start}`;
  }
  if (count === 1) {
    return `L${start}`;
  }
  return `L${start}–${start + count - 1}`;
}

// ────────────────────────────────────────────────────────────
// Intraline highlight spans (common prefix / suffix)
// ────────────────────────────────────────────────────────────

function computeIntralineRanges(
  localText: string,
  remoteText: string,
): { left?: IntralineRange; right?: IntralineRange } {
  if (localText === remoteText) {
    return {};
  }

  // Compute common prefix/suffix on grapheme clusters so ANSI styling never splits
  // surrogate pairs (e.g. 😀 vs 😁) or combining sequences.
  const localSegs = Array.from(GRAPHEME_SEGMENTER.segment(localText));
  const remoteSegs = Array.from(GRAPHEME_SEGMENTER.segment(remoteText));

  const maxPrefix = Math.min(localSegs.length, remoteSegs.length);
  let prefix = 0;
  while (prefix < maxPrefix && localSegs[prefix].segment === remoteSegs[prefix].segment) {
    prefix++;
  }

  let localEndIdx = localSegs.length;
  let remoteEndIdx = remoteSegs.length;
  while (
    localEndIdx > prefix &&
    remoteEndIdx > prefix &&
    localSegs[localEndIdx - 1].segment === remoteSegs[remoteEndIdx - 1].segment
  ) {
    localEndIdx--;
    remoteEndIdx--;
  }

  const localStart = prefix < localSegs.length ? localSegs[prefix].index : localText.length;
  const localEnd = localEndIdx < localSegs.length ? localSegs[localEndIdx].index : localText.length;
  const remoteStart = prefix < remoteSegs.length ? remoteSegs[prefix].index : remoteText.length;
  const remoteEnd = remoteEndIdx < remoteSegs.length ? remoteSegs[remoteEndIdx].index : remoteText.length;

  // Only highlight intraline spans when the lines actually share meaningful context.
  const shared = prefix + (localSegs.length - localEndIdx);
  const longest = Math.max(localSegs.length, remoteSegs.length, 1);
  if (shared < 2 || shared / longest < 0.2) {
    return {};
  }

  const result: { left?: IntralineRange; right?: IntralineRange } = {};
  if (localEnd > localStart) {
    result.left = { start: localStart, end: localEnd };
  }
  if (remoteEnd > remoteStart) {
    result.right = { start: remoteStart, end: remoteEnd };
  }
  return result;
}

function sliceToSpans(text: string, range?: IntralineRange): IntralineSpan[] {
  if (!range) {
    return text.length > 0 ? [{ text, changed: false }] : [];
  }
  const spans: IntralineSpan[] = [];
  if (range.start > 0) {
    spans.push({ text: text.slice(0, range.start), changed: false });
  }
  if (range.end > range.start) {
    spans.push({ text: text.slice(range.start, range.end), changed: true });
  }
  if (range.end < text.length) {
    spans.push({ text: text.slice(range.end), changed: false });
  }
  return spans;
}

export function computeIntralineSpans(localText: string, remoteText: string): IntralineResult {
  const ranges = computeIntralineRanges(localText, remoteText);
  return {
    left: sliceToSpans(localText, ranges.left),
    right: sliceToSpans(remoteText, ranges.right),
  };
}

// ────────────────────────────────────────────────────────────
// Column headers & layout cache
// ────────────────────────────────────────────────────────────

interface HeaderSpec {
  leftLabel: string;
  rightLabel: string;
  centerSymbol: string;
  leftColor: (s: string) => string;
  rightColor: (s: string) => string;
  centerColor: (s: string) => string;
}

function columnHeaders(
  direction: DiffDirection,
  change?: Pick<FileChange, "action" | "side" | "localHash" | "repoHash">,
  resolvedAction?: string,
): { leftLabel: string; rightLabel: string; centerSymbol: string } {
  const centerSymbol = direction === "push" ? "→" : direction === "pull" ? "←" : "≠";

  // Delete-vs-modify conflicts carry one missing hash and one surviving hash.
  if (change?.action === "conflict") {
    const localMissing = !change.localHash && Boolean(change.repoHash);
    const remoteMissing = Boolean(change.localHash) && !change.repoHash;
    if (localMissing) {
      if (resolvedAction === "keep-repo" || resolvedAction === "pull") {
        return { leftLabel: "LOCAL (restore)", rightLabel: "REMOTE (modified)", centerSymbol };
      }
      if (resolvedAction === "delete-repo") {
        return { leftLabel: "LOCAL (deleted)", rightLabel: "REMOTE (will delete)", centerSymbol };
      }
      return { leftLabel: "LOCAL (deleted)", rightLabel: "REMOTE (modified)", centerSymbol };
    }
    if (remoteMissing) {
      if (resolvedAction === "keep-local" || resolvedAction === "push") {
        return { leftLabel: "LOCAL (modified)", rightLabel: "REMOTE (restore)", centerSymbol };
      }
      if (resolvedAction === "delete-local") {
        return { leftLabel: "LOCAL (will delete)", rightLabel: "REMOTE (deleted)", centerSymbol };
      }
      return { leftLabel: "LOCAL (modified)", rightLabel: "REMOTE (deleted)", centerSymbol };
    }
  }

  if (resolvedAction === "keep-local") {
    return { leftLabel: "LOCAL (keep)", rightLabel: "REMOTE (overwrite)", centerSymbol };
  }
  if (resolvedAction === "keep-repo") {
    return { leftLabel: "LOCAL (overwrite)", rightLabel: "REMOTE (keep)", centerSymbol };
  }
  if (resolvedAction === "delete-repo") {
    const localDeleted =
      (change?.action === "deleted" && change.side === "local") ||
      (change?.action === "conflict" && !change.localHash);
    return {
      leftLabel: localDeleted ? "LOCAL (deleted)" : "LOCAL (exists)",
      rightLabel: "REMOTE (will delete)",
      centerSymbol: "×",
    };
  }
  if (resolvedAction === "delete-local") {
    const remoteDeleted =
      (change?.action === "deleted" && change.side === "repo") ||
      (change?.action === "conflict" && !change.repoHash);
    return {
      leftLabel: "LOCAL (will delete)",
      rightLabel: remoteDeleted ? "REMOTE (deleted)" : "REMOTE (exists)",
      centerSymbol: "×",
    };
  }

  if (change?.action === "added" && change.side === "local") {
    return { leftLabel: "LOCAL (new file)", rightLabel: "REMOTE (missing)", centerSymbol };
  }
  if (change?.action === "added" && change.side === "repo") {
    return { leftLabel: "LOCAL (missing)", rightLabel: "REMOTE (new file)", centerSymbol };
  }
  if (change?.action === "deleted" && change.side === "local") {
    return direction === "pull"
      ? { leftLabel: "LOCAL (restore)", rightLabel: "REMOTE (exists)", centerSymbol }
      : { leftLabel: "LOCAL (deleted)", rightLabel: "REMOTE (exists)", centerSymbol };
  }
  if (change?.action === "deleted" && change.side === "repo") {
    return direction === "push"
      ? { leftLabel: "LOCAL (exists)", rightLabel: "REMOTE (restore)", centerSymbol }
      : { leftLabel: "LOCAL (exists)", rightLabel: "REMOTE (deleted)", centerSymbol };
  }

  if (direction === "push") {
    return { leftLabel: "LOCAL (changed)", rightLabel: "REMOTE (repo)", centerSymbol };
  }
  if (direction === "pull") {
    return { leftLabel: "LOCAL", rightLabel: "REMOTE (changed)", centerSymbol };
  }
  return { leftLabel: "LOCAL (changed)", rightLabel: "REMOTE (changed)", centerSymbol };
}

function buildHeaderSpec(
  direction: DiffDirection,
  change?: Pick<FileChange, "action" | "side" | "localHash" | "repoHash">,
  resolvedAction?: string,
): HeaderSpec {
  const { leftLabel, rightLabel, centerSymbol } = columnHeaders(direction, change, resolvedAction);
  const leftColor =
    direction === "push"
      ? chalk.bold.green
      : direction === "pull"
        ? chalk.bold.dim
        : chalk.bold.cyan;
  const rightColor =
    direction === "pull"
      ? chalk.bold.green
      : direction === "push"
        ? chalk.bold.dim
        : chalk.bold.yellow;
  const centerColor =
    direction === "conflict" ? chalk.bold.magenta : chalk.bold.cyan;

  return { leftLabel, rightLabel, centerSymbol, leftColor, rightColor, centerColor };
}

function maxLineNumber(rows: DiffRow[]): number {
  let max = 0;
  for (const r of rows) {
    if (r.local?.lineNumber && r.local.lineNumber > max) {
      max = r.local.lineNumber;
    }
    if (r.remote?.lineNumber && r.remote.lineNumber > max) {
      max = r.remote.lineNumber;
    }
  }
  return max;
}

type SideTone = "context" | "added" | "removed" | "conflict-local" | "conflict-remote" | "empty";

type LayoutBodyItem =
  | { kind: "notice"; text: string }
  | { kind: "hunk"; text: string }
  | {
      kind: "sbs-line";
      leftLineNo: string;
      leftMarker: string;
      leftSeg: WrappedSegment;
      leftTone: SideTone;
      leftSpan?: IntralineRange;
      rightLineNo: string;
      rightMarker: string;
      rightSeg: WrappedSegment;
      rightTone: SideTone;
      rightSpan?: IntralineRange;
      gutterGlyph: string;
      gutterTone: "dim" | "push" | "pull" | "conflict" | "delete";
    }
  | {
      kind: "unified-line";
      prefix: string;
      text: string;
      tone: SideTone;
    };

interface CachedLayout {
  effectiveMode: DiffViewMode;
  width: number;
  leftPaneWidth: number;
  rightPaneWidth: number;
  numWidth: number;
  leftContentWidth: number;
  rightContentWidth: number;
  headerSpec: HeaderSpec;
  bodyItems: LayoutBodyItem[];
}

const LAYOUT_CACHE = new WeakMap<ParsedDiff, Map<string, CachedLayout>>();
const MAX_CACHED_LAYOUTS_PER_DIFF = 16;

function layoutCacheKey(
  width: number,
  effectiveMode: DiffViewMode,
  direction: DiffDirection,
  change?: Pick<FileChange, "action" | "side" | "localHash" | "repoHash">,
  resolvedAction?: string,
): string {
  const lh = change?.localHash ? "1" : "0";
  const rh = change?.repoHash ? "1" : "0";
  return `${width}|${effectiveMode}|${direction}|${change?.action ?? ""}|${change?.side ?? ""}|${lh}${rh}|${resolvedAction ?? ""}`;
}

function getOrBuildLayout(parsed: ParsedDiff, options: RenderSideBySideOptions): CachedLayout {
  const width = Math.max(20, Math.floor(options.width));
  const requestedMode = options.mode ?? "side-by-side";
  const effectiveMode: DiffViewMode =
    requestedMode === "side-by-side" && width >= MIN_SIDE_BY_SIDE_WIDTH
      ? "side-by-side"
      : "unified";
  const direction = resolveDiffDirection(options.change, options.resolvedAction);
  const key = layoutCacheKey(width, effectiveMode, direction, options.change, options.resolvedAction);

  let perDiff = LAYOUT_CACHE.get(parsed);
  if (perDiff) {
    const hit = perDiff.get(key);
    if (hit) {
      return hit;
    }
  }

  const built =
    effectiveMode === "side-by-side"
      ? buildSideBySideLayout(parsed, width, direction, options.change, options.resolvedAction)
      : buildUnifiedLayout(parsed, width, direction, options.change, options.resolvedAction);

  if (!perDiff) {
    perDiff = new Map();
    LAYOUT_CACHE.set(parsed, perDiff);
  } else if (perDiff.size >= MAX_CACHED_LAYOUTS_PER_DIFF) {
    const oldestKey = perDiff.keys().next().value;
    if (oldestKey !== undefined) {
      perDiff.delete(oldestKey);
    }
  }
  perDiff.set(key, built);
  return built;
}

function buildSideBySideLayout(
  parsed: ParsedDiff,
  width: number,
  direction: DiffDirection,
  change?: Pick<FileChange, "action" | "side" | "localHash" | "repoHash">,
  resolvedAction?: string,
): CachedLayout {
  const gutterWidth = 3; // " │ " / " → " / " ← " / " ≠ "
  const leftPaneWidth = Math.floor((width - gutterWidth) / 2);
  const rightPaneWidth = width - gutterWidth - leftPaneWidth;
  const numWidth = Math.max(3, String(maxLineNumber(parsed.rows)).length);
  // Pane format: "<num> <marker> <content>" => numWidth + 3 overhead chars
  const leftContentWidth = Math.max(1, leftPaneWidth - numWidth - 3);
  const rightContentWidth = Math.max(1, rightPaneWidth - numWidth - 3);
  const headerSpec = buildHeaderSpec(direction, change, resolvedAction);

  const bodyItems: LayoutBodyItem[] = [];

  for (const notice of parsed.notices) {
    for (const seg of wrapTextByCells(notice, width)) {
      bodyItems.push({ kind: "notice", text: seg.text });
    }
  }

  for (const row of parsed.rows) {
    if (row.kind === "notice") {
      for (const seg of wrapTextByCells(row.header ?? "", width)) {
        bodyItems.push({ kind: "notice", text: seg.text });
      }
      continue;
    }
    if (row.kind === "hunk") {
      bodyItems.push({ kind: "hunk", text: truncateCells(row.header ?? "", width) });
      continue;
    }

    const localText = row.local?.text ?? "";
    const remoteText = row.remote?.text ?? "";
    const intraline =
      row.kind === "modified" ? computeIntralineRanges(localText, remoteText) : {};

    const leftSegs = row.local
      ? wrapTextByCells(localText, leftContentWidth)
      : [{ text: "·", cells: 1, startOffset: 0, endOffset: 0 }];
    const rightSegs = row.remote
      ? wrapTextByCells(remoteText, rightContentWidth)
      : [{ text: "·", cells: 1, startOffset: 0, endOffset: 0 }];
    const lineCount = Math.max(leftSegs.length, rightSegs.length);

    const { leftMarker, rightMarker, leftTone, rightTone, gutterGlyph, gutterTone } =
      classifyRowVisuals(row.kind, direction);

    for (let i = 0; i < lineCount; i++) {
      const hasLocalSeg = row.local !== undefined && i < leftSegs.length;
      const hasRemoteSeg = row.remote !== undefined && i < rightSegs.length;
      const leftSeg: WrappedSegment = hasLocalSeg
        ? leftSegs[i]
        : i === 0 && !row.local
          ? leftSegs[0]
          : { text: "", cells: 0, startOffset: 0, endOffset: 0 };
      const rightSeg: WrappedSegment = hasRemoteSeg
        ? rightSegs[i]
        : i === 0 && !row.remote
          ? rightSegs[0]
          : { text: "", cells: 0, startOffset: 0, endOffset: 0 };

      const leftLineNo =
        i === 0 && row.local
          ? String(row.local.lineNumber).padStart(numWidth, " ")
          : " ".repeat(numWidth);
      const rightLineNo =
        i === 0 && row.remote
          ? String(row.remote.lineNumber).padStart(numWidth, " ")
          : " ".repeat(numWidth);

      bodyItems.push({
        kind: "sbs-line",
        leftLineNo,
        leftMarker: i === 0 ? leftMarker : (hasLocalSeg ? "↳" : " "),
        leftSeg,
        leftTone: hasLocalSeg ? leftTone : "empty",
        leftSpan: hasLocalSeg ? intraline.left : undefined,
        rightLineNo,
        rightMarker: i === 0 ? rightMarker : (hasRemoteSeg ? "↳" : " "),
        rightSeg,
        rightTone: hasRemoteSeg ? rightTone : "empty",
        rightSpan: hasRemoteSeg ? intraline.right : undefined,
        gutterGlyph: i === 0 ? gutterGlyph : "│",
        gutterTone: i === 0 ? gutterTone : "dim",
      });
    }
  }

  return {
    effectiveMode: "side-by-side",
    width,
    leftPaneWidth,
    rightPaneWidth,
    numWidth,
    leftContentWidth,
    rightContentWidth,
    headerSpec,
    bodyItems,
  };
}

function buildUnifiedLayout(
  parsed: ParsedDiff,
  width: number,
  direction: DiffDirection,
  change?: Pick<FileChange, "action" | "side" | "localHash" | "repoHash">,
  resolvedAction?: string,
): CachedLayout {
  const numWidth = Math.max(3, String(maxLineNumber(parsed.rows)).length);
  const headerSpec = buildHeaderSpec(direction, change, resolvedAction);
  const bodyItems: LayoutBodyItem[] = [];

  for (const notice of parsed.notices) {
    for (const seg of wrapTextByCells(notice, width)) {
      bodyItems.push({ kind: "notice", text: seg.text });
    }
  }

  const pushWrapped = (prefix: string, text: string, tone: SideTone): void => {
    const prefixCells = displayWidth(prefix);
    const contentWidth = Math.max(1, width - prefixCells);
    const segs = wrapTextByCells(text, contentWidth);
    const contPrefix = " ".repeat(Math.max(0, prefixCells - 2)) + "↳ ";
    for (let i = 0; i < segs.length; i++) {
      bodyItems.push({
        kind: "unified-line",
        prefix: i === 0 ? prefix : contPrefix,
        text: segs[i].text,
        tone,
      });
    }
  };

  for (const row of parsed.rows) {
    if (row.kind === "notice") {
      for (const seg of wrapTextByCells(row.header ?? "", width)) {
        bodyItems.push({ kind: "notice", text: seg.text });
      }
      continue;
    }
    if (row.kind === "hunk") {
      bodyItems.push({ kind: "hunk", text: truncateCells(row.header ?? "", width) });
      continue;
    }
    if (row.kind === "context" && row.local) {
      const prefix = `       ${String(row.local.lineNumber).padStart(numWidth, " ")}   `;
      pushWrapped(prefix, row.local.text, "context");
      continue;
    }

    const { leftMarker, rightMarker, leftTone, rightTone } = classifyRowVisuals(row.kind, direction);

    if (row.remote) {
      const prefix = `REMOTE ${String(row.remote.lineNumber).padStart(numWidth, " ")} ${rightMarker} `;
      pushWrapped(prefix, row.remote.text, rightTone);
    }
    if (row.local) {
      const prefix = `LOCAL  ${String(row.local.lineNumber).padStart(numWidth, " ")} ${leftMarker} `;
      pushWrapped(prefix, row.local.text, leftTone);
    }
  }

  return {
    effectiveMode: "unified",
    width,
    leftPaneWidth: width,
    rightPaneWidth: 0,
    numWidth,
    leftContentWidth: width,
    rightContentWidth: 0,
    headerSpec,
    bodyItems,
  };
}

function classifyRowVisuals(
  kind: DiffRow["kind"],
  direction: DiffDirection,
): {
  leftMarker: string;
  rightMarker: string;
  leftTone: SideTone;
  rightTone: SideTone;
  gutterGlyph: string;
  gutterTone: "dim" | "push" | "pull" | "conflict" | "delete";
} {
  if (kind === "context") {
    return {
      leftMarker: " ",
      rightMarker: " ",
      leftTone: "context",
      rightTone: "context",
      gutterGlyph: "│",
      gutterTone: "dim",
    };
  }

  if (kind === "modified") {
    if (direction === "push") {
      return {
        leftMarker: "+",
        rightMarker: "-",
        leftTone: "added",
        rightTone: "removed",
        gutterGlyph: "→",
        gutterTone: "push",
      };
    }
    if (direction === "pull") {
      return {
        leftMarker: "-",
        rightMarker: "+",
        leftTone: "removed",
        rightTone: "added",
        gutterGlyph: "←",
        gutterTone: "pull",
      };
    }
    return {
      leftMarker: "~",
      rightMarker: "~",
      leftTone: "conflict-local",
      rightTone: "conflict-remote",
      gutterGlyph: "≠",
      gutterTone: "conflict",
    };
  }

  if (kind === "local-only") {
    if (direction === "push") {
      return {
        leftMarker: "+",
        rightMarker: " ",
        leftTone: "added",
        rightTone: "empty",
        gutterGlyph: "→",
        gutterTone: "push",
      };
    }
    if (direction === "pull") {
      return {
        leftMarker: "-",
        rightMarker: " ",
        leftTone: "removed",
        rightTone: "empty",
        gutterGlyph: "×",
        gutterTone: "delete",
      };
    }
    return {
      leftMarker: "+",
      rightMarker: " ",
      leftTone: "conflict-local",
      rightTone: "empty",
      gutterGlyph: "◀",
      gutterTone: "conflict",
    };
  }

  // remote-only
  if (direction === "pull") {
    return {
      leftMarker: " ",
      rightMarker: "+",
      leftTone: "empty",
      rightTone: "added",
      gutterGlyph: "←",
      gutterTone: "pull",
    };
  }
  if (direction === "push") {
    return {
      leftMarker: " ",
      rightMarker: "-",
      leftTone: "empty",
      rightTone: "removed",
      gutterGlyph: "×",
      gutterTone: "delete",
    };
  }
  return {
    leftMarker: " ",
    rightMarker: "+",
    leftTone: "empty",
    rightTone: "conflict-remote",
    gutterGlyph: "▶",
    gutterTone: "conflict",
  };
}

// ────────────────────────────────────────────────────────────
// Styling & Windowed Rendering
// ────────────────────────────────────────────────────────────

function renderHeaderLines(layout: CachedLayout, color: boolean): string[] {
  const { headerSpec } = layout;
  if (layout.effectiveMode === "side-by-side") {
    const leftHeader = fitTextToCells(headerSpec.leftLabel, layout.leftPaneWidth);
    const rightHeader = fitTextToCells(headerSpec.rightLabel, layout.rightPaneWidth);
    const styledLeft = color ? headerSpec.leftColor(leftHeader) : leftHeader;
    const styledCenter = color
      ? headerSpec.centerColor(` ${headerSpec.centerSymbol} `)
      : ` ${headerSpec.centerSymbol} `;
    const styledRight = color ? headerSpec.rightColor(rightHeader) : rightHeader;
    const rule = `${"─".repeat(layout.leftPaneWidth)}─┼─${"─".repeat(layout.rightPaneWidth)}`;
    return [
      `${styledLeft}${styledCenter}${styledRight}`,
      color ? chalk.dim(rule) : rule,
    ];
  }

  const label = truncateCells(
    `${headerSpec.leftLabel}  ${headerSpec.centerSymbol}  ${headerSpec.rightLabel}`,
    layout.width,
  );
  const rule = "─".repeat(layout.width);
  return [
    color ? chalk.bold(label) : label,
    color ? chalk.dim(rule) : rule,
  ];
}

function renderStyledSegment(
  seg: WrappedSegment,
  contentWidth: number,
  tone: SideTone,
  span: IntralineRange | undefined,
  color: boolean,
): string {
  const padSpaces = seg.cells < contentWidth ? " ".repeat(contentWidth - seg.cells) : "";

  if (!color) {
    return seg.text + padSpaces;
  }

  const baseFn = toneBaseColor(tone);
  const hiFn = toneHighlightColor(tone);

  if (!span || !hiFn || seg.text.length === 0) {
    return baseFn(seg.text + padSpaces);
  }

  const relStart = Math.max(0, span.start - seg.startOffset);
  const relEnd = Math.min(seg.text.length, span.end - seg.startOffset);
  if (relEnd <= relStart) {
    return baseFn(seg.text + padSpaces);
  }

  const before = seg.text.slice(0, relStart);
  const mid = seg.text.slice(relStart, relEnd);
  const after = seg.text.slice(relEnd);
  return baseFn(before) + hiFn(mid) + baseFn(after + padSpaces);
}

function toneBaseColor(tone: SideTone): (s: string) => string {
  switch (tone) {
    case "added":
      return chalk.green;
    case "removed":
      return chalk.red;
    case "conflict-local":
      return chalk.cyan;
    case "conflict-remote":
      return chalk.yellow;
    case "empty":
      return chalk.dim;
    case "context":
    default:
      return (s) => s;
  }
}

function toneHighlightColor(tone: SideTone): ((s: string) => string) | undefined {
  switch (tone) {
    case "added":
      return chalk.bold.bgGreen.black;
    case "removed":
      return chalk.bold.bgRed.white;
    case "conflict-local":
      return chalk.bold.bgCyan.black;
    case "conflict-remote":
      return chalk.bold.bgYellow.black;
    default:
      return undefined;
  }
}

function styleGutter(glyph: string, tone: "dim" | "push" | "pull" | "conflict" | "delete", color: boolean): string {
  const raw = ` ${glyph} `;
  if (!color) {
    return raw;
  }
  switch (tone) {
    case "push":
    case "pull":
      return chalk.cyan(raw);
    case "conflict":
      return chalk.magenta(raw);
    case "delete":
      return chalk.red(raw);
    case "dim":
    default:
      return chalk.dim(raw);
  }
}

function renderBodyItem(item: LayoutBodyItem, layout: CachedLayout, color: boolean): string {
  if (item.kind === "notice") {
    return color ? chalk.yellow(item.text) : item.text;
  }
  if (item.kind === "hunk") {
    return color ? chalk.cyan(item.text) : item.text;
  }
  if (item.kind === "unified-line") {
    const line = `${item.prefix}${item.text}`;
    return color ? toneBaseColor(item.tone)(line) : line;
  }

  const leftNum = color ? chalk.dim(item.leftLineNo) : item.leftLineNo;
  const rightNum = color ? chalk.dim(item.rightLineNo) : item.rightLineNo;
  const leftMark = color ? toneBaseColor(item.leftTone)(item.leftMarker) : item.leftMarker;
  const rightMark = color ? toneBaseColor(item.rightTone)(item.rightMarker) : item.rightMarker;
  const leftBody = renderStyledSegment(
    item.leftSeg,
    layout.leftContentWidth,
    item.leftTone,
    item.leftSpan,
    color,
  );
  const rightBody = renderStyledSegment(
    item.rightSeg,
    layout.rightContentWidth,
    item.rightTone,
    item.rightSpan,
    color,
  );
  const gutter = styleGutter(item.gutterGlyph, item.gutterTone, color);

  return `${leftNum} ${leftMark} ${leftBody}${gutter}${rightNum} ${rightMark} ${rightBody}`;
}

/**
 * Return the total scrollable body line count for a parsed diff at the given
 * viewport options. Cached per ParsedDiff instance so scroll clamping is O(1).
 */
export function getSideBySideBodyCount(
  parsed: ParsedDiff,
  options: RenderSideBySideOptions,
): number {
  return getOrBuildLayout(parsed, options).bodyItems.length;
}

/**
 * Render only a visible viewport window `[start, start + count)` of body lines
 * plus the pinned column headers. Reuses the cached wrap layout so scrolling
 * multi-megabyte diffs styles only the ~20–40 lines visible on screen.
 */
export function renderSideBySideWindow(
  parsed: ParsedDiff,
  options: RenderSideBySideOptions,
  start: number,
  count: number,
): SideBySideRenderResult {
  const layout = getOrBuildLayout(parsed, options);
  const totalBodyLines = layout.bodyItems.length;
  const safeStart = Math.max(0, Math.min(start, totalBodyLines));
  const safeEnd = Math.min(totalBodyLines, safeStart + Math.max(0, count));

  const headerLines = renderHeaderLines(layout, options.color);
  const bodyLines: string[] = [];
  for (let i = safeStart; i < safeEnd; i++) {
    bodyLines.push(renderBodyItem(layout.bodyItems[i], layout, options.color));
  }

  return {
    headerLines,
    bodyLines,
    totalBodyLines,
    effectiveMode: layout.effectiveMode,
  };
}

/**
 * Render a parsed diff into separate pinned header lines and scrollable body lines.
 */
export function renderSideBySideParts(
  parsed: ParsedDiff,
  options: RenderSideBySideOptions,
): SideBySideRenderResult {
  const layout = getOrBuildLayout(parsed, options);
  return renderSideBySideWindow(parsed, options, 0, layout.bodyItems.length);
}

/**
 * Render a parsed diff as a complete array of lines (headers + body), suitable for CLI output.
 */
export function renderSideBySideDiff(
  parsed: ParsedDiff,
  options: RenderSideBySideOptions,
): string[] {
  const { headerLines, bodyLines } = renderSideBySideParts(parsed, options);
  return [...headerLines, ...bodyLines];
}
