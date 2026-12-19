import { realpath, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { Command } from "commander";
import { createDefaultApplication, createLocalRecords } from "../application/composition-root.js";
import {
  encodePublicPlan,
  PublicPlanValidationError,
} from "../application/serialization/public-plan.js";
import {
  encodePublicEvent,
  encodePublicResult,
} from "../application/serialization/public-contracts.js";
import { createInteractionRuntime } from "../interaction/interaction-session.js";
import { toPublicEvent, type CommandName } from "../interaction/public-output.js";
import { errorMessage } from "../shared/error-message.js";
import type { CommandRun } from "./command-result.js";
import {
  CommandInputError,
  runProductCommand,
  type ProductCommandRequest,
} from "./command-runner.js";
import { exitCodeForVerdict } from "./exit-codes.js";
import {
  baseFrom,
  commitMessageFrom,
  gitHookFrom,
  outputFormat,
  pullRequestFrom,
  rootFrom,
  sourceFrom,
} from "./options.js";
import {
  internalErrorRun,
  correctInputStep,
  invalidInputRun,
  renderProgress,
  renderRun,
  type OutputFormat,
} from "./output.js";
import {
  encodeVerificationReport,
  label,
  renderVerificationReport,
  verificationExitCodes,
} from "./verification-output.js";

export async function invoke(
  commandName: CommandName,
  command: Command,
  request: (
    options: Readonly<Record<string, unknown>>,
  ) => ProductCommandRequest | Promise<ProductCommandRequest>,
  planOut: (options: Readonly<Record<string, unknown>>) => string | null = () => null,
): Promise<void> {
  const options = command.optsWithGlobals() as Readonly<Record<string, unknown>>;
  let format: OutputFormat = "text";
  try {
    format = outputFormat(options);
    const productRequest = await request(options);
    await executeProduct(productRequest, format, planOut(options), sourceFrom(options));
  } catch (error) {
    const known = isInputError(error);
    const run = known
      ? invalidInputRun(commandName, errorMessage(error), nextStep(error))
      : internalErrorRun(commandName, errorMessage(error));
    writeRun(run, format);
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
  outputFile: string | null,
  sourcePath: string | undefined,
): Promise<void> {
  await assertPlanOutputOutsideRepository(request, outputFile);
  const runtime = await createInteractionRuntime({
    ...(sourcePath === undefined ? {} : { sourcePath }),
  });
  const unsubscribe = runtime.session.subscribe(({ event }) => {
    const publicEvent = toPublicEvent(event);
    if (format === "ndjson") {
      process.stdout.write(encodePublicEvent(publicEvent));
    } else if (format === "text") {
      const progress = renderProgress(publicEvent);
      if (progress !== null) process.stderr.write(progress);
    }
  });
  try {
    const run = await runProductCommand(runtime, request);
    if (outputFile !== null) {
      if (run.result.plan === null) {
        // Say why, as the result does, instead of a bare refusal: the diagnostics hold the cause.
        writeRun(run, format);
        process.stderr.write(`No plan file was written: the command ended ${run.result.verdict} without a ready plan.\n`);
        if (process.exitCode === 0) process.exitCode = exitCodeForVerdict("BLOCKED");
        return;
      }
      await writeFile(resolve(outputFile), encodePublicPlan(run.result.plan), {
        encoding: "utf8",
        flag: "wx",
        mode: 0o600,
      });
    }
    if (format === "ndjson") {
      process.stdout.write(encodePublicResult(run.result));
    } else {
      process.stdout.write(renderRun(run, format));
    }
    process.exitCode = run.result.exit_code;
  } finally {
    unsubscribe();
    await runtime.dispose();
  }
}

async function assertPlanOutputOutsideRepository(
  request: ProductCommandRequest,
  outputFile: string | null,
): Promise<void> {
  if (outputFile === null || !("root" in request)) return;
  let repositoryRoot: string;
  let outputParent: string;
  try {
    [repositoryRoot, outputParent] = await Promise.all([
      realpath(request.root),
      realpath(dirname(resolve(outputFile))),
    ]);
  } catch (error) {
    throw new CommandInputError(
      `Plan output path is not ready: ${errorMessage(error)}`,
    );
  }
  const destination = join(outputParent, basename(resolve(outputFile)));
  const difference = relative(repositoryRoot, destination);
  const isInside =
    difference === "" ||
    (!isAbsolute(difference) && difference !== ".." && !difference.startsWith(`..${sep}`));
  if (isInside) {
    throw new CommandInputError(
      "--out must be outside the target repository so exporting a plan cannot make that plan stale",
    );
  }
}

function writeRun(run: CommandRun, format: OutputFormat): void {
  if (format === "ndjson") {
    process.stdout.write(encodePublicResult(run.result));
  } else {
    process.stdout.write(renderRun(run, format));
  }
  process.exitCode = run.result.exit_code;
}

export async function readStream(stream: NodeJS.ReadableStream): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk as Uint8Array));
  return Buffer.concat(chunks).toString("utf8");
}

export async function runVerification(stage: "check" | "verify", command: Command): Promise<void> {
  const options = command.optsWithGlobals() as Readonly<Record<string, unknown>>;
  const format = outputFormat(options, ["text", "json"]);
  const plain = options.plain === true || !process.stdout.isTTY;
  const sourcePath = sourceFrom(options);
  const root = rootFrom(options);
  const base = baseFrom(options);
  if (options.staged === true && options.changed !== true) throw new CommandInputError("--staged requires --changed");
  const gitHook = gitHookFrom(options);
  const commitMessage = await commitMessageFrom(options, gitHook);
  const pullRequest = pullRequestFrom(options);
  const runtime = await createDefaultApplication({
    ...(sourcePath === undefined ? {} : { sourcePath }),
  });
  try {
    const report = await runtime.verification.run(
      {
        root,
        stage,
        changed: options.changed === true || pullRequest !== undefined,
        staged: options.staged === true,
        ...(gitHook === undefined ? {} : { gitHook }),
        ...(commitMessage === undefined ? {} : { commitMessage }),
        ...(base === undefined ? {} : { base }),
        ...(pullRequest === undefined ? {} : { pullRequest }),
      },
      (event) => {
        if (format !== "text" || !process.stderr.isTTY) return;
        if (event.type === "started") process.stderr.write(`› ${label(event)}\n`);
      },
    );
    process.stdout.write(
      format === "text" ? renderVerificationReport(report, plain) : encodeVerificationReport(report),
    );
    process.exitCode = verificationExitCodes[report.verdict];
    const verified = report.verdict === "passed" || report.verdict === "pending";
    if (report.mode === "changed" && verified && pullRequest === undefined) await createLocalRecords().unverified.clear(root);
  } finally {
    await runtime.dispose();
  }
}

function isInputError(error: unknown): boolean {
  if (error instanceof CommandInputError || error instanceof PublicPlanValidationError) {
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
