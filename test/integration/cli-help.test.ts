import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { it } from "node:test";

it("renders sync help without loading command implementations", () => {
  const guard = `
    import { registerHooks } from "node:module";

    registerHooks({
      resolve(specifier, context, nextResolve) {
        if (specifier.startsWith("./commands/")) {
          throw new Error("Help loaded a command: " + specifier);
        }
        return nextResolve(specifier, context);
      },
    });
  `;
  const output = execFileSync(process.execPath, [
    "--import", "tsx",
    "--import", `data:text/javascript,${encodeURIComponent(guard)}`,
    join("src", "cli.ts"), "sync", "--help",
  ], { cwd: join(import.meta.dirname, "..", ".."), encoding: "utf8" });

  assert.match(output, /Usage: rotunda sync \[options\]/);
  assert.match(output, /-y, --yes\s+Sync all non-conflicting changes without review/);
});
