import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import type { ProcessOptions, ProcessResult, ProcessRunner } from "../../../domain/verification/checks.js";

const maximumOutputBytes = 8 * 1024 * 1024;

/**
 * Variables through which Git points a process at one repository, as `git rev-parse
 * --local-env-vars` lists them. Git sets some of them for its hooks.
 */
export const gitRepositoryVariables = Object.freeze([
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_CONFIG",
  "GIT_CONFIG_PARAMETERS",
  "GIT_CONFIG_COUNT",
  "GIT_OBJECT_DIRECTORY",
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_IMPLICIT_WORK_TREE",
  "GIT_GRAFT_FILE",
  "GIT_INDEX_FILE",
  "GIT_NO_REPLACE_OBJECTS",
  "GIT_REPLACE_REF_BASE",
  "GIT_PREFIX",
  "GIT_SHALLOW_FILE",
  "GIT_COMMON_DIR",
]);

/** The environment without Git's repository variables, so Git finds the repository from the working directory. */
export function withoutGitRepository(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const clean = { ...environment };
  for (const name of gitRepositoryVariables) delete clean[name];
  return clean;
}

/** Live process groups this runner started, so a signal that ends Railguard ends them too. */
const groups = new Set<number>();
let forwarding = false;

function killGroup(pid: number): void {
  try {
    if (process.platform === "win32") spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true }).on("error", () => undefined);
    else process.kill(-pid, "SIGKILL");
  } catch {
    // The group already ended.
  }
}

/**
 * A command runs in a process group of its own, so a timeout or an abort ends every process it
 * started (a shell's children included), not only the first one. The group no longer receives the
 * terminal's signals, so Railguard passes an interrupt or termination on to the groups it started.
 */
function forwardSignals(): void {
  if (forwarding || process.platform === "win32") return;
  forwarding = true;
  process.on("exit", () => {
    for (const pid of groups) killGroup(pid);
  });
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.once(signal, () => {
      for (const pid of groups) killGroup(pid);
      // The default action then ends Railguard as the signal would have.
      if (process.listenerCount(signal) === 0) process.kill(process.pid, signal);
    });
  }
}

/** The last bytes of a stream, from the first whole line on, and how many were left out before them. */
class Tail {
  #chunks: Buffer[] = [];
  #size = 0;
  #dropped = 0;

  public push(chunk: Buffer): void {
    this.#chunks.push(chunk);
    this.#size += chunk.byteLength;
    while (this.#size > maximumOutputBytes && this.#chunks.length > 1) {
      const first = this.#chunks.shift()!;
      this.#size -= first.byteLength;
      this.#dropped += first.byteLength;
    }
  }

  public text(): { readonly text: string; readonly dropped: number } {
    let buffer = Buffer.concat(this.#chunks);
    let dropped = this.#dropped;
    if (buffer.byteLength > maximumOutputBytes) {
      dropped += buffer.byteLength - maximumOutputBytes;
      buffer = buffer.subarray(buffer.byteLength - maximumOutputBytes);
    }
    if (dropped > 0) {
      const newline = buffer.indexOf(10);
      dropped += newline + 1;
      buffer = buffer.subarray(newline + 1);
    }
    return { text: buffer.toString("utf8"), dropped };
  }
}

/** Splits a stream into whole lines, also when a character or a very long line spans many chunks. */
class Lines {
  readonly #decoder = new StringDecoder("utf8");
  #partial = "";

  public constructor(private readonly reader: (line: string) => void) {}

  public push(chunk: Buffer): void {
    const lines = this.#decoder.write(chunk).split("\n");
    const last = lines.pop() ?? "";
    for (const line of lines) {
      const whole = this.#partial + line;
      this.#partial = "";
      this.reader(whole);
    }
    this.#partial += last;
  }

  public end(): void {
    const last = this.#partial + this.#decoder.end();
    this.#partial = "";
    if (last) this.reader(last);
  }
}

/** Runs a command without a shell, capturing the end of its output. */
export class NodeProcessRunner implements ProcessRunner {
  /** `environment` is read on every run; without it a command inherits this process's environment. */
  public constructor(private readonly environment?: () => NodeJS.ProcessEnv) {}

  public async run(
    command: string,
    args: readonly string[],
    options: ProcessOptions,
  ): Promise<ProcessResult> {
    forwardSignals();
    return await new Promise((resolve, reject) => {
      const stdout = new Tail();
      const stderr = new Tail();
      const lines = options.onLine === undefined ? null : new Lines(options.onLine);
      let failure: { readonly error: unknown } | null = null;
      let timedOut = false;
      let settled = false;
      const child = spawn(command, [...args], {
        cwd: options.cwd,
        ...(this.environment === undefined && options.env === undefined
          ? {}
          : { env: { ...(this.environment?.() ?? process.env), ...options.env } }),
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        detached: process.platform !== "win32",
      });
      if (child.pid !== undefined) groups.add(child.pid);
      child.stdout.on("data", (chunk: Buffer) => {
        if (lines === null) stdout.push(chunk);
        else read(() => lines.push(chunk));
      });
      child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
      let drain: NodeJS.Timeout | null = null;
      const stop = () => {
        if (child.pid !== undefined) killGroup(child.pid);
        else child.kill("SIGKILL");
        // A process that left the group can hold the pipes open; stop waiting for it.
        drain ??= setTimeout(() => finish(null), 5_000);
      };
      /** A reader that fails ends the command, and its error is the one the caller gets. */
      const read = (step: () => void) => {
        if (failure !== null) return;
        try {
          step();
        } catch (error) {
          failure = { error };
          stop();
        }
      };
      const timer = options.timeoutMs === undefined
        ? null
        : setTimeout(() => {
            timedOut = true;
            stop();
          }, options.timeoutMs);
      const abort = () => stop();
      options.signal?.addEventListener("abort", abort, { once: true });
      if (options.signal?.aborted === true) stop();
      function finish(exitCode: number | null, extra = "") {
        if (settled) return;
        settled = true;
        if (timer !== null) clearTimeout(timer);
        if (drain !== null) clearTimeout(drain);
        options.signal?.removeEventListener("abort", abort);
        if (child.pid !== undefined) groups.delete(child.pid);
        // A command that was cut off can leave half a line.
        if (lines !== null && exitCode !== null) read(() => lines.end());
        if (failure !== null) {
          reject(failure.error);
          return;
        }
        const out = stdout.text();
        const err = stderr.text();
        const dropped = out.dropped + err.dropped;
        resolve(Object.freeze({
          exitCode,
          ...(out.dropped > 0 ? { stdout: null, stdoutTail: out.text } : { stdout: out.text }),
          stderr: `${dropped > 0 ? `[${dropped} earlier bytes of output were left out]\n` : ""}${err.text}${extra}`,
          timedOut,
        }));
      }
      child.on("error", (error) => finish(null, error.message));
      child.on("close", (code) => finish(timedOut || options.signal?.aborted === true ? null : code));
    });
  }
}
