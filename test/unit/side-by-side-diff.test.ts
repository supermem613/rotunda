import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  buildSingleSideDiff,
  computeIntralineSpans,
  displayWidth,
  getSideBySideBodyCount,
  parseUnifiedDiff,
  renderSideBySideDiff,
  renderSideBySideParts,
  renderSideBySideWindow,
  resolveDiffDirection,
} from "../../src/utils/side-by-side-diff.js";
import { formatSymlinkAwareDiff } from "../../src/utils/git.js";
import { formatChangeStatusBadge } from "../../src/commands/diff.js";
import { stripAnsi } from "../../src/tui/layout.js";

const SAMPLE_UNIFIED_DIFF = [
  "diff --git a/repo/config.json b/local/config.json",
  "index 1111111..2222222 100644",
  "--- a/repo/config.json",
  "+++ b/local/config.json",
  "@@ -10,5 +10,6 @@ export const config = {",
  '   "host": "localhost",',
  '-  "retries": 3,',
  '+  "retries": 5,',
  '+  "debug": true,',
  '   "timeout": 5000',
  "\\ No newline at end of file",
].join("\n");

describe("resolveDiffDirection", () => {
  it("maps local changes and push/keep-local actions to push", () => {
    assert.equal(resolveDiffDirection({ action: "modified", side: "local" }), "push");
    assert.equal(resolveDiffDirection({ action: "conflict", side: "both" }, "keep-local"), "push");
    assert.equal(resolveDiffDirection({ action: "deleted", side: "local" }, "delete-repo"), "push");
  });

  it("maps repo changes and pull/keep-repo actions to pull", () => {
    assert.equal(resolveDiffDirection({ action: "modified", side: "repo" }), "pull");
    assert.equal(resolveDiffDirection({ action: "conflict", side: "both" }, "keep-repo"), "pull");
    assert.equal(resolveDiffDirection({ action: "deleted", side: "repo" }, "delete-local"), "pull");
  });

  it("maps unresolved both-side conflicts to conflict", () => {
    assert.equal(resolveDiffDirection({ action: "conflict", side: "both" }), "conflict");
    assert.equal(resolveDiffDirection({ action: "conflict", side: "both" }, "conflict"), "conflict");
    assert.equal(resolveDiffDirection({ action: "conflict", side: "both" }, "defer"), "conflict");
  });
});

describe("parseUnifiedDiff", () => {
  it("maps repo (-) to remote and local (+) to local with paired modifications and line numbers", () => {
    const parsed = parseUnifiedDiff(SAMPLE_UNIFIED_DIFF);
    assert.equal(parsed.structured, true);
    assert.equal(parsed.isBinary, false);
    assert.deepEqual(parsed.stats, { localOnly: 1, remoteOnly: 0, modified: 1 });

    assert.equal(parsed.rows[0].kind, "hunk");
    assert.match(parsed.rows[0].header ?? "", /LOCAL.*10/);
    assert.match(parsed.rows[0].header ?? "", /REMOTE.*10/);

    assert.equal(parsed.rows[1].kind, "context");
    assert.equal(parsed.rows[1].local?.lineNumber, 10);
    assert.equal(parsed.rows[1].remote?.lineNumber, 10);

    assert.equal(parsed.rows[2].kind, "modified");
    assert.equal(parsed.rows[2].local?.lineNumber, 11);
    assert.equal(parsed.rows[2].local?.text, '  "retries": 5,');
    assert.equal(parsed.rows[2].remote?.lineNumber, 11);
    assert.equal(parsed.rows[2].remote?.text, '  "retries": 3,');

    assert.equal(parsed.rows[3].kind, "local-only");
    assert.equal(parsed.rows[3].local?.lineNumber, 12);
    assert.equal(parsed.rows[3].local?.text, '  "debug": true,');
    assert.equal(parsed.rows[3].remote, undefined);

    assert.equal(parsed.rows[4].kind, "context");
    assert.equal(parsed.rows[4].local?.lineNumber, 13);
    assert.equal(parsed.rows[4].remote?.lineNumber, 12);
  });

  it("preserves symlink diff notices and detects binary files", () => {
    const withSymlink = [
      "# Symlink diff: compared dereferenced file contents.",
      "# repo symlink: a -> b",
      "Binary files /tmp/a and /tmp/b differ",
    ].join("\n");
    const parsed = parseUnifiedDiff(withSymlink);
    assert.equal(parsed.structured, true);
    assert.equal(parsed.isBinary, true);
    assert.equal(parsed.notices.length, 2);
  });

  it("parses synthetic single-side added/deleted diff headers into structured rows", () => {
    const addedLocal = parseUnifiedDiff("+++ local (new file)\n+ alpha\n+ beta");
    assert.equal(addedLocal.structured, true);
    assert.equal(addedLocal.stats.localOnly, 2);
    assert.equal(addedLocal.rows[0].local?.lineNumber, 1);
    assert.equal(addedLocal.rows[0].local?.text, "alpha");
    assert.equal(addedLocal.rows[0].remote, undefined);

    const addedRepo = parseUnifiedDiff("+++ repo (new file)\n+ gamma");
    assert.equal(addedRepo.structured, true);
    assert.equal(addedRepo.stats.remoteOnly, 1);
    assert.equal(addedRepo.rows[0].remote?.lineNumber, 1);
    assert.equal(addedRepo.rows[0].remote?.text, "gamma");
    assert.equal(addedRepo.rows[0].local, undefined);
  });

  it("marks plain non-diff strings as unstructured fallback", () => {
    const plain = parseUnifiedDiff("line 1\nline 2\nline 3");
    assert.equal(plain.structured, false);
    assert.equal(plain.rows.length, 3);
  });

  it("returns a structured no-content-differences notice for an empty diff", () => {
    const empty = parseUnifiedDiff("");
    assert.deepEqual(
      { structured: empty.structured, rows: empty.rows },
      { structured: true, rows: [{ kind: "notice", header: "No content differences" }] },
    );
  });
});

describe("computeIntralineSpans", () => {
  it("highlights only the changed token when lines share prefix and suffix", () => {
    const spans = computeIntralineSpans('  "retries": 5,', '  "retries": 3,');
    assert.deepEqual(spans.left, [
      { text: '  "retries": ', changed: false },
      { text: "5", changed: true },
      { text: ",", changed: false },
    ]);
    assert.deepEqual(spans.right, [
      { text: '  "retries": ', changed: false },
      { text: "3", changed: true },
      { text: ",", changed: false },
    ]);
  });

  it("does not mark entire completely-unrelated lines as intraline highlights", () => {
    const spans = computeIntralineSpans("abcdef", "123456");
    assert.deepEqual(spans.left, [{ text: "abcdef", changed: false }]);
    assert.deepEqual(spans.right, [{ text: "123456", changed: false }]);
  });
});

describe("renderSideBySideDiff", () => {
  it("renders LOCAL on the left and REMOTE on the right with clear direction for push and pull", () => {
    const parsed = parseUnifiedDiff(SAMPLE_UNIFIED_DIFF);

    const pushLines = renderSideBySideDiff(parsed, {
      width: 100,
      color: false,
      change: { action: "modified", side: "local" },
    });
    const pushText = pushLines.join("\n");
    // Left column header is LOCAL, right column header is REMOTE.
    assert.ok(pushLines[0].indexOf("LOCAL") < pushLines[0].indexOf("REMOTE"));
    assert.match(pushLines[0], /LOCAL.*changed|→/);
    // On the modified row, local value "5" appears to the left of remote value "3".
    const modLine = pushLines.find((l) => l.includes('"retries": 5') && l.includes('"retries": 3'));
    assert.ok(modLine, "expected paired modified line with local and remote values side by side");
    assert.ok(modLine.indexOf('"retries": 5') < modLine.indexOf('"retries": 3'));
    assert.match(pushText, /"debug": true/);

    const pullLines = renderSideBySideDiff(parsed, {
      width: 100,
      color: false,
      change: { action: "modified", side: "repo" },
    });
    assert.ok(pullLines[0].indexOf("LOCAL") < pullLines[0].indexOf("REMOTE"));
    assert.match(pullLines[0], /←.*REMOTE|REMOTE.*changed/);
    // Even for a pull, LOCAL stays on the left and REMOTE stays on the right.
    const pullModLine = pullLines.find((l) => l.includes('"retries": 5') && l.includes('"retries": 3'));
    assert.ok(pullModLine);
    assert.ok(pullModLine.indexOf('"retries": 5') < pullModLine.indexOf('"retries": 3'));
  });

  it("wraps long lines inside each pane without exceeding the target width", () => {
    const longLocal = "const localConfig = " + "A".repeat(90) + ";";
    const longRemote = "const remoteConfig = " + "B".repeat(90) + ";";
    const raw = [
      "@@ -1,1 +1,1 @@",
      `-${longRemote}`,
      `+${longLocal}`,
    ].join("\n");
    const parsed = parseUnifiedDiff(raw);

    for (const width of [80, 100, 120, 160]) {
      const rendered = renderSideBySideDiff(parsed, {
        width,
        color: true,
        change: { action: "conflict", side: "both" },
      });
      const plain = rendered.map(stripAnsi);
      for (const line of plain) {
        assert.ok(line.length <= width, `width ${width}: line length ${line.length} exceeded width: ${line}`);
      }
      // Full content is preserved across wrapped rows, not silently dropped.
      const joined = plain.join("\n");
      assert.match(joined, /A{10}/);
      assert.match(joined, /B{10}/);
      assert.match(joined, /;/);
    }
  });

  it("falls back cleanly to labeled unified view on narrow widths (< 80) and when unified mode is requested", () => {
    const parsed = parseUnifiedDiff(SAMPLE_UNIFIED_DIFF);

    const narrow = renderSideBySideDiff(parsed, {
      width: 50,
      color: false,
      change: { action: "modified", side: "repo" },
    });
    for (const line of narrow) {
      assert.ok(line.length <= 50, `narrow line exceeded 50: ${line}`);
    }
    assert.match(narrow.join("\n"), /LOCAL/);
    assert.match(narrow.join("\n"), /REMOTE/);
    assert.match(narrow.join("\n"), /"retries": 5/);
    assert.match(narrow.join("\n"), /"retries": 3/);

    const unified = renderSideBySideDiff(parsed, {
      width: 120,
      color: false,
      mode: "unified",
      change: { action: "modified", side: "local" },
    });
    assert.match(unified.join("\n"), /LOCAL/);
    assert.match(unified.join("\n"), /REMOTE/);
  });

  it("renders single-side added and deleted files cleanly", () => {
    const added = buildSingleSideDiff("line one\nline two", "local");
    const lines = renderSideBySideDiff(added, {
      width: 100,
      color: false,
      change: { action: "added", side: "local" },
    });
    assert.match(lines[0], /LOCAL \(new file\)/);
    assert.match(lines[0], /REMOTE \(missing\)/);
    assert.match(lines.join("\n"), /line one/);
    assert.match(lines.join("\n"), /line two/);

    const deleted = buildSingleSideDiff("old-line-1\nold-line-2", "repo");
    const delLines = renderSideBySideDiff(deleted, {
      width: 100,
      color: false,
      change: { action: "deleted", side: "local" },
    });
    assert.match(delLines.join("\n"), /old-line-1/);
  });
});

describe("formatChangeStatusBadge", () => {
  it("labels push, pull, conflict (including delete-vs-modify), added, and deleted changes clearly", () => {
    assert.ok(formatChangeStatusBadge({ action: "modified", side: "local" }, false).includes("PUSH"));
    assert.ok(formatChangeStatusBadge({ action: "modified", side: "repo" }, false).includes("PULL"));
    assert.ok(formatChangeStatusBadge({ action: "conflict", side: "both", localHash: "a", repoHash: "b" }, false).includes("both modified"));
    assert.ok(formatChangeStatusBadge({ action: "conflict", side: "both", repoHash: "b" }, false).includes("deleted locally, modified in remote"));
    assert.ok(formatChangeStatusBadge({ action: "conflict", side: "both", localHash: "a" }, false).includes("modified locally, deleted in remote"));
    assert.ok(formatChangeStatusBadge({ action: "added", side: "local" }, false).includes("added locally"));
    assert.ok(formatChangeStatusBadge({ action: "added", side: "repo" }, false).includes("added in remote"));
    assert.ok(formatChangeStatusBadge({ action: "deleted", side: "local" }, false).includes("deleted locally"));
    assert.ok(formatChangeStatusBadge({ action: "deleted", side: "repo" }, false).includes("deleted in remote"));
  });
});

describe("hardening edge cases", () => {
  it("keeps CJK wide characters and emoji within terminal cell budget without splitting surrogates", () => {
    const cjk = "漢".repeat(32);
    const emojiLine = "a".repeat(25) + "🚀🔥🎉✨";
    const diff = [
      "--- a/wide.txt",
      "+++ b/wide.txt",
      "@@ -1,2 +1,2 @@",
      `-${cjk}`,
      `+${cjk}追加`,
      `-${emojiLine}`,
      `+${emojiLine}done`,
    ].join("\n");
    const parsed = parseUnifiedDiff(diff);
    const lines = renderSideBySideDiff(parsed, {
      width: 79,
      color: false,
      change: { action: "modified", side: "local" },
    });
    for (const line of lines) {
      assert.ok(displayWidth(line) <= 79, `line exceeded 79 terminal cells (${displayWidth(line)}): ${line}`);
      // Verify no lone UTF-16 surrogates from mid-emoji slicing
      for (let i = 0; i < line.length; i++) {
        const code = line.charCodeAt(i);
        if (code >= 0xd800 && code <= 0xdbff) {
          const next = line.charCodeAt(i + 1);
          assert.ok(next >= 0xdc00 && next <= 0xdfff, "unpaired high surrogate");
          i++;
        } else {
          assert.ok(!(code >= 0xdc00 && code <= 0xdfff), "unpaired low surrogate");
        }
      }
    }
  });

  it("escapes embedded ANSI control sequences in file content", () => {
    const malicious = "normal \x1b[31mRED\x1b[0m \x07bell";
    const single = buildSingleSideDiff(malicious, "repo");
    const rendered = renderSideBySideDiff(single, {
      width: 100,
      color: false,
      change: { action: "added", side: "repo" },
    }).join("\n");
    assert.ok(!rendered.includes("\x1b"), "raw ESC must not pass through from file data");
    assert.ok(!rendered.includes("\x07"), "raw BEL must not pass through from file data");
    assert.ok(rendered.includes("^[[31mRED^[[0m"), "ESC sequence should be escaped visibly");
    assert.ok(rendered.includes("^Gbell"), "BEL should be escaped visibly");
  });

  it("matches column header arrows to resolved restore and delete-vs-modify actions", () => {
    const surviving = buildSingleSideDiff("restored line", "repo");
    const restoreLocal = renderSideBySideDiff(surviving, {
      width: 100,
      color: false,
      change: { action: "deleted", side: "local" },
      resolvedAction: "pull",
    });
    assert.match(restoreLocal[0], /LOCAL \(restore\).*←.*REMOTE \(exists\)/);

    const survivingLocal = buildSingleSideDiff("restored remote", "local");
    const restoreRemote = renderSideBySideDiff(survivingLocal, {
      width: 100,
      color: false,
      change: { action: "deleted", side: "repo" },
      resolvedAction: "push",
    });
    assert.match(restoreRemote[0], /LOCAL \(exists\).*→.*REMOTE \(restore\)/);

    const delVsMod = renderSideBySideDiff(surviving, {
      width: 100,
      color: false,
      change: { action: "conflict", side: "both", repoHash: "abc" },
    });
    assert.match(delVsMod[0], /LOCAL \(deleted\).*≠.*REMOTE \(modified\)/);
  });

  it("preserves formatSymlinkAwareDiff notices from git.ts", () => {
    const raw = formatSymlinkAwareDiff(
      "diff --git a/tmp1 b/tmp2\n--- a/tmp1\n+++ b/tmp2\n@@ -1 +1 @@\n-old\n+new\n",
      [
        { path: "/repo/f", role: "repo", isSymlink: false },
        { path: "/local/f", role: "local", isSymlink: true, target: "/real/target" },
      ],
      [],
    );
    const parsed = parseUnifiedDiff(raw);
    assert.equal(parsed.structured, true);
    assert.ok(parsed.notices.some((n) => n.includes("local is symlink -> /real/target")));
    const rendered = renderSideBySideDiff(parsed, { width: 100, color: false }).join("\n");
    assert.ok(rendered.includes("local is symlink -> /real/target"));
  });

  it("surfaces whitespace-only (CRLF, tabs) and no-trailing-newline differences visibly", () => {
    const wsDiff = [
      "--- a/ws.txt",
      "+++ b/ws.txt",
      "@@ -1,3 +1,3 @@",
      "-    indented\r",
      "+\tindented",
      "-last",
      "\\ No newline at end of file",
      "+last",
    ].join("\n");
    const parsed = parseUnifiedDiff(wsDiff);
    const rendered = renderSideBySideDiff(parsed, {
      width: 100,
      color: false,
      change: { action: "modified", side: "local" },
    }).join("\n");
    assert.ok(rendered.includes("⇥"), "tab-vs-spaces diff should show visible tab glyph");
    assert.ok(rendered.includes("␍"), "CRLF-vs-LF diff should show visible CR glyph");
    assert.ok(rendered.includes("No trailing newline in REMOTE"), "missing trailing newline should be surfaced");
  });

  it("renders windowed slices identically to full render and caches body count", () => {
    const hunkLines = Array.from({ length: 40 }, (_, i) => ` line ${i}`);
    const diff = ["--- a/big.txt", "+++ b/big.txt", "@@ -1,40 +1,40 @@", ...hunkLines].join("\n");
    const parsed = parseUnifiedDiff(diff);
    const opts = { width: 100, color: false, change: { action: "modified" as const, side: "local" as const } };
    const full = renderSideBySideParts(parsed, opts);
    assert.equal(getSideBySideBodyCount(parsed, opts), full.bodyLines.length);
    const slice = renderSideBySideWindow(parsed, opts, 10, 12);
    assert.equal(slice.totalBodyLines, full.bodyLines.length);
    assert.deepEqual(slice.headerLines, full.headerLines);
    assert.deepEqual(slice.bodyLines, full.bodyLines.slice(10, 22));
  });

  it("handles keycap emoji width, grapheme-safe intraline highlights, trailing spaces, shared no-newline, and delete-local on modified files", () => {
    // Keycap emoji counts as 2 cells
    assert.equal(displayWidth("1️⃣"), 2);

    // Intraline spans on 😀 vs 😁 must never split surrogate pairs
    const emojiSpans = computeIntralineSpans("icon: 😀 ok", "icon: 😁 ok");
    assert.deepEqual(emojiSpans.left, [
      { text: "icon: ", changed: false },
      { text: "😀", changed: true },
      { text: " ok", changed: false },
    ]);
    assert.deepEqual(emojiSpans.right, [
      { text: "icon: ", changed: false },
      { text: "😁", changed: true },
      { text: " ok", changed: false },
    ]);

    // Trailing spaces and both-sides missing newline
    const trailingDiff = [
      "--- a/t.txt",
      "+++ b/t.txt",
      "@@ -1,2 +1,2 @@",
      "-text",
      "+text  ",
      " end",
      "\\ No newline at end of file",
    ].join("\n");
    const parsed = parseUnifiedDiff(trailingDiff);
    const rendered = renderSideBySideDiff(parsed, {
      width: 100,
      color: false,
      change: { action: "modified", side: "local" },
    }).join("\n");
    assert.ok(rendered.includes("text··"), "trailing spaces must be visibly marked");
    assert.ok(rendered.includes("No trailing newline at end of file"), "context EOF no-newline notice must be preserved");

    // Choosing delete-local on a modified file (where remote exists) must not label remote as deleted
    const delLocalOnMod = renderSideBySideDiff(parsed, {
      width: 100,
      color: false,
      change: { action: "modified", side: "local" },
      resolvedAction: "delete-local",
    });
    assert.match(delLocalOnMod[0], /LOCAL \(will delete\).*×.*REMOTE \(exists\)/);
  });
});
