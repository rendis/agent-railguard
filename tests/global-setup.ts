import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { promisify } from "node:util";

const execute = promisify(execFile);

/**
 * Builds dist/cli.js once, before any test file runs. Files run in parallel and several run the
 * built CLI: building it in each of them would rewrite it while another file executes it.
 */
export default async function setup(): Promise<void> {
  await execute(process.execPath, ["esbuild.config.mjs"], { cwd: resolve("."), timeout: 60_000 });
  // On Linux Go keeps its build cache under XDG_CACHE_HOME, which many tests replace with an empty
  // directory. Without the machine's cache each of them would compile the standard library again.
  process.env.GOCACHE ??= await execute("go", ["env", "GOCACHE"]).then(({ stdout }) => stdout.trim(), () => undefined);
}
