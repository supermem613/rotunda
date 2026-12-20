// Cross-platform test runner — expands globs and runs test files concurrently
// Expands globs before invoking node:test so the same command shape works
// consistently across shells.
//
// TENET: tests must be hermetic and produce identical results locally and in CI.
// To enforce that, this runner stubs HOME/USERPROFILE to a throwaway directory
// before spawning each test process, so any test that accidentally reads the
// developer's real ~/.rotunda.json (or any other dotfile) fails the same way
// it would in CI — where no such file exists. Without this, a developer's
// local state can silently mask a regression that only surfaces in CI.
import { readdirSync, mkdtempSync, rmSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";
import { minimatch } from "minimatch";
import { spawn } from "node:child_process";

const pattern = process.argv[2] || "test/**/*.test.ts";
const baseDir = pattern.split(/[/\\]/)[0] || ".";
const files = readdirSync(baseDir, { recursive: true })
  .map((f) => join(baseDir, f).split("\\").join("/"))
  .filter((f) => minimatch(f, pattern));

if (files.length === 0) {
  console.error(`No test files found matching: ${pattern}`);
  process.exitCode = 1;
} else {
  // Set ROTUNDA_TEST_REAL_HOME=1 to opt out of isolation and share the real home.
  const realHome = Boolean(process.env.ROTUNDA_TEST_REAL_HOME);

  // 713 s was the FULL serial run on 32 logical CPUs. Five publish groups plus
  // Git, auto-pull and add/remove give eight long groups. This is concurrency
  // bounded at eight; it does not claim measured optimality.
  const workerCount = realHome
    ? 1
    : Math.min(files.length, availableParallelism(), 8);

  // Run each test file in its own top-level Node process, and critically
  // invoke node:test in-process via auto-start (no `--test` flag) with an
  // explicit TAP reporter. The `--test` flag spawns a worker subprocess for the
  // file and multiplexes test events back to the parent over a V8-serialized
  // pipe; on the GitHub Windows runner that pipe intermittently fails with
  // "Unable to deserialize cloned data due to invalid or unsupported version"
  // as an uncaughtException inside node:internal/test_runner/runner. Dropping
  // `--test` and relying on node:test's auto-start (triggered by the file's
  // `import { describe, it } from "node:test"`) keeps the entire run in one
  // process, so there is no IPC channel to corrupt. `--test-reporter=tap`
  // preserves the TAP output this runner parses for the aggregate summary.
  function parseCount(stdout, name) {
    return parseInt((stdout.match(new RegExp(`^# ${name} (\\d+)`, "m")) ?? [])[1] ?? "0", 10);
  }

  async function runFile(file) {
    let sandboxHome = null;
    let stdout = "";
    let failed = false;
    const onError = (error) => {
      console.error(`${file}: ${error instanceof Error ? error.message : String(error)}`);
      failed = true;
    };

    try {
      if (!realHome) {
        sandboxHome = mkdtempSync(join(tmpdir(), "rotunda-test-home-"));
      }

      const env = { ...process.env };
      if (sandboxHome) {
        env.HOME = sandboxHome;
        env.USERPROFILE = sandboxHome;
      }

      await new Promise((resolve) => {
        const child = spawn(
          process.execPath,
          ["--import", "tsx", "--test-reporter=tap", file],
          { env, stdio: ["ignore", "pipe", "inherit"] },
        );

        if (child.stdout) {
          child.stdout.setEncoding("utf8");
          child.stdout.on("data", (chunk) => {
            stdout += chunk;
          });
          child.stdout.once("error", onError);
        }
        child.once("error", onError);
        child.once("close", (code, signal) => {
          if (code !== 0 || signal !== null) {
            onError(new Error(
              signal
                ? `process exited via signal ${signal}`
                : `process exited with code ${code}`,
            ));
          }
          resolve();
        });
      });
    } catch (error) {
      onError(error);
    } finally {
      if (sandboxHome) {
        try {
          rmSync(sandboxHome, { recursive: true, force: true });
        } catch (error) {
          onError(error);
        }
      }
    }

    return { stdout, failed };
  }

  const results = new Array(files.length);
  const fileIterator = files.entries();

  let exitCode = 0;
  let totalTests = 0;
  let totalPass = 0;
  let totalFail = 0;
  const failedFiles = [];
  let nextOutput = 0;

  function flushResults() {
    while (nextOutput < results.length && results[nextOutput]) {
      const result = results[nextOutput];
      process.stdout.write(result.stdout);
      const tests = parseCount(result.stdout, "tests");
      const pass = parseCount(result.stdout, "pass");
      const fail = parseCount(result.stdout, "fail");
      const syntheticFailure = result.failed && fail === 0;
      const fileFailed = result.failed || fail > 0;

      totalTests += tests;
      totalPass += pass;
      totalFail += fail;
      if (syntheticFailure) {
        totalFail += 1;
      }
      if (fileFailed) {
        failedFiles.push(files[nextOutput]);
      }
      results[nextOutput] = undefined;
      nextOutput += 1;
    }
  }

  async function worker() {
    for (const [index, file] of fileIterator) {
      results[index] = await runFile(file);
      flushResults();
    }
  }

  await Promise.all(Array.from({ length: workerCount }, () => worker()));

  console.log(`\n# AGGREGATE: tests ${totalTests} | pass ${totalPass} | fail ${totalFail}`);
  if (failedFiles.length) {
    console.log(`# Failed files:\n${failedFiles.map((file) => `#   ${file}`).join("\n")}`);
    exitCode = 1;
  }
  process.exitCode = exitCode;
}
