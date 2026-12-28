import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProcessResult, ProcessRunner } from "../../domain/verification/checks.js";
import { verifyScriptPath, type VerifyScript } from "../../domain/verification/verify-script.js";
import { posixShell } from "../platform/process/posix-shell.js";

/** Mutation campaigns and end-to-end suites can take long; one step never runs unbounded. */
const stepTimeoutMs = 2 * 60 * 60_000;

export class NodeVerifyScript implements VerifyScript {
  public constructor(private readonly process: ProcessRunner) {}

  public async read(root: string): Promise<string | null> {
    try {
      return await readFile(join(root, verifyScriptPath), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }

  public async step(root: string, id: string, signal?: AbortSignal, body?: string): Promise<ProcessResult> {
    const run = (script: string) => this.process.run(posixShell(), [script, "--step", id], {
      cwd: root,
      timeoutMs: stepTimeoutMs,
      ...(signal === undefined ? {} : { signal }),
    });
    if (body === undefined) return await run(verifyScriptPath);
    const directory = await mkdtemp(join(tmpdir(), "railguard-verify-"));
    try {
      const script = join(directory, "verify.sh");
      await writeFile(script, body);
      return await run(script);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
}
