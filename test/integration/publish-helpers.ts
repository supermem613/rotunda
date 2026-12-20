import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import spawn from "cross-spawn";

export function isSodaAvailable(): boolean {
  const probe = spawn.sync("sd", ["-V"], { encoding: "utf-8" });
  return probe.status === 0;
}

export function hasSodaFlag(command: string, name: string): boolean {
  const probe = spawn.sync("sd", ["schema", command], { encoding: "utf-8" });
  if (probe.status !== 0) {
    return false;
  }
  const schema = JSON.parse(probe.stdout) as { commands: Array<{
    path: string[];
    input: { flags: Array<{ name: string }> };
  }> };
  return schema.commands.some((entry) => entry.path.join(" ") === command &&
    entry.input.flags.some((flag) => flag.name === name));
}

export const hasSodaSubmitFlag = (name: string) => hasSodaFlag("submit", name);

export function runSoda(args: string[], cwd: string): string {
  const res = spawn.sync("sd", args, { cwd, encoding: "utf-8" });
  if (res.status !== 0) {
    throw new Error(`sd ${args.join(" ")} failed (${res.status}): ${res.stdout ?? ""} ${res.stderr ?? ""}`);
  }
  return res.stdout ?? "";
}

const CLI_ENTRY = join(import.meta.dirname, "..", "..", "src", "cli.ts");
const REPO_ROOT = join(import.meta.dirname, "..", "..");

export function runCliWithStatus(args: string[], dotfilesPath: string): { status: number | null; output: string } {
  const home = join(dirname(dotfilesPath), "home");
  mkdirSync(home, { recursive: true });
  writeFileSync(
    join(home, ".rotunda.json"),
    JSON.stringify({ version: 1, dotfilesRepo: dotfilesPath, cdShell: null }, null, 2),
  );
  const result = spawnSync(
    process.execPath,
    ["--import", "tsx", CLI_ENTRY, ...args],
    {
      cwd: REPO_ROOT,
      encoding: "utf-8",
      timeout: 30_000,
      env: { ...process.env, HOME: home, USERPROFILE: home },
    },
  );
  return {
    status: result.status,
    output: (result.stdout ?? "") + (result.stderr ?? ""),
  };
}
