import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { promisify } from "node:util";

/**
 * Builds dist/cli.js once, before any test file runs. Files run in parallel and several run the
 * built CLI: building it in each of them would rewrite it while another file executes it.
 */
export default async function setup(): Promise<void> {
  await promisify(execFile)(process.execPath, ["esbuild.config.mjs"], { cwd: resolve("."), timeout: 60_000 });
}
