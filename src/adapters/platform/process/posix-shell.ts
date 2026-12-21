import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { ProcessOptions, ProcessResult, ProcessRunner } from "../../../domain/verification/checks.js";

let windowsShell: string | undefined;

/** A POSIX shell: `sh`, or on Windows the `sh.exe` that Git for Windows installs next to git. */
export function posixShell(platform: NodeJS.Platform = process.platform): string {
  if (platform !== "win32") return "sh";
  windowsShell ??= findWindowsShell();
  return windowsShell;
}

/** Git for Windows can truncate a -c argument or collapse backslashes in it. */
export async function runShell(
  runner: ProcessRunner,
  body: string,
  options: ProcessOptions,
  args: readonly string[] = [],
): Promise<ProcessResult> {
  if (process.platform !== "win32") {
    return runner.run("sh", ["-c", body, "sh", ...args], options);
  }
  const directory = await mkdtemp(join(tmpdir(), "railguard-shell-"));
  try {
    const script = join(directory, "check.sh");
    await writeFile(script, body, { flag: "wx" });
    return await runner.run(posixShell(), [script, ...args], options);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/**
 * The command and leading arguments that run an executable POSIX shell script. Windows does not
 * run a script by itself, so there it goes through the shell.
 */
export function posixScript(script: string, platform: NodeJS.Platform = process.platform): {
  readonly command: string;
  readonly args: readonly string[];
} {
  return platform === "win32" ? { command: posixShell(platform), args: [script] } : { command: script, args: [] };
}

function findWindowsShell(): string {
  const configured = process.env.RAILGUARD_SH;
  if (configured) return configured;
  try {
    // `git --exec-path` is <git root>/<mingw64|clangarm64>/libexec/git-core.
    const root = resolve(execFileSync("git", ["--exec-path"], { encoding: "utf8" }).trim(), "..", "..", "..");
    for (const candidate of [join(root, "bin", "sh.exe"), join(root, "usr", "bin", "sh.exe")]) {
      if (existsSync(candidate)) return candidate;
    }
  } catch {
    // Fall through to sh on PATH.
  }
  return "sh";
}
