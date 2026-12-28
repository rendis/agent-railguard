import type { Command } from "commander";
import { createDefaultApplication } from "../application/composition-root.js";
import { createInteractionRuntime, InvalidRemovalError } from "../interaction/interaction-session.js";
import type { CommandName } from "../interaction/public-output.js";
import { errorMessage } from "../shared/error-message.js";
import type { CommandResultEnvelope } from "./command-result.js";
import { followConfiguration } from "./connect.js";
import { exitCodeForVerdict } from "./exit-codes.js";
import {
  CommandInputError,
  runProductCommand,
  type ProductCommandRequest,
} from "./command-runner.js";
import {
  baseFrom,
  gitHookFrom,
  outputFormat,
  rootFrom,
  sourceFrom,
} from "./options.js";
import {
  internalErrorResult,
  correctInputStep,
  invalidInputResult,
  renderProgress,
  renderResult,
  type OutputFormat,
} from "./output.js";
import {
  encodeVerificationReport,
  label,
  renderVerificationReport,
  verificationExitCode,
} from "./verification-output.js";

export async function invoke(
  commandName: CommandName,
  command: Command,
  request: (
    options: Readonly<Record<string, unknown>>,
  ) => ProductCommandRequest,
): Promise<void> {
  const options = command.optsWithGlobals() as Readonly<Record<string, unknown>>;
  let format: OutputFormat = "text";
  try {
    format = outputFormat(options);
    await executeProduct(request(options), format, sourceFrom(options));
  } catch (error) {
    writeResult(
      isInputError(error)
        ? invalidInputResult(commandName, errorMessage(error), nextStep(error))
        : internalErrorResult(commandName, errorMessage(error)),
      format,
    );
  }
}

/**
 * Runs a command that writes its own report instead of a command-result envelope. Invalid input
 * still exits 2 like every other command; anything else reaches the internal-error handler.
 */
export async function direct(action: () => Promise<void>): Promise<void> {
  try {
    await action();
  } catch (error) {
    if (!isInputError(error)) throw error;
    process.stderr.write(`${errorMessage(error)}\n${nextStep(error)}\n`);
    process.exitCode = 2;
  }
}

async function executeProduct(
  request: ProductCommandRequest,
  format: OutputFormat,
  sourcePath: string | undefined,
): Promise<void> {
  const runtime = await createInteractionRuntime({
    ...(sourcePath === undefined ? {} : { sourcePath }),
  });
  let governed = false;
  const unsubscribe = runtime.session.subscribe(({ event, snapshot }) => {
    governed ||= snapshot.repository?.scope === "repositories";
    if (format !== "text") return;
    const progress = renderProgress(event);
    if (progress !== null) process.stderr.write(progress);
  });
  try {
    const result = await runProductCommand(runtime, request);
    const { lines, failed } = "root" in request && result.receipt !== null && result.exit_code === 0
      ? await followConfiguration(request.root, governed) : { lines: [], failed: [] };
    writeResult(failed.length === 0 ? result : withoutConnection(result, failed), format);
    const others = lines.filter((line) => !failed.includes(line));
    if (others.length > 0) (format === "text" ? process.stdout : process.stderr).write(`${others.join("\n")}\n`);
  } finally {
    unsubscribe();
    await runtime.dispose();
  }
}

/** The configuration was applied, but Git does not run it everywhere it should. */
function withoutConnection(result: CommandResultEnvelope, failed: readonly string[]): CommandResultEnvelope {
  const verdict = "READINESS_BLOCKED";
  return {
    ...result, verdict, exit_code: exitCodeForVerdict(verdict),
    diagnostics: [...result.diagnostics, {
      code: "connection.incomplete",
      severity: "blocked",
      location: null,
      message: "The configuration was applied, but the hooks of some repositories could not follow it.",
      evidence: failed,
      impact: "Their commits and pushes keep the hooks they had, or have none.",
      action: "Solve what each one says and run railguard connect in this folder.",
    }],
  };
}

function writeResult(result: CommandResultEnvelope, format: OutputFormat): void {
  process.stdout.write(renderResult(result, format));
  process.exitCode = result.exit_code;
}

export async function runVerification(stage: "check" | "verify", command: Command): Promise<void> {
  const options = command.optsWithGlobals() as Readonly<Record<string, unknown>>;
  const format = outputFormat(options);
  const plain = options.plain === true || !process.stdout.isTTY;
  const sourcePath = sourceFrom(options);
  const root = rootFrom(options);
  const base = baseFrom(options);
  const gitHook = gitHookFrom(options);
  const changed = stage === "check" || options.changed === true || options.staged === true;
  const runtime = await createDefaultApplication({
    ...(sourcePath === undefined ? {} : { sourcePath }),
  });
  try {
    const report = await runtime.verification.run(
      {
        root,
        stage,
        changed,
        staged: options.staged === true,
        ...(gitHook === undefined ? {} : { gitHook, ifEnabled: options.ifEnabled === true }),
        ...(base === undefined ? {} : { base }),
      },
      (event) => {
        if (format !== "text" || !process.stderr.isTTY) return;
        if (event.type === "started") process.stderr.write(`› ${label(event)}\n`);
      },
    );
    process.stdout.write(
      format === "text" ? renderVerificationReport(report, plain) : encodeVerificationReport(report),
    );
    process.exitCode = verificationExitCode(report);
  } finally {
    await runtime.dispose();
  }
}

function isInputError(error: unknown): boolean {
  if (error instanceof CommandInputError || error instanceof InvalidRemovalError) {
    return true;
  }
  if (error !== null && typeof error === "object" && "code" in error) {
    return ["ENOENT", "EEXIST", "EISDIR", "ENOTDIR"].includes(String(error.code));
  }
  return false;
}

function nextStep(error: unknown): string {
  return error instanceof CommandInputError && error.nextStep !== undefined ? error.nextStep : correctInputStep;
}
