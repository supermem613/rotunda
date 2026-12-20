import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import {
  GitBackend,
  isSodaHookBlock,
  resolveBackend,
  resolveSelfUpdateBackend,
  sodaPreflight,
  SodaBackend,
  SODA_ASSIGN_ARGV_JOIN_BUDGET,
  isSodaGitInterlockError,
  type SodaRunner,
} from "../../src/utils/vcs.js";

const TMP = join(tmpdir(), "rotunda-vcs-test");

type MockEnvelope = { ok: true; data?: unknown } | { ok: false; error: string };

function openedFile(path: string): { cl: string; action: string; path: string; type: string; auto: boolean } {
  return { cl: "default", action: "edit", path, type: "text", auto: false };
}

function createMockRunner(responses: Array<MockEnvelope | Error>, calls: string[][]): SodaRunner {
  return async (args: string[]) => {
    calls.push([...args]);
    const response = responses.shift();
    if (!response) {
      throw new Error(`unexpected runner args: ${args.join(" ")}`);
    }
    if (response instanceof Error) {
      throw response;
    }
    return { stdout: JSON.stringify(response), stderr: "" };
  };
}

function initBareRepo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "--bare"], { cwd: dir });
}

function cloneRepo(bare: string, dest: string): void {
  execFileSync("git", ["clone", bare, dest]);
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dest });
  execFileSync("git", ["config", "user.email", "test@test.com"], { cwd: dest });
}

beforeEach(() => {
  rmSync(TMP, { recursive: true, force: true });
});

afterEach(() => {
  rmSync(TMP, { recursive: true, force: true });
});

describe("resolveBackend (manifest-driven)", () => {
  it("returns SodaBackend when the manifest declares vcs soda", () => {
    const dir = join(TMP, "manifest-soda");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "rotunda.json"),
      JSON.stringify({
        version: 1,
        roots: [{ name: "d", local: "/l", repo: "r", include: [], exclude: [] }],
        globalExclude: [],
        vcs: "soda",
      }),
    );

    const backend = resolveBackend(dir);
    assert.ok(backend instanceof SodaBackend);
  });

  it("returns GitBackend when the manifest declares vcs git", () => {
    const dir = join(TMP, "manifest-git");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "rotunda.json"),
      JSON.stringify({
        version: 1,
        roots: [{ name: "d", local: "/l", repo: "r", include: [], exclude: [] }],
        globalExclude: [],
        vcs: "git",
      }),
    );

    const backend = resolveBackend(dir);
    assert.ok(backend instanceof GitBackend);
  });

  it("returns GitBackend when no manifest is present", () => {
    const dir = join(TMP, "no-manifest");
    mkdirSync(dir, { recursive: true });

    const backend = resolveBackend(dir);
    assert.ok(backend instanceof GitBackend);
  });

  it("throws for an invalid manifest that exists", () => {
    const dir = join(TMP, "invalid-manifest");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "rotunda.json"), JSON.stringify({ version: "1", roots: [], globalExclude: [] }));

    assert.throws(() => resolveBackend(dir), /Invalid manifest/);
  });
});

describe("isSodaHookBlock", () => {
  it("detects the soda hook-guard message", () => {
    assert.equal(isSodaHookBlock("soda: raw git commit blocked in this sd-powered repo"), true);
  });

  it("detects the push guard message", () => {
    assert.equal(isSodaHookBlock("soda: raw git push blocked in this sd-powered repo"), true);
  });

  it("returns false for an unrelated git error", () => {
    assert.equal(isSodaHookBlock("fatal: not a git repository"), false);
  });
});

describe("sodaPreflight", () => {
  it("returns ok when sd status succeeds", async () => {
    const mockRunner = async () => ({
      stdout: JSON.stringify({
        ok: true,
        command: "status",
        schemaVersion: 2,
        timingMs: 1,
        data: { summary: { repoRoot: "/x", clean: true }, files: [], conflicts: [], diagnostics: [] },
      }),
      stderr: "",
    });

    assert.deepEqual(await sodaPreflight("/x", mockRunner), { ok: true });
  });

  it("returns a missing-command reason if the runner throws", async () => {
    const mockRunner = async () => {
      throw new Error("missing sd");
    };

    assert.deepEqual(await sodaPreflight("/x", mockRunner), { ok: false, reason: "sd command not available" });
  });

  it("returns the sd error when status reports a failure", async () => {
    const mockRunner = async () => ({
      stdout: JSON.stringify({
        ok: false,
        command: "status",
        schemaVersion: 2,
        timingMs: 1,
        error: "not a soda repo",
        hint: "try soda init",
      }),
      stderr: "",
    });

    assert.deepEqual(await sodaPreflight("/x", mockRunner), { ok: false, reason: "not a soda repo" });
  });

  it("uses the injected runner in SodaBackend.isRepo", async () => {
    const mockOkRunner = async () => ({
      stdout: JSON.stringify({
        ok: true,
        command: "status",
        schemaVersion: 2,
        timingMs: 1,
        data: { summary: { repoRoot: "/x", clean: true }, files: [], conflicts: [], diagnostics: [] },
      }),
      stderr: "",
    });

    assert.equal(await new SodaBackend(mockOkRunner).isRepo("/x"), true);
  });
});

describe("resolveSelfUpdateBackend", () => {
  function statusRunner(initialized: boolean): SodaRunner {
    return async () => ({
      stdout: JSON.stringify({
        ok: true,
        command: "status",
        schemaVersion: 2,
        timingMs: 1,
        data: { summary: { repoRoot: "/x", initialized }, files: [] },
      }),
      stderr: "",
    });
  }

  it("selects the soda backend when the repo is soda-initialized", async () => {
    const backend = await resolveSelfUpdateBackend("/x", statusRunner(true));
    assert.ok(backend instanceof SodaBackend);
  });

  it("selects the git backend when the repo is only git (not soda-initialized)", async () => {
    const backend = await resolveSelfUpdateBackend("/x", statusRunner(false));
    assert.ok(backend instanceof GitBackend);
  });

  it("selects the git backend when the sd command is unavailable", async () => {
    const missingSd: SodaRunner = async () => {
      throw new Error("sd not found");
    };
    const backend = await resolveSelfUpdateBackend("/x", missingSd);
    assert.ok(backend instanceof GitBackend);
  });
});

describe("SodaBackend.publish", () => {
  it("publishes only the approved preview and rejects bytes changed before inspection", async () => {
    const head = "a".repeat(40);
    const endpoint = "b".repeat(64);
    const token = "c".repeat(64);
    const hash = "d".repeat(64);
    const commit = "e".repeat(40);
    const path = "skills/[literal].md";
    for (const approved of [hash, "f".repeat(64)]) {
      const calls: string[][] = [];
      const backend = new SodaBackend(async (args) => {
        calls.push(args);
        const data = args.includes("-n") ? {
          head, remote: "origin", remoteBranch: "main", remoteTip: head, destinationExists: true,
          pushEndpointId: endpoint, ahead: 0, behind: 0, approvalToken: token, tree: commit,
          files: [{ path, status: "included", action: "edit", destination: path, owners: ["default"], worktreeSha256: hash, sha256: hash }],
        } : [{
          commit, parents: [head], committedPaths: [path], remainingOpened: [],
          push: { status: "published", commit, pushEndpointId: endpoint },
        }];
        const schema = { cliVersion: "1.24.0", commands: [{ path: ["submit"], input: {
          flags: ["-f", "-0", "-o", "-p", "-s", "-e", "-b", "-E", "-n", "-A"].map((name) => ({ name })),
        } }] };
        return { stdout: JSON.stringify(args[0] === "schema" ? schema : { ok: true, data }), stderr: "" };
      });
      const publish = () => backend.publishApproved("/repo", [{ path, expectedHash: approved }], "publish");

      if (approved === hash) {
        assert.deepEqual({ result: await publish(), calls: calls.map(args => [args[0], args.includes("-n"), args.includes(token)]) }, {
          result: { committedPaths: [path], pushed: true },
          calls: [["schema", false, false], ["submit", true, false], ["submit", false, true]],
        });
      } else {
        await assert.rejects(publish, /no longer matches approved content/);
        assert.deepEqual(calls.map(args => [args[0], args.includes("-n")]), [["schema", false], ["submit", true]]);
      }
    }
  });

  it("pins the verified endpoint and publishes a case-only move in the combined submit", async () => {
    const head = "a".repeat(40);
    const tip = "b".repeat(40);
    const commit = "c".repeat(40);
    const endpoint = "d".repeat(64);
    const calls: string[][] = [];
    const backend = new SodaBackend(async (args, _cwd, input) => {
      calls.push(args);
      if (args[0] === "schema") {
        return { stdout: JSON.stringify({ commands: [{ path: ["submit"], input: {
          flags: ["-f", "-0", "-o", "-p", "-s", "-e", "-b", "-E"].map((name) => ({ name })),
        } }] }), stderr: "" };
      }
      if (args[0] === "status") {
        return { stdout: JSON.stringify({ ok: true, data: {
          summary: { initialized: true, head, remote: "origin", remoteBranch: "main" },
          files: [{ ...openedFile("GUIDE.md"), action: "move", oldPath: "guide.md" }],
        } }), stderr: "" };
      }
      assert.deepEqual({ args, paths: input?.split("\0").sort() }, {
        args: ["submit", "-d", "rename", "-f", "-", "-0", "-o", "-p", "-s", head, "-b", "origin/main", "-e", tip, "-E", endpoint],
        paths: ["GUIDE.md", "guide.md"],
      });
      return { stdout: JSON.stringify({ ok: true, data: [{
        commit, parents: [head], committedPaths: ["guide.md"], remainingOpened: [],
        caseOnlyMoves: [{ before: "guide.md", after: "GUIDE.md" }],
        push: { status: "published", commit, pushEndpointId: endpoint },
      }] }), stderr: "" };
    }, "win32");
    assert.deepEqual({
      result: await backend.publish("/repo", ["guide.md", "GUIDE.md"], "rename", {
        remote: "origin", branch: "main", destinationTipSha: tip, verifiedHeadSha: head,
        outgoingRangeArgs: [], pushEndpointId: endpoint,
      }),
      calls: calls.map(([command]) => command),
    }, { result: { committedPaths: ["guide.md", "GUIDE.md"], pushed: true }, calls: ["status", "schema", "submit"] });
  });

  it("uses Soda's guarded submit and push in one operation on an approved source and destination", async () => {
    const source = "a".repeat(40);
    const tip = "b".repeat(40);
    const commit = "c".repeat(40);
    const path = "skills/[literal].md";
    const calls: string[] = [];
    const backend = new SodaBackend(async (args, _cwd, input) => {
      calls.push(args[0]);
      switch (args[0]) {
        case "schema":
          return { stdout: JSON.stringify({ commands: [{ path: ["submit"], input: {
            flags: ["-f", "-0", "-o", "-p", "-s", "-e", "-b"].map((name) => ({ name })),
          } }] }), stderr: "" };
        case "status":
          return { stdout: JSON.stringify({ ok: true, data: {
            summary: { initialized: true, head: source, remote: "origin", remoteBranch: "main" },
            files: [openedFile(path)],
          } }), stderr: "" };
        case "submit":
          if (input === path && args.join(" ") === `submit -d msg -f - -0 -o -p -s ${source} -b origin/main -e ${tip}`) {
            return { stdout: JSON.stringify({ ok: true, data: [{
              commit, parents: [source], committedPaths: [path], remainingOpened: [],
              push: { status: "published", commit },
            }] }), stderr: "" };
          }
      }
      throw new Error(`unexpected command: ${args.join(" ")}`);
    });

    const result = await backend.publish("/repo", [path], "msg", {
      remote: "origin", branch: "main", destinationTipSha: tip, verifiedHeadSha: source, outgoingRangeArgs: [],
    });
    assert.deepEqual({ result, calls }, {
      result: { committedPaths: [path], pushed: true }, calls: ["status", "schema", "submit"],
    });
  });

  it("uses one scoped submit for a large literal path list without a temporary changelist", async () => {
    const paths = Array.from({ length: 180 }, (_, i) => `skills/long-directory-name/long-filename-number-${i}.md`);
    paths[0] = "skills/[literal]...file.md";
    const calls: string[] = [];
    const runner: SodaRunner = async (args, _cwd, input) => {
      calls.push(args[0]);
      switch (args[0]) {
        case "schema":
          return { stdout: JSON.stringify({ commands: [{ path: ["submit"], input: {
            flags: ["-f", "-0", "-o"].map((name) => ({ name })),
          } }] }), stderr: "" };
        case "status":
          return { stdout: JSON.stringify({ ok: true, data: {
            summary: { initialized: true, head: "base", ahead: 0 },
            files: paths.map(openedFile),
          } }), stderr: "" };
        case "submit":
          if (JSON.stringify(args.slice(1)) === JSON.stringify(["-d", "msg", "-f", "-", "-0", "-o"])) {
            return { stdout: JSON.stringify({ ok: true, data: [{
              commit: "new", parents: ["base"], committedPaths: input?.split("\0").filter(Boolean), remainingOpened: [],
            }] }), stderr: "" };
          }
          break;
        case "push":
          return { stdout: '{"ok":true,"data":[]}', stderr: "" };
      }
      throw new Error(`unexpected command: ${args.slice(0, 3).join(" ")}`);
    };

    assert.deepEqual(
      { result: await new SodaBackend(runner).publish("/repo", paths, "msg"), calls },
      { result: { committedPaths: paths, pushed: true }, calls: ["status", "schema", "submit", "push"] },
    );
  });

  describe("SodaBackend native inspection", () => {
    it("leases bound outgoing history without reading status on Soda 1.25", async () => {
      const head = "a".repeat(40);
      const tip = "b".repeat(40);
      const endpoint = "c".repeat(64);
      const path = "[literal].md";
      const calls: string[][] = [];
      const backend = new SodaBackend(async (args, _cwd, input) => {
        calls.push(input ? [...args, input] : args);
        const responses: Record<string, unknown> = {
          schema: { cliVersion: "1.25.0", commands: [{ path: ["submit"], input: {
            flags: ["-f", "-0", "-o", "-p", "-s", "-e", "-b", "-E", "-n", "-A"].map(name => ({ name })),
          } }] },
          status: { ok: true, data: { summary: { initialized: true, remote: "origin", remoteBranch: "main" } } },
          history: { ok: true, data: {
            head, headState: "present", base: tip, destinationExists: true, fullHistory: true, remote: "origin", remoteBranch: "main",
            pushEndpoint: "publish.git", pushEndpointId: endpoint, commits: [],
          } },
        };
        return { stdout: JSON.stringify(responses[args[0]]), stderr: "" };
      });
      const result = await backend.checkUnapprovedOutgoingPaths("/repo", [{ path, expectedHash: "approved" }]);
      assert.deepEqual(calls, [["schema", "submit"], ["history", "-o", "-B", "-a", "-f", "-", "-0", path]]);
      assert.equal(result.verifiedTarget?.pushEndpointId, endpoint);
    });

    it("uses one bound observation for history and published paths on Soda 1.25", async () => {
      const head = "a".repeat(40);
      const endpoint = "b".repeat(64);
      const calls: string[][] = [];
      const edit = "[approved].md";
      const published = "[published].md";
      const backend = new SodaBackend(async (args, _cwd, input) => {
        calls.push(input ? [...args, input] : args);
        const schema = { cliVersion: "1.25.0", commands: [{ path: ["submit"], input: {
          flags: ["-f", "-0", "-o", "-p", "-s", "-e", "-b", "-E", "-n", "-A"].map(name => ({ name })),
        } }] };
        const data = {
          head, headState: "present", remote: "origin", remoteBranch: "main", remoteTip: head, ahead: 0,
          destinationExists: true, pushEndpointId: endpoint, fullHistory: true, commits: [],
          files: [{ path: published, tracked: true, ignored: false, opened: false, matchesRemoteTip: true, owners: [] }],
        };
        return { stdout: JSON.stringify(args[0] === "schema" ? schema : { ok: true, data }), stderr: "" };
      });
      const result = await backend.inspectPending("/repo", [{ path: edit, expectedHash: "approved" }], [published]);
      assert.deepEqual(calls, [["schema", "submit"], ["files", "-s", "-p", "-B", "-H", "-f", "-", "-0", `${edit}\0${published}`]]);
      assert.deepEqual(result && {
        unapproved: result.unapprovedPaths, endpoint: result.verifiedTarget?.pushEndpointId, published: result.publishedPaths,
      }, { unapproved: new Set(), endpoint, published: new Set([published]) });
    });

    it("recovers published paths with one bound-only file read", async () => {
      const calls: string[][] = [];
      const path = "published.md";
      const backend = new SodaBackend(async (args) => {
        calls.push(args);
        const head = "a".repeat(40);
        const schema = { cliVersion: "1.24.0", commands: [{ path: ["submit"], input: {
          flags: ["-f", "-0", "-o", "-p", "-s", "-e", "-b", "-E", "-n", "-A"].map((name) => ({ name })),
        } }] };
        const data = args[0] === "status"
          ? { summary: { initialized: true, head, remote: "origin", remoteBranch: "main" }, files: [] }
          : {
            head, remote: "origin", remoteBranch: "main", remoteTip: head, ahead: 0, pushEndpointId: "b".repeat(64),
            files: [{ path, tracked: true, ignored: false, opened: false, matchesRemoteTip: true, owners: [] }],
          };
        return { stdout: JSON.stringify(args[0] === "schema" ? schema : { ok: true, data }), stderr: "" };
      });
      assert.deepEqual({ published: await backend.getPublishedPaths("/repo", [path]), calls }, {
        published: new Set([path]),
        calls: [["schema", "submit"], ["files", "-s", "-p", "-B", "-f", "-", "-0"]],
      });
    });

    it("uses the scoped recovery snapshot without loading all opened files", async () => {
      const head = "a".repeat(40);
      const calls: string[][] = [];
      const backend = new SodaBackend(async (args) => {
        calls.push(args);
        const clean = { opened: false, ignored: false, tracked: true, matchesRemoteTip: true };
        const responses: Record<string, unknown> = {
          schema: { cliVersion: "1.23.0", commands: [{ path: ["submit"], input: {
            flags: ["-f", "-0", "-o", "-p", "-s", "-e", "-b", "-E"].map((name) => ({ name })),
          } }] },
          status: { ok: true, data: { summary: { initialized: true, head, remote: "origin", remoteBranch: "main" }, files: [] } },
          files: { ok: true, data: {
            head, remote: "origin", remoteBranch: "main", ahead: 0, behind: 1, remoteTip: "b".repeat(40),
            pushEndpointId: "c".repeat(64),
            files: [
              { ...clean, path: "published.md", owners: [] },
              { ...clean, path: "move-source.md", opened: true, owners: ["keep"] },
              { ...clean, path: "wip.md", owners: ["keep"] },
            ],
          } },
        };
        return { stdout: JSON.stringify(responses[args[0]]), stderr: "" };
      });

      const paths = ["published.md", "move-source.md", "wip.md"];
      assert.deepEqual({ published: await backend.getPublishedPaths("/repo", paths), calls }, {
        published: new Set(["published.md"]),
        calls: [["schema", "submit"], ["status", "-s"], ["files", "-s", "-p", "-b", "origin/main", "-f", "-", "-0"]],
      });
    });

    it("leases existing and new branches with one live auto-range history call", async () => {
      const head = "a".repeat(40);
      const tip = "b".repeat(40);
      const endpoint = "c".repeat(64);
      for (const [base, destinationExists] of [[tip, true], [null, false], [null, true]] as const) {
        const calls: string[][] = [];
        const backend = new SodaBackend(async (args, _cwd, input) => {
          const responses: Record<string, unknown> = {
            schema: { cliVersion: "1.23.0", commands: [{ path: ["submit"], input: {
              flags: ["-f", "-0", "-o", "-p", "-s", "-e", "-b", "-E"].map((name) => ({ name })),
            } }] },
            status: { ok: true, data: { summary: { initialized: true, remote: "origin", remoteBranch: "main" } } },
            history: { ok: true, data: {
              head, base, destinationExists, fullHistory: true, remote: "origin", remoteBranch: "main",
              pushEndpoint: "publish.git", pushEndpointId: endpoint, commits: [],
            } },
          };
          if (args[0] === "history" && input === "[literal].md") {
            calls.push(args);
          }
          return { stdout: JSON.stringify(responses[args[0]]), stderr: "" };
        });

        const result = await backend.checkUnapprovedOutgoingPaths("/repo", [{ path: "[literal].md", expectedHash: "approved" }]);
        const verified = destinationExists === (base !== null);
        assert.deepEqual({
          blocked: result.unapprovedPaths, target: result.verifiedTarget, calls,
        }, {
          blocked: new Set(verified ? [] : ["[literal].md"]),
          target: verified ? {
            remote: "origin", branch: "main", destinationTipSha: base, verifiedHeadSha: head,
            pushEndpointId: endpoint, outgoingRangeArgs: base === null ? [] : [`${base}..${head}`],
          } : null,
          calls: [["history", "-o", "-a", "-b", "origin/main", "-f", "-", "-0"]],
        });
      }
    });

    it("uses live push file status directly and requires an existing tip with no outgoing commits", async () => {
      const path = "deleted.md";
      const calls: string[] = [];
      const backend = new SodaBackend(async (args, _cwd, input) => {
        calls.push(args[0]);
        const responses: Record<string, unknown> = {
          schema: { commands: [{ path: ["submit"], input: {
            flags: ["-f", "-0", "-o", "-p", "-s", "-e", "-b", "-E"].map((name) => ({ name })),
          } }] },
          status: { ok: true, data: { summary: { initialized: true, remote: "origin", remoteBranch: "main" }, files: [] } },
          files: { ok: true, data: {
            files: [{ path, opened: false, ignored: false, tracked: false, remoteExists: false, matchesRemoteTip: false }],
            ahead: 0, behind: 1, remoteTip: "a".repeat(40), pushEndpointId: "b".repeat(64),
          } },
        };
        if (args[0] === "files") {
          assert.deepEqual({ args, input }, { args: ["files", "-s", "-p", "-b", "origin/main", "-f", "-", "-0"], input: path });
        }
        return { stdout: JSON.stringify(responses[args[0]]), stderr: "" };
      });
      assert.deepEqual({ published: await backend.getPublishedPaths("/repo", [path]), calls }, {
        published: new Set([path]), calls: ["schema", "status", "files"],
      });
    });

    it("leases a new branch after Soda subtracts already published history", async () => {
      const head = "a".repeat(40);
      const endpoint = "b".repeat(64);
      const calls: boolean[] = [];
      const backend = new SodaBackend(async (args, _cwd, input) => {
        const responses: Record<string, unknown> = {
          schema: { commands: [{ path: ["submit"], input: {
            flags: ["-f", "-0", "-o", "-p", "-s", "-e", "-b", "-E"].map((name) => ({ name })),
          } }] },
          status: { ok: true, data: { summary: { initialized: true, remote: "origin", remoteBranch: "new" } } },
          history: { ok: true, data: {
            head, base: null, fullHistory: true, remote: "origin", remoteBranch: "new", pushEndpoint: "publish.git",
            pushEndpointId: endpoint, commits: args.includes("-n") ? [] : [{ files: [{ path: "old.md", sha256: "old" }] }],
          } },
        };
        if (args[0] === "history") {
          assert.equal(input, "old.md");
          calls.push(args.includes("-n"));
        }
        return { stdout: JSON.stringify(responses[args[0]]), stderr: "" };
      });
      const result = await backend.checkUnapprovedOutgoingPaths("/repo", [{ path: "old.md", expectedHash: "approved" }]);
      assert.deepEqual({
        unapproved: result.unapprovedPaths, target: result.verifiedTarget?.pushEndpointId,
        tip: result.verifiedTarget?.destinationTipSha, calls,
      }, { unapproved: new Set(), target: endpoint, tip: null, calls: [false, true] });
    });

    it("checks both ends of a rename using one live literal history query", async () => {
      const source = "skills/[old].md";
      const destination = "skills/[new].md";
      const head = "a".repeat(40);
      const base = "b".repeat(40);
      const calls: string[] = [];
      const backend = new SodaBackend(async (args, _cwd, input) => {
        calls.push(args[0]);
        const responses: Record<string, unknown> = {
          schema: { commands: [{ path: ["submit"], input: {
            flags: ["-f", "-0", "-o", "-p", "-s", "-e", "-b"].map((name) => ({ name })),
          } }] },
          status: { ok: true, data: { summary: { initialized: true, remote: "origin", remoteBranch: "main" } } },
          history: { ok: true, data: { head, base, fullHistory: true, remote: "origin", remoteBranch: "main",
            pushEndpoint: "publish.git", commits: [{ files: [
              { path: destination, oldPath: source, status: "renamed", sha256: "wrong-version" },
            ] }],
          } },
        };
        if (args[0] === "history") {
          assert.deepEqual({ args, input }, {
            args: ["history", "-o", "-b", "origin/main", "-f", "-", "-0"], input: `${source}\0${destination}`,
          });
        }
        return { stdout: JSON.stringify(responses[args[0]]), stderr: "" };
      });

      const outcome = await backend.checkUnapprovedOutgoingPaths("/repo", [
        { path: source, expectedHash: null }, { path: destination, expectedHash: "approved-version" },
      ]);
      assert.deepEqual(
        { paths: outcome.unapprovedPaths, tip: outcome.verifiedTarget?.destinationTipSha, calls },
        { paths: new Set([destination]), tip: base, calls: ["schema", "status", "history"] },
      );
    });

    it("confirms a clean deletion only when the explicit push tip also lacks the path", async () => {
      const calls: string[] = [];
      const backend = new SodaBackend(async (args, _cwd, input) => {
        calls.push(args[0]);
        const responses: Record<string, unknown> = {
          schema: { commands: [{ path: ["submit"], input: {
            flags: ["-f", "-0", "-o", "-p", "-s", "-e", "-b"].map((name) => ({ name })),
          } }] },
          status: { ok: true, data: { summary: { initialized: true, remote: "origin", remoteBranch: "main" }, files: [] } },
          push: { ok: true, data: [{ status: "preview", ahead: 0, remoteTip: "live", upstream: "origin/main" }] },
          files: { ok: true, data: [false, true, null].map((remoteExists, index) => ({
            path: ["deleted", "remote-only", "unknown"][index], remoteExists,
            tracked: false, opened: false, ignored: false, matchesRemoteTip: false,
          })) },
        };
        if (args[0] === "files") {
          assert.deepEqual({ args, input }, {
            args: ["files", "-s", "-r", "live", "-b", "origin/main", "-f", "-", "-0"],
            input: "deleted\0remote-only\0unknown",
          });
        }
        return { stdout: JSON.stringify(responses[args[0]]), stderr: "" };
      });

      assert.deepEqual(
        { published: await backend.getPublishedPaths("/repo", ["deleted", "remote-only", "unknown"]), calls },
        { published: new Set(["deleted"]), calls: ["schema", "status", "push", "files"] },
      );
    });

    it("blocks an unapproved intermediate version but accepts the CRLF hash of an approved blob", async () => {
      const bare = join(TMP, "bare");
      const repo = join(TMP, "repo");
      initBareRepo(bare);
      cloneRepo(bare, repo);
      const backend = new SodaBackend(async (args) => {
        const responses: Record<string, unknown> = {
          schema: { commands: [{ path: ["submit"], input: { flags: ["-f", "-0", "-o"].map((name) => ({ name })) } }] },
          status: { ok: true, data: { summary: { initialized: true, remote: "origin", remoteBranch: "main" } } },
          push: { ok: true, data: [{ status: "preview", ahead: 2, commit: "head", remoteTip: "live", upstream: "origin/main" }] },
          history: { ok: true, data: { head: "head", base: "live", fullHistory: true, remote: "origin", remoteBranch: "main", commits: [
            { files: [
              { path: "blocked", sha256: "wrong" },
              { path: "approved", sha256: "lf", crlfSha256: "crlf" },
              { path: "unreadable", status: "typechange", sha256: null },
            ] },
            { files: [{ path: "blocked", sha256: "right" }] },
          ] } },
        };
        return { stdout: JSON.stringify(responses[args[0]]), stderr: "" };
      });

      const outcome = await backend.checkUnapprovedOutgoingPaths(repo, [
        { path: "blocked", expectedHash: "right" }, { path: "approved", expectedHash: "crlf" },
        { path: "unreadable", expectedHash: null },
      ]);
      assert.deepEqual(
        { paths: outcome.unapprovedPaths, tip: outcome.verifiedTarget?.destinationTipSha },
        { paths: new Set(["blocked", "unreadable"]), tip: "live" },
      );
    });

    it("uses the bound live tip to verify clean tracked paths in one literal batch", async () => {
      const bare = join(TMP, "bare");
      const repo = join(TMP, "repo");
      initBareRepo(bare);
      cloneRepo(bare, repo);
      const calls: string[] = [];
      const backend = new SodaBackend(async (args, _cwd, input) => {
        calls.push(args[0]);
        switch (args[0]) {
          case "schema":
            return { stdout: '{"commands":[{"path":["submit"],"input":{"flags":[{"name":"-f"},{"name":"-0"},{"name":"-o"}]}}]}', stderr: "" };
          case "status":
            return { stdout: '{"ok":true,"data":{"summary":{"initialized":true,"remote":"origin","remoteBranch":"main"},"files":[]}}', stderr: "" };
          case "push":
            return { stdout: '{"ok":true,"data":[{"status":"preview","ahead":0,"remoteTip":"live","upstream":"origin/main"}]}', stderr: "" };
          case "files":
            if (args.includes("live") && input === "skills/[literal].md\0dirty.md") {
              return { stdout: JSON.stringify({ ok: true, data: [
                { path: "skills/[literal].md", tracked: true, opened: false, ignored: false, matchesRemoteTip: true },
                { path: "dirty.md", tracked: true, opened: true, ignored: false, matchesRemoteTip: true },
              ] }), stderr: "" };
            }
        }
        throw new Error(`unexpected command: ${args.join(" ")}`);
      });

      assert.deepEqual(
        { published: await backend.getPublishedPaths(repo, ["skills/[literal].md", "dirty.md"]), calls },
        { published: new Set(["skills/[literal].md"]), calls: ["schema", "status", "push", "files"] },
      );
    });
  });

  it("runs the normal publish flow with the requested paths", async () => {
    const calls: string[][] = [];
    const runner = createMockRunner([
      { ok: true, data: { summary: { opened: 2, ahead: 0 }, files: [openedFile("src/a.ts"), openedFile("b.ts")] } },
      { ok: true, data: { summary: { opened: 2, ahead: 0 }, files: [] } },
      { ok: true, data: { summary: { opened: 2, ahead: 0 }, files: [] } },
      { ok: true, data: { summary: { opened: 2, ahead: 0 }, files: [] } },
      { ok: true, data: { summary: { opened: 0, ahead: 1 }, files: [] } },
      { ok: true, data: { status: "pushed" } },
    ], calls);

    const result = await new SodaBackend(runner).publish("/repo", ["src\\a.ts", "b.ts"], "msg");

    assert.deepEqual(result, { committedPaths: ["src/a.ts", "b.ts"], pushed: true });
    assert.deepEqual(calls, [
      ["status"],
      ["change", "rotunda"],
      ["assign", "-c", "rotunda", "src/a.ts", "b.ts"],
      ["submit", "-c", "rotunda", "-d", "msg"],
      ["status"],
      ["push"],
    ]);
  });

  it("assigns only the paths soda actually opened, skipping no-op writes", async () => {
    const calls: string[][] = [];
    const runner = createMockRunner([
      { ok: true, data: { summary: { opened: 1, ahead: 0 }, files: [openedFile("src/a.ts")] } },
      { ok: true, data: { summary: { opened: 1, ahead: 0 }, files: [] } },
      { ok: true, data: { summary: { opened: 1, ahead: 0 }, files: [] } },
      { ok: true, data: { summary: { opened: 1, ahead: 0 }, files: [] } },
      { ok: true, data: { summary: { opened: 0, ahead: 1 }, files: [] } },
      { ok: true, data: { status: "pushed" } },
    ], calls);

    const result = await new SodaBackend(runner).publish("/repo", ["src\\a.ts", "skills\\noop.md"], "msg");

    assert.deepEqual(result, { committedPaths: ["src/a.ts"], pushed: true });
    assert.deepEqual(calls, [
      ["status"],
      ["change", "rotunda"],
      ["assign", "-c", "rotunda", "src/a.ts"],
      ["submit", "-c", "rotunda", "-d", "msg"],
      ["status"],
      ["push"],
    ]);
  });

  it("skips assign and submit when no rotunda path is opened, pushing when ahead", async () => {
    const calls: string[][] = [];
    const runner = createMockRunner([
      { ok: true, data: { summary: { opened: 1, ahead: 1 }, files: [openedFile("someone/else.ts")] } },
      { ok: true, data: { summary: { opened: 1, ahead: 1 }, files: [] } },
    ], calls);

    await new SodaBackend(runner).publish("/repo", ["skills\\noop.md"], "msg");

    assert.deepEqual(calls, [["status"], ["push"]]);
  });

  it("does nothing when no rotunda path is opened and nothing is ahead", async () => {
    const calls: string[][] = [];
    const runner = createMockRunner([
      { ok: true, data: { summary: { opened: 0, ahead: 0 }, files: [] } },
    ], calls);

    await new SodaBackend(runner).publish("/repo", ["skills\\noop.md"], "msg");

    assert.deepEqual(calls, [["status"]]);
  });

  it("recovers from a prior push by pushing only", async () => {
    const calls: string[][] = [];
    const runner = createMockRunner([
      { ok: true, data: { summary: { opened: 0, ahead: 1 }, files: [] } },
      { ok: true, data: { summary: { opened: 0, ahead: 1 }, files: [] } },
    ], calls);

    await new SodaBackend(runner).publish("/repo", ["src\\a.ts"], "msg");

    assert.deepEqual(calls, [["status"], ["push"]]);
  });

  it("propagates push failures", async () => {
    const calls: string[][] = [];
    const runner = createMockRunner([
      { ok: true, data: { summary: { opened: 2, ahead: 0 }, files: [openedFile("src/a.ts")] } },
      { ok: true, data: { status: "created" } },
      { ok: true, data: { status: "moved" } },
      { ok: true, data: { status: "submitted" } },
      { ok: true, data: { summary: { opened: 0, ahead: 1 }, files: [] } },
      { ok: false, error: "remote rejected" },
    ], calls);

    await assert.rejects(() => new SodaBackend(runner).publish("/repo", ["src\\a.ts"], "msg"), /push failed|remote rejected/);
    assert.deepEqual(calls, [["status"], ["change", "rotunda"], ["assign", "-c", "rotunda", "src/a.ts"], ["submit", "-c", "rotunda", "-d", "msg"], ["status"], ["push"]]);
  });

  it("batches assign so no single spawn argv exceeds the Windows cmdline budget", async () => {
    const paths = Array.from({ length: 200 }, (_, i) =>
      `.claude/skills/group-${String(i % 20).padStart(2, "0")}/nested/path/file-${String(i).padStart(3, "0")}-long-name.md`,
    );
    const singleAssignJoined = ["sd", "assign", "-c", "rotunda", ...paths].join(" ").length;
    assert.ok(
      singleAssignJoined > SODA_ASSIGN_ARGV_JOIN_BUDGET,
      `fixture must exceed budget alone (got ${singleAssignJoined})`,
    );

    const calls: string[][] = [];
    let statusCount = 0;
    const runner: SodaRunner = async (args) => {
      calls.push([...args]);
      if (args[0] === "status") {
        statusCount += 1;
        return {
          stdout: JSON.stringify({
            ok: true,
            data: statusCount === 1
              ? {
                summary: { opened: paths.length, ahead: 0 },
                files: paths.map((path) => openedFile(path)),
              }
              : {
                summary: { opened: 0, ahead: 1 },
                files: [],
              },
          }),
          stderr: "",
        };
      }
      return { stdout: JSON.stringify({ ok: true, data: {} }), stderr: "" };
    };

    await new SodaBackend(runner).publish("/repo", paths, "msg");

    const assignCalls = calls.filter((call) => call[0] === "assign");
    assert.ok(
      assignCalls.length >= 2,
      `expected multiple assign batches for ${paths.length} paths, got ${assignCalls.length}`,
    );

    const assigned: string[] = [];
    for (const call of assignCalls) {
      assert.deepEqual(call.slice(0, 3), ["assign", "-c", "rotunda"]);
      const joined = ["sd", ...call].join(" ").length;
      assert.ok(
        joined <= SODA_ASSIGN_ARGV_JOIN_BUDGET,
        `assign argv joined length ${joined} exceeds budget ${SODA_ASSIGN_ARGV_JOIN_BUDGET}`,
      );
      assigned.push(...call.slice(3));
    }

    assert.deepEqual(assigned.slice().sort(), paths.slice().sort());
    assert.deepEqual(
      calls.filter((call) => call[0] !== "assign"),
      [["status"], ["change", "rotunda"], ["submit", "-c", "rotunda", "-d", "msg"], ["status"], ["push"]],
    );
  });

  it("matches lowercased sd status paths case-insensitively on Windows while preserving intended casing", async () => {
    const calls: string[][] = [];
    const runner = createMockRunner([
      {
        ok: true,
        data: {
          summary: { opened: 2, ahead: 0 },
          files: [
            openedFile(".claude/skills/html/skill.md"),
            openedFile("unrelated/dirty.md"),
          ],
        },
      },
      { ok: true, data: { status: "created" } },
      { ok: true, data: { status: "assigned" } },
      { ok: true, data: { status: "submitted" } },
      {
        ok: true,
        data: {
          summary: { opened: 1, ahead: 1 },
          files: [openedFile("unrelated/dirty.md")],
        },
      },
      { ok: true, data: { status: "pushed" } },
    ], calls);

    const result = await new SodaBackend(runner, "win32").publish(
      "/repo",
      [".claude\\skills\\html\\SKILL.md", "skills\\noop.md"],
      "msg",
    );

    assert.deepEqual(result, { committedPaths: [".claude/skills/html/SKILL.md"], pushed: true });
    assert.deepEqual(calls, [
      ["status"],
      ["change", "rotunda"],
      ["assign", "-c", "rotunda", ".claude/skills/html/SKILL.md"],
      ["submit", "-c", "rotunda", "-d", "msg"],
      ["status"],
      ["push"],
    ]);
  });

  it("stays case-sensitive when matching sd status paths on POSIX", async () => {
    const calls: string[][] = [];
    const runner = createMockRunner([
      {
        ok: true,
        data: {
          summary: { opened: 1, ahead: 0 },
          files: [openedFile(".claude/skills/html/skill.md")],
        },
      },
    ], calls);

    const result = await new SodaBackend(runner, "linux").publish(
      "/repo",
      [".claude/skills/html/SKILL.md"],
      "msg",
    );

    assert.deepEqual(result, { committedPaths: [], pushed: false });
    assert.deepEqual(calls, [["status"]]);
  });

  it("assigns deleted move-source paths omitted by sd status while skipping unchanged paths", async () => {
    const calls: string[][] = [];
    let statusCount = 0;
    const runner: SodaRunner = async (args) => {
      calls.push([...args]);
      if (args[0] === "status") {
        statusCount += 1;
        return {
          stdout: JSON.stringify({
            ok: true,
            data: statusCount === 1
              ? {
                summary: { opened: 1, ahead: 0 },
                files: [{ cl: "default", action: "move", path: "design/system.md", type: "unknown", auto: true }],
              }
              : {
                summary: { opened: 0, ahead: 1 },
                files: [],
              },
          }),
          stderr: "",
        };
      }
      if (args[0] === "diff" && args[1] === "design-system.md") {
        return {
          stdout: JSON.stringify({
            ok: true,
            data: [
              { kind: "meta" },
              { kind: "file", action: "delete", path: "design-system.md" },
            ],
          }),
          stderr: "",
        };
      }
      if (args[0] === "diff" && args[1] === "skills/noop.md") {
        throw new Error("sd diff failed: {\"ok\":false,\"error\":\"soda: no worktree changes for skills/noop.md\"}");
      }
      return { stdout: JSON.stringify({ ok: true, data: {} }), stderr: "" };
    };

    const result = await new SodaBackend(runner, "win32").publish(
      "/repo",
      ["design-system.md", "design\\system.md", "skills\\noop.md"],
      "msg",
    );

    assert.deepEqual(result, { committedPaths: ["design/system.md", "design-system.md"], pushed: true });
    assert.deepEqual(calls, [
      ["status"],
      ["diff", "design-system.md"],
      ["diff", "skills/noop.md"],
      ["change", "rotunda"],
      ["assign", "-c", "rotunda", "design/system.md", "design-system.md"],
      ["submit", "-c", "rotunda", "-d", "msg"],
      ["status"],
      ["push"],
    ]);
  });

  it("fails before pushing when sd submit leaves intended paths uncommitted", async () => {
    const calls: string[][] = [];
    let statusCount = 0;
    const runner: SodaRunner = async (args) => {
      calls.push([...args]);
      if (args[0] === "status") {
        statusCount += 1;
        return {
          stdout: JSON.stringify({
            ok: true,
            data: {
              summary: { opened: 2, ahead: statusCount > 1 ? 1 : 0 },
              files: [openedFile("src/a.ts"), openedFile("unrelated/dirty.md")],
            },
          }),
          stderr: "",
        };
      }
      return { stdout: JSON.stringify({ ok: true, data: {} }), stderr: "" };
    };

    await assert.rejects(
      () => new SodaBackend(runner, "win32").publish("/repo", ["src\\a.ts"], "msg"),
      /left 1 intended file\(s\) uncommitted.*src\/a\.ts.*sd status/i,
    );
    assert.deepEqual(calls, [
      ["status"],
      ["change", "rotunda"],
      ["assign", "-c", "rotunda", "src/a.ts"],
      ["submit", "-c", "rotunda", "-d", "msg"],
      ["status"],
    ]);
  });

  it("fails before pushing when post-submit sd status hides a leftover source behind an unrelated move", async () => {
    const calls: string[][] = [];
    let statusCount = 0;
    const runner: SodaRunner = async (args) => {
      calls.push([...args]);
      if (args[0] === "status") {
        statusCount += 1;
        return {
          stdout: JSON.stringify({
            ok: true,
            data: statusCount === 1
              ? {
                summary: { opened: 2, ahead: 0 },
                files: [
                  openedFile("src/a.ts"),
                  { cl: "default", action: "move", path: "unrelated/copied.md", type: "unknown", auto: true },
                ],
              }
              : {
                summary: { opened: 1, ahead: 1 },
                files: [
                  { cl: "default", action: "move", path: "unrelated/copied.md", type: "unknown", auto: true },
                ],
              },
          }),
          stderr: "",
        };
      }
      if (args[0] === "diff" && args[1] === "src/deleted-source.md") {
        return {
          stdout: JSON.stringify({
            ok: true,
            data: [
              { kind: "meta" },
              { kind: "file", action: "delete", path: "src/deleted-source.md" },
            ],
          }),
          stderr: "",
        };
      }
      if (args[0] === "diff" && args[1] === "src/a.ts") {
        throw new Error('sd diff failed: {"ok":false,"error":"soda: no worktree changes for src/a.ts"}');
      }
      return { stdout: JSON.stringify({ ok: true, data: {} }), stderr: "" };
    };

    await assert.rejects(
      () => new SodaBackend(runner, "win32").publish("/repo", ["src\\a.ts", "src\\deleted-source.md"], "msg"),
      /left 1 intended file\(s\) uncommitted.*src\/deleted-source\.md.*sd status/i,
    );
    assert.equal(calls.some((call) => call[0] === "push"), false);
  });

  it("assigns only move destination when sd status includes oldPath (sd >= 1.12 co-assignment)", async () => {
    const calls: string[][] = [];
    let statusCount = 0;
    const runner: SodaRunner = async (args) => {
      calls.push([...args]);
      if (args[0] === "status") {
        statusCount += 1;
        return {
          stdout: JSON.stringify({
            ok: true,
            data: statusCount === 1
              ? {
                summary: { opened: 1, ahead: 0 },
                files: [
                  {
                    cl: "default",
                    action: "move",
                    oldPath: "design-system.md",
                    path: "design/system.md",
                    type: "unknown",
                    auto: true,
                  },
                ],
              }
              : {
                summary: { opened: 0, ahead: 1 },
                files: [],
              },
          }),
          stderr: "",
        };
      }
      return { stdout: JSON.stringify({ ok: true, data: {} }), stderr: "" };
    };

    const result = await new SodaBackend(runner, "win32").publish(
      "/repo",
      ["design-system.md", "design\\system.md", "skills\\noop.md"],
      "msg",
    );

    assert.deepEqual(result, { committedPaths: ["design-system.md", "design/system.md"], pushed: true });
    assert.deepEqual(calls, [
      ["status"],
      ["change", "rotunda"],
      ["assign", "-c", "rotunda", "design/system.md"],
      ["submit", "-c", "rotunda", "-d", "msg"],
      ["status"],
      ["push"],
    ]);
  });

  it("refuses before submitting when sd status pairs an intended deleted oldPath with an unrelated move destination", async () => {
    const calls: string[][] = [];
    const runner: SodaRunner = async (args) => {
      calls.push([...args]);
      if (args[0] === "status") {
        return {
          stdout: JSON.stringify({
            ok: true,
            data: {
              summary: { opened: 1, ahead: 0 },
              files: [
                {
                  cl: "default",
                  action: "move",
                  oldPath: "design-system.md",
                  path: "unrelated/user-copy.md",
                  type: "unknown",
                  auto: true,
                },
              ],
            },
          }),
          stderr: "",
        };
      }
      return { stdout: JSON.stringify({ ok: true, data: {} }), stderr: "" };
    };

    await assert.rejects(
      () => new SodaBackend(runner, "win32").publish("/repo", ["design-system.md"], "msg"),
      /unrelated move destination.*unrelated\/user-copy\.md/i,
    );
    assert.deepEqual(calls, [["status"]]);
  });

  it("refuses before submitting when sd status pairs an intended move destination with an unrelated deleted oldPath", async () => {
    const calls: string[][] = [];
    const runner: SodaRunner = async (args) => {
      calls.push([...args]);
      if (args[0] === "status") {
        return {
          stdout: JSON.stringify({
            ok: true,
            data: {
              summary: { opened: 1, ahead: 0 },
              files: [
                {
                  cl: "default",
                  action: "move",
                  oldPath: "unrelated/user-deleted.md",
                  path: "config/new-copy.md",
                  type: "unknown",
                  auto: true,
                },
              ],
            },
          }),
          stderr: "",
        };
      }
      return { stdout: JSON.stringify({ ok: true, data: {} }), stderr: "" };
    };

    await assert.rejects(
      () => new SodaBackend(runner, "win32").publish("/repo", ["config\\new-copy.md"], "msg"),
      /unrelated deleted source.*unrelated\/user-deleted\.md/i,
    );
    assert.deepEqual(calls, [["status"]]);
  });

  it("assigns only destination spelling on Windows case-only move (skill.md -> SKILL.md)", async () => {
    const calls: string[][] = [];
    let statusCount = 0;
    const runner: SodaRunner = async (args) => {
      calls.push([...args]);
      if (args[0] === "status") {
        statusCount += 1;
        return {
          stdout: JSON.stringify({
            ok: true,
            data: statusCount === 1
              ? {
                summary: { opened: 1, ahead: 0 },
                files: [
                  {
                    cl: "default",
                    action: "move",
                    oldPath: "config/skill.md",
                    path: "config/SKILL.md",
                    type: "unknown",
                    auto: true,
                  },
                ],
              }
              : {
                summary: { opened: 0, ahead: 1 },
                files: [],
              },
          }),
          stderr: "",
        };
      }
      return { stdout: JSON.stringify({ ok: true, data: {} }), stderr: "" };
    };

    const result = await new SodaBackend(runner, "win32").publish(
      "/repo",
      ["config\\skill.md", "config\\SKILL.md"],
      "msg",
    );

    assert.deepEqual(result, { committedPaths: ["config/skill.md", "config/SKILL.md"], pushed: true });
    assert.deepEqual(calls, [
      ["status"],
      ["change", "rotunda"],
      ["assign", "-c", "rotunda", "config/SKILL.md"],
      ["submit", "-c", "rotunda", "-d", "msg"],
      ["status"],
      ["push"],
    ]);
  });

  it("fails closed before submitting when sd schema push fails or returns malformed output", async () => {
    const bare = join(TMP, "bare-schema-fail");
    const clone = join(TMP, "clone-schema-fail");
    initBareRepo(bare);
    cloneRepo(bare, clone);
    writeFileSync(join(clone, "seed.txt"), "seed\n");
    execFileSync("git", ["add", "."], { cwd: clone });
    execFileSync("git", ["commit", "-m", "seed"], { cwd: clone });
    const branch = execFileSync("git", ["branch", "--show-current"], { cwd: clone, encoding: "utf-8" }).trim();
    execFileSync("git", ["push", "-u", "origin", branch], { cwd: clone });
    const baseSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: clone, encoding: "utf-8" }).trim();

    const makeRunner = (schemaImpl: () => Promise<{ stdout: string; stderr: string }>, calls: string[][]): SodaRunner =>
      async (args) => {
        calls.push([...args]);
        if (args[0] === "status") {
          return {
            stdout: JSON.stringify({
              ok: true,
              data: {
                summary: { opened: 1, ahead: 0, head: baseSha, remote: "origin", remoteBranch: branch },
                files: [{ cl: "default", action: "edit", path: "seed.txt", type: "text", auto: true }],
              },
            }),
            stderr: "",
          };
        }
        if (args[0] === "schema" && args[1] === "push") {
          return schemaImpl();
        }
        return { stdout: JSON.stringify({ ok: true, data: {} }), stderr: "" };
      };

    const throwCalls: string[][] = [];
    await assert.rejects(
      () =>
        new SodaBackend(
          makeRunner(async () => {
            throw new Error("sd schema push crashed");
          }, throwCalls),
          "win32",
        ).publish(clone, ["seed.txt"], "msg", {
          remote: "origin",
          branch,
          destinationTipSha: baseSha,
          outgoingRangeArgs: [`${baseSha}..HEAD`],
          verifiedHeadSha: baseSha,
        }),
      /sd schema push/i,
    );
    assert.equal(throwCalls.some((c) => c[0] === "change" || c[0] === "submit" || c[0] === "push"), false);

    const malformedCalls: string[][] = [];
    await assert.rejects(
      () =>
        new SodaBackend(
          makeRunner(async () => ({ stdout: "{\"unexpected\":true}", stderr: "" }), malformedCalls),
          "win32",
        ).publish(clone, ["seed.txt"], "msg", {
          remote: "origin",
          branch,
          destinationTipSha: baseSha,
          outgoingRangeArgs: [`${baseSha}..HEAD`],
          verifiedHeadSha: baseSha,
        }),
      /sd schema push/i,
    );
    assert.equal(malformedCalls.some((c) => c[0] === "change" || c[0] === "submit" || c[0] === "push"), false);

    const malformedFlagCalls: string[][] = [];
    await assert.rejects(
      () =>
        new SodaBackend(
          makeRunner(
            async () => ({
              stdout: JSON.stringify({ commands: [{ path: ["push"], input: { flags: [{}] } }] }),
              stderr: "",
            }),
            malformedFlagCalls,
          ),
          "win32",
        ).publish(clone, ["seed.txt"], "msg", {
          remote: "origin",
          branch,
          destinationTipSha: baseSha,
          outgoingRangeArgs: [`${baseSha}..HEAD`],
          verifiedHeadSha: baseSha,
        }),
      /sd schema push.*malformed flag/i,
    );
    assert.equal(
      malformedFlagCalls.some((c) => c[0] === "change" || c[0] === "submit" || c[0] === "push"),
      false,
    );
  });

  it("probes sd schema push before final pre-push verification and does not interleave it before sd push", async () => {
    const bare = join(TMP, "bare-schema-order");
    const clone = join(TMP, "clone-schema-order");
    initBareRepo(bare);
    cloneRepo(bare, clone);
    writeFileSync(join(clone, "seed.txt"), "seed\n");
    execFileSync("git", ["add", "."], { cwd: clone });
    execFileSync("git", ["commit", "-m", "seed"], { cwd: clone });
    const branch = execFileSync("git", ["branch", "--show-current"], { cwd: clone, encoding: "utf-8" }).trim();
    execFileSync("git", ["push", "-u", "origin", branch], { cwd: clone });
    const baseSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: clone, encoding: "utf-8" }).trim();
    writeFileSync(join(clone, "seed.txt"), "v2\n");
    execFileSync("git", ["add", "."], { cwd: clone });
    execFileSync("git", ["commit", "-m", "v2"], { cwd: clone });
    const headSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: clone, encoding: "utf-8" }).trim();

    const calls: string[][] = [];
    const runner: SodaRunner = async (args) => {
      calls.push([...args]);
      if (args[0] === "status") {
        return {
          stdout: JSON.stringify({
            ok: true,
            data: {
              summary: { opened: 0, ahead: 1, head: headSha, remote: "origin", remoteBranch: branch },
              files: [],
            },
          }),
          stderr: "",
        };
      }
      if (args[0] === "schema" && args[1] === "push") {
        return {
          stdout: JSON.stringify({
            cliVersion: "1.13.0",
            commands: [{ path: ["push"], input: { flags: [{ name: "-e" }, { name: "-b" }] } }],
          }),
          stderr: "",
        };
      }
      return { stdout: JSON.stringify({ ok: true, data: { status: "pushed" } }), stderr: "" };
    };

    await new SodaBackend(runner, "win32").publish(clone, ["seed.txt"], "msg", {
      remote: "origin",
      branch,
      destinationTipSha: baseSha,
      outgoingRangeArgs: [`${baseSha}..HEAD`],
      verifiedHeadSha: headSha,
    });

    const schemaIdx = calls.findIndex((c) => c[0] === "schema" && c[1] === "push");
    const lastStatusIdx = calls.map((c) => c[0]).lastIndexOf("status");
    const pushIdx = calls.findIndex((c) => c[0] === "push");
    assert.ok(schemaIdx >= 0 && lastStatusIdx > schemaIdx && pushIdx === lastStatusIdx + 1,
      `Expected schema push before final status verification and push immediately after; calls=${JSON.stringify(calls)}`);
  });

  it("falls back to plain sd push when sd schema push lacks -e and -b (sd < 1.12 compatibility)", async () => {
    const bare = join(TMP, "bare-legacy-push");
    const clone = join(TMP, "clone-legacy-push");
    initBareRepo(bare);
    cloneRepo(bare, clone);
    writeFileSync(join(clone, "seed.txt"), "seed\n");
    execFileSync("git", ["add", "."], { cwd: clone });
    execFileSync("git", ["commit", "-m", "seed"], { cwd: clone });
    const branch = execFileSync("git", ["branch", "--show-current"], { cwd: clone, encoding: "utf-8" }).trim();
    execFileSync("git", ["push", "-u", "origin", branch], { cwd: clone });
    const baseSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: clone, encoding: "utf-8" }).trim();
    writeFileSync(join(clone, "seed.txt"), "v2\n");
    execFileSync("git", ["add", "."], { cwd: clone });
    execFileSync("git", ["commit", "-m", "v2"], { cwd: clone });
    const headSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: clone, encoding: "utf-8" }).trim();

    const calls: string[][] = [];
    const runner: SodaRunner = async (args) => {
      calls.push([...args]);
      if (args[0] === "status") {
        return {
          stdout: JSON.stringify({
            ok: true,
            data: {
              summary: { opened: 0, ahead: 1, head: headSha, remote: "origin", remoteBranch: branch },
              files: [],
            },
          }),
          stderr: "",
        };
      }
      if (args[0] === "schema" && args[1] === "push") {
        return {
          stdout: JSON.stringify({
            cliVersion: "1.9.2",
            commands: [{ path: ["push"], input: { flags: [{ name: "-r" }, { name: "-t" }, { name: "-f" }, { name: "-n" }] } }],
          }),
          stderr: "",
        };
      }
      return { stdout: JSON.stringify({ ok: true, data: { status: "pushed" } }), stderr: "" };
    };

    const result = await new SodaBackend(runner, "win32").publish(clone, ["seed.txt"], "msg", {
      remote: "origin",
      branch,
      destinationTipSha: baseSha,
      outgoingRangeArgs: [`${baseSha}..HEAD`],
      verifiedHeadSha: headSha,
    });
    assert.deepEqual(result, { committedPaths: [], pushed: true });
    assert.equal(calls.some((call) => call[0] === "schema" && call[1] === "push"), true);
    assert.deepEqual(calls.find((call) => call[0] === "push"), ["push"]);
  });

  it("passes -e none and -b <remote>/<branch> when sd schema push advertises lease flags on an absent remote branch", async () => {
    const bare = join(TMP, "bare-absent-push");
    const clone = join(TMP, "clone-absent-push");
    initBareRepo(bare);
    cloneRepo(bare, clone);
    writeFileSync(join(clone, "seed.txt"), "seed\n");
    execFileSync("git", ["add", "."], { cwd: clone });
    execFileSync("git", ["commit", "-m", "seed"], { cwd: clone });
    const branch = execFileSync("git", ["branch", "--show-current"], { cwd: clone, encoding: "utf-8" }).trim();
    const headSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: clone, encoding: "utf-8" }).trim();

    const calls: string[][] = [];
    const runner: SodaRunner = async (args) => {
      calls.push([...args]);
      if (args[0] === "status") {
        return {
          stdout: JSON.stringify({
            ok: true,
            data: {
              summary: { opened: 0, ahead: 1, head: headSha, remote: "origin", remoteBranch: branch },
              files: [],
            },
          }),
          stderr: "",
        };
      }
      if (args[0] === "schema" && args[1] === "push") {
        return {
          stdout: JSON.stringify({
            cliVersion: "1.13.0",
            commands: [{ path: ["push"], input: { flags: [{ name: "-r" }, { name: "-e" }, { name: "-b" }] } }],
          }),
          stderr: "",
        };
      }
      return { stdout: JSON.stringify({ ok: true, data: { status: "pushed" } }), stderr: "" };
    };

    const result = await new SodaBackend(runner, "win32").publish(clone, ["seed.txt"], "msg", {
      remote: "origin",
      branch,
      destinationTipSha: null,
      outgoingRangeArgs: ["HEAD"],
      verifiedHeadSha: headSha,
    });
    assert.deepEqual(result, { committedPaths: [], pushed: true });
    assert.equal(calls.some((call) => call[0] === "schema" && call[1] === "push"), true);
    assert.deepEqual(calls.find((call) => call[0] === "push"), ["push", "-e", "none", "-b", `origin/${branch}`]);
  });

  it("returns structured PublishResult for no-op, push-only, and committed publishes", async () => {
    const noopRunner = createMockRunner([
      { ok: true, data: { summary: { opened: 0, ahead: 0 }, files: [] } },
    ], []);
    const noopResult = await new SodaBackend(noopRunner, "win32").publish("/repo", ["skills\\noop.md"], "msg");
    assert.deepEqual(noopResult, { committedPaths: [], pushed: false });

    const pushOnlyRunner = createMockRunner([
      { ok: true, data: { summary: { opened: 0, ahead: 1 }, files: [] } },
      { ok: true, data: { status: "pushed" } },
    ], []);
    const pushOnlyResult = await new SodaBackend(pushOnlyRunner, "win32").publish("/repo", ["skills\\noop.md"], "msg");
    assert.deepEqual(pushOnlyResult, { committedPaths: [], pushed: true });
  });
});

describe("SodaBackend.pull", () => {
  // `sd pull` returns `data` as an array of per-branch reconcile outcomes.
  // A pull only brings remote changes into the working tree when an outcome
  // advanced it, which soda reports via the `worktreeUpdated` flag.
  it("returns true when a branch fast-forwards and advances the worktree", async () => {
    const calls: string[][] = [];
    const runner = createMockRunner([
      { ok: true, data: [{ status: "fast-forward", branch: "main", upstream: "origin/main", worktreeUpdated: true }] },
    ], calls);

    assert.equal(await new SodaBackend(runner).pull("/repo"), true);
    assert.deepEqual(calls, [["pull"]]);
  });

  it("returns false when pull reports up to date", async () => {
    const calls: string[][] = [];
    const runner = createMockRunner([
      { ok: true, data: [{ status: "up-to-date", branch: "main", upstream: "origin/main", worktreeUpdated: false }] },
    ], calls);

    assert.equal(await new SodaBackend(runner).pull("/repo"), false);
    assert.deepEqual(calls, [["pull"]]);
  });

  it("returns false when the local branch is ahead (nothing fetched)", async () => {
    const calls: string[][] = [];
    const runner = createMockRunner([
      { ok: true, data: [{ status: "ahead", branch: "main", upstream: "origin/main", worktreeUpdated: false }] },
    ], calls);

    assert.equal(await new SodaBackend(runner).pull("/repo"), false);
    assert.deepEqual(calls, [["pull"]]);
  });

  it("propagates pull failures", async () => {
    const calls: string[][] = [];
    const runner = createMockRunner([
      { ok: false, error: "no upstream" },
    ], calls);

    await assert.rejects(() => new SodaBackend(runner).pull("/repo"), /pull failed|no upstream/);
    assert.deepEqual(calls, [["pull"]]);
  });
});

describe("GitBackend.publish", () => {
  it("commits and pushes the specified paths to the remote", async () => {
    const bare = join(TMP, "bare");
    const clone = join(TMP, "clone");

    initBareRepo(bare);
    cloneRepo(bare, clone);

    writeFileSync(join(clone, "file.txt"), "hello\n");

    await new GitBackend().publish(clone, ["file.txt"], "msg");

    const subject = execFileSync("git", ["log", "-1", "--pretty=%s"], { cwd: clone }).toString().trim();
    assert.equal(subject, "msg");

    const content = execFileSync("git", ["show", "HEAD:file.txt"], { cwd: clone }).toString();
    assert.equal(content.replace(/\r\n/g, "\n"), "hello\n");

    const branch = execFileSync("git", ["branch", "--show-current"], { cwd: clone }).toString().trim();
    const cloneHead = execFileSync("git", ["rev-parse", "HEAD"], { cwd: clone }).toString().trim();
    const remoteHead = execFileSync("git", ["--git-dir=" + bare, "rev-parse", `refs/heads/${branch}`], {
      cwd: clone,
    })
      .toString()
      .trim();
    assert.equal(remoteHead, cloneHead);
  });
});

describe("GitBackend.pull", () => {
  it("pulls new changes from the remote into another clone", async () => {
    const bare = join(TMP, "bare");
    const cloneA = join(TMP, "clone-a");
    const cloneB = join(TMP, "clone-b");

    initBareRepo(bare);
    cloneRepo(bare, cloneA);

    writeFileSync(join(cloneA, "seed.txt"), "seed\n");
    execFileSync("git", ["add", "."], { cwd: cloneA });
    execFileSync("git", ["commit", "-m", "seed"], { cwd: cloneA });
    execFileSync("git", ["push"], { cwd: cloneA });

    cloneRepo(bare, cloneB);

    writeFileSync(join(cloneA, "new-file.txt"), "from A\n");
    execFileSync("git", ["add", "."], { cwd: cloneA });
    execFileSync("git", ["commit", "-m", "add new file"], { cwd: cloneA });
    execFileSync("git", ["push"], { cwd: cloneA });

    const pulled = await new GitBackend().pull(cloneB);
    assert.equal(pulled, true);

    const content = readFileSync(join(cloneB, "new-file.txt"), "utf-8");
    assert.equal(content.replace(/\r\n/g, "\n"), "from A\n");
  });
});

describe("soda self-update detection hardening", () => {
  it("treats local soda markers as managed even when status probe fails", async () => {
    const backend = await resolveSelfUpdateBackend("repo", async () => {
      throw new Error("spawn sd ENOENT");
    }, () => true);
    assert.ok(backend instanceof SodaBackend);
  });

  it("stays on git when status and markers are both negative", async () => {
    const backend = await resolveSelfUpdateBackend("repo", async () => {
      return { stdout: JSON.stringify({ ok: true, data: { summary: { initialized: false } } }), stderr: "" };
    }, () => false);
    assert.ok(backend instanceof GitBackend);
  });

  it("recognizes soda interlock text", () => {
    assert.equal(
      isSodaGitInterlockError("soda: raw git commit blocked in this sd-powered repo"),
      true,
    );
  });
});
