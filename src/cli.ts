import { readFile, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { Argument, Command, CommanderError } from "commander";
import {
  decodePublicPlan,
  encodePublicPlan,
  PublicPlanValidationError,
} from "./application/serialization/public-plan.js";
import {
  encodePublicEvent,
  encodePublicResult,
} from "./application/serialization/public-contracts.js";
import {
  CommandInputError,
  runProductCommand,
  type InputAssignment,
  type ProductCommandRequest,
} from "./cli/command-runner.js";
import type { CommandRun } from "./cli/command-result.js";
import {
  delegateToPinnedEngine,
  printUpdateNotice,
  repositoryPinnedVersion,
  runRefreshLatest,
  latestReleaseSource,
  runUpdate,
} from "./cli/engine-updates.js";
import { installedBinary, runSelfUpdate } from "./cli/self-update.js";
import {
  internalErrorRun,
  correctInputStep,
  invalidInputRun,
  renderProgress,
  renderRun,
  type OutputFormat,
} from "./cli/output.js";
import { exitCodeForVerdict } from "./cli/exit-codes.js";
import { activateDeclaredGitGates } from "./cli/git-gate-activation.js";
import { engineVersions, runVersions } from "./cli/engine-versions.js";
import { draftContext, draftFindings, renderDraftFindings } from "./cli/issue-draft-check.js";
import { issueKinds, issueReport, type IssueKind } from "./cli/issue-report.js";
import { buildActivityReport } from "./application/activity-report.js";
import { guardAction } from "./application/agent-action-guard.js";
import { isDuplicateCursorInvocation } from "./application/agent-tool-input.js";
import { runEditFeedbackHook } from "./application/agent-edit-feedback.js";
import { runSessionStartHook } from "./application/agent-session-start.js";
import { runStopHook, type StopHookHarness } from "./application/agent-stop-hook.js";
import { createDefaultApplication, createLocalRecords } from "./application/composition-root.js";
import type { GitHook } from "./application/verification-service.js";
import { encodeActivityReport, renderActivityReport } from "./cli/activity-report-output.js";
import { engineVersion, releaseRepository } from "./application/engine-release.js";
import {
  encodeVerificationReport,
  label,
  renderVerificationReport,
  verificationExitCodes,
} from "./cli/verification-output.js";
import { createInteractionRuntime } from "./interaction/interaction-session.js";
import { toPublicEvent, type CommandName } from "./interaction/public-output.js";
import {
  componentRef,
  harnessTargetId,
  type ComponentRef,
  type HarnessTargetId,
} from "./domain/shared/types.js";
import type { CatalogComponent } from "./domain/catalog/model.js";
import { clackUi } from "./tui/clack-ui.js";
import { runWizard } from "./tui/wizard.js";

const version = engineVersion;

const program = new Command()
  .name("railguard")
  .description("Configure an AI-assisted development environment for this repository")
  .version(version)
  .option("--cwd <path>", "repository root", process.cwd())
  .option("--source <path>", "use this local Railguard checkout for project content")
  .option("--plain", "render human output without terminal styling", false)
  .showHelpAfterError()
  .exitOverride();

// A global railguard runs every command with the engine version the repository pins. An issue
// report names the pinned version itself, an update moves the repository to another version, and
// versions manages the machine's engine cache and self-update replaces the global command, so none
// needs the pinned engine, which may be unobtainable.
const commandsWithoutDelegation = new Set(["refresh-latest", "issue", "update", "self-update", "versions"]);
// Commands that change the repository's selection manage the Git hooks through their own plan.
const commandsWithoutGateActivation = new Set(["refresh-latest", "issue", "update", "self-update", "versions", "init", "remove"]);
program.hook("preAction", async (_program, actionCommand) => {
  const options = actionCommand.optsWithGlobals() as Readonly<Record<string, unknown>>;
  if (!commandsWithoutDelegation.has(actionCommand.name())) {
    const status = delegateToPinnedEngine(rootFrom(options), process.argv.slice(2));
    if (status !== null) process.exit(status);
  }
  if (!commandsWithoutGateActivation.has(actionCommand.name())) await activateDeclaredGitGates(rootFrom(options));
});

const commandsWithoutUpdateNotice = new Set(["stop", "refresh-latest", "update", "self-update"]);
program.hook("postAction", async (_program, actionCommand) => {
  if (!commandsWithoutUpdateNotice.has(actionCommand.name())) await printUpdateNotice();
});

addReadOptions(program.command("scan").description("Inspect this repository without changing it"))
  .action(async (_options, command) => {
    await invoke("scan", command, (options) => ({
      command: "scan",
      root: rootFrom(options),
    }));
  });

addReadOptions(program.command("status").description("Report durable managed state and drift"))
  .action(async (_options, command) => {
    await invoke("status", command, (options) => ({
      command: "status",
      root: rootFrom(options),
    }));
  });

addFormat(
  program
    .command("init")
    .description("Initialize project-managed Railguard configuration")
    .option("--recommended", "include all recommendations from the current scan", false)
    .option("--add <components...>", "direct component references")
    .requiredOption("--harness <harnesses...>", "explicit harness targets")
    .option("--set <assignments...>", "component input assignment COMPONENT.INPUT=JSON")
    .option("--plan-only", "review without applying", false)
    .option("--yes", "approve and apply the exact generated plan", false),
).action(async (_options, command) => {
  await invoke("init", command, (options) => {
    const recommended = Boolean(options.recommended);
    const add = parseRefs(options.add);
    if (!recommended && add.length === 0) {
      throw new CommandInputError("init requires --recommended, --add, or both");
    }
    return {
      command: "init",
      root: rootFrom(options),
      recommended,
      add,
      targets: parseTargets(options.harness),
      setInputs: parseAssignments(options.set),
      approve: mutationApproval(options),
    };
  });
});

addFormat(
  program
    .command("plan")
    .description("Review changes to the current desired project state")
    .option("--add <components...>", "direct components to add")
    .option("--remove <components...>", "direct components to remove")
    .option("--harness <harnesses...>", "replace explicit harness targets")
    .option("--set <assignments...>", "component input assignment COMPONENT.INPUT=JSON")
    .option("--out <file>", "write the reviewed public plan without overwriting"),
).action(async (_options, command) => {
  await invoke(
    "plan",
    command,
    (options) => ({
      command: "plan",
      root: rootFrom(options),
      add: parseRefs(options.add),
      remove: parseRefs(options.remove),
      targets: options.harness === undefined ? null : parseTargets(options.harness),
      setInputs: parseAssignments(options.set),
    }),
    (options) => optionalString(options.out),
  );
});

addFormat(
  program
    .command("apply")
    .description("Apply an exported plan after deterministic reconstruction")
    .requiredOption("--plan <file>", "reviewed public plan JSON")
    .requiredOption("--yes", "approve the exact imported plan"),
).action(async (_options, command) => {
  await invoke("apply", command, async (options) => ({
    command: "apply",
    root: rootFrom(options),
    plan: decodePublicPlan(await readFile(requiredString(options.plan, "--plan"), "utf8")),
  }));
});

addFormat(
  program
    .command("remove")
    .description("Remove direct selections or all managed project configuration")
    .argument("[components...]", "direct component references")
    .option("--all", "remove all directly selected components", false)
    .option("--plan-only", "review without applying", false)
    .option("--yes", "approve and apply the exact generated plan", false),
).action(async (components: string[], _options, command) => {
  await invoke("remove", command, (options) => {
    const refs = parseRefs(components);
    const all = Boolean(options.all);
    if (all === (refs.length > 0)) {
      throw new CommandInputError("remove requires exactly one of COMPONENT... or --all");
    }
    return {
      command: "remove",
      root: rootFrom(options),
      all,
      components: refs,
      approve: mutationApproval(options),
    };
  });
});

addReadOptions(
  program
    .command("sync")
    .description("Check, review or apply project content updates from the current source")
    .option("--check", "report whether changes are available", false)
    .option("--plan-only", "review without applying", false)
    .option("--yes", "approve and apply the exact generated plan", false),
).action(async (_options, command) => {
  await invoke("sync", command, (options) => ({
    command: "sync",
    root: rootFrom(options),
    action: syncAction(options),
  }));
});

addFormat(
  program
    .command("repair")
    .description("Restore drifted Railguard-owned project materialization")
    .option("--plan-only", "review without applying", false)
    .option("--yes", "approve and apply the exact generated plan", false),
).action(async (_options, command) => {
  await invoke("repair", command, (options) => ({
    command: "repair",
    root: rootFrom(options),
    approve: mutationApproval(options),
  }));
});

const catalog = program.command("catalog").description("Inspect the current project-content catalog");
addFormat(
  catalog
    .command("list")
    .description("List catalog components")
    .option("--type <type>", "filter by component type"),
  ["text", "json"],
).action(async (_options, command) => {
  await invoke("catalog-list", command, (options) => ({
    command: "catalog-list",
    kind: options.type === undefined ? null : parseCatalogKind(String(options.type)),
  }));
});
addFormat(
  catalog
    .command("show")
    .description("Show one catalog component")
    .argument("<component>", "typed component reference"),
  ["text", "json"],
).action(async (component: string, _options, command) => {
  await invoke("catalog-show", command, () => ({
    command: "catalog-show",
    ref: componentRef(component),
  }));
});

for (const stage of ["check", "verify"] as const) {
  addFormat(
    program
      .command(stage)
      .description(
        stage === "check"
          ? "Run the fast checks of every selected verification profile"
          : "Run every check of the selected verification profiles",
      )
      .option("--changed", "judge only what changed relative to the base branch", false)
      .option("--staged", "with --changed, judge only what is staged for the next commit", false)
      .option("--git-hook <event>", "with --changed, judge as the pre-commit, commit-msg or pre-push hook: profiles whose git_hooks input leaves it out are skipped")
      .option("--commit-message <file>", "with --git-hook commit-msg, the message file Git passes the hook; only its Railguard-Justify trailers count")
      .option("--base <ref>", "branch or commit to compare with; default: merge-base with the default branch"),
    ["text", "json"],
  ).action(async (_options, command: Command) => {
    await direct(() => runVerification(stage, command));
  });
}

addFormat(
  program
    .command("gate")
    .description("Judge a pull request as CI's merge gate, where a finding a person was asked to accept passes only with a configured approver's approval")
    .requiredOption("--pull-request <number>", "number of the pull request, whose head commit must be checked out")
    .option("--base <ref>", "branch or commit to compare with; default: merge-base with the default branch"),
  ["text", "json"],
).action(async (_options, command: Command) => {
  await direct(() => runVerification("verify", command));
});

const hook = program
  .command("hook", { hidden: true })
  .description("Entry points called by managed agent hooks");

hook
  .command("guard")
  .description("Refuse an agent command or file edit that would bypass the guardrails")
  .requiredOption("--harness <harness>", "claude-code, codex or cursor")
  .option("--protect <globs...>", "repository paths the agent must not edit", [])
  .option("--go-complexity <ranges...>", "permitted Go complexity ranges", [])
  .action(async (_options, command: Command) => {
    await direct(async () => {
      const options = command.optsWithGlobals() as Readonly<Record<string, unknown>>;
      const harness = hookHarness(options.harness);
      const input = process.stdin.isTTY ? "" : await readStream(process.stdin);
      const root = await realpath(rootFrom(options));
      if (isDuplicateCursorInvocation(harness, input, root)) return;
      const response = guardAction({
        harness, root, input,
        protectedPaths: options.protect as readonly string[],
        goComplexityRanges: options.goComplexity as readonly string[],
      });
      if (response.refused !== null) {
        await createLocalRecords().activity.append(root, { type: "action-refused", harness, rule: response.refused });
      }
      process.stdout.write(response.stdout);
      process.stderr.write(response.stderr);
    });
  });

hook
  .command("edit")
  .description("Report suppressions, weakened configuration or secrets in the files an agent just edited")
  .requiredOption("--harness <harness>", "claude-code, codex or cursor")
  .action(async (_options, command: Command) => {
    await direct(async () => {
      const options = command.optsWithGlobals() as Readonly<Record<string, unknown>>;
      const harness = hookHarness(options.harness);
      const input = process.stdin.isTTY ? "" : await readStream(process.stdin);
      const root = await realpath(rootFrom(options));
      if (isDuplicateCursorInvocation(harness, input, root)) return;
      const runtime = await createDefaultApplication();
      try {
        process.stdout.write(await runEditFeedbackHook(
          { harness, root, input },
          runtime.verification,
          (report) => renderVerificationReport(report, true),
          createLocalRecords().activity,
        ));
      } finally {
        await runtime.dispose();
      }
    });
  });

hook
  .command("session-start")
  .description("Tell a new agent session that an earlier one left the change unverified")
  .requiredOption("--harness <harness>", "claude-code, codex or cursor")
  .action(async (_options, command: Command) => {
    await direct(async () => {
      const options = command.optsWithGlobals() as Readonly<Record<string, unknown>>;
      const harness = hookHarness(options.harness);
      const input = process.stdin.isTTY ? "" : await readStream(process.stdin);
      if (isDuplicateCursorInvocation(harness, input, await realpath(rootFrom(options)))) return;
      process.stdout.write(
        await runSessionStartHook(harness, rootFrom(options), createLocalRecords().unverified),
      );
    });
  });

hook
  .command("stop")
  .description("Block a coding agent from finishing while its change fails verification")
  .requiredOption("--harness <harness>", "claude-code, codex or cursor")
  .option("--operation <operation>", "check or verify", "check")
  .action(async (_options, command: Command) => {
    await direct(async () => {
      const options = command.optsWithGlobals() as Readonly<Record<string, unknown>>;
      const harness = hookHarness(options.harness);
      const stage = String(options.operation);
      if (stage !== "check" && stage !== "verify") {
        throw new CommandInputError(`Unsupported hook operation: ${stage}`);
      }
      const input = process.stdin.isTTY ? "" : await readStream(process.stdin);
      if (isDuplicateCursorInvocation(harness, input, await realpath(rootFrom(options)))) return;
      const records = createLocalRecords();
      const runtime = await createDefaultApplication();
      try {
        const response = await runStopHook(
          {
            harness,
            root: rootFrom(options),
            stage,
            input,
            stateDirectory: join(tmpdir(), "railguard-stop-hooks"),
          },
          runtime.verification,
          (report) => renderVerificationReport(report, true),
          records.unverified,
          records.activity,
        );
        process.stdout.write(response.stdout);
        process.stderr.write(response.stderr);
      } finally {
        await runtime.dispose();
      }
    });
  });

addFormat(
  program
    .command("report")
    .description("Summarize accepted findings and agent hook activity on this clone")
    .option("--since <date>", "count only from this date on (YYYY-MM-DD)"),
  ["text", "json"],
).action(async (_options, command: Command) => {
  await direct(async () => {
    const options = command.optsWithGlobals() as Readonly<Record<string, unknown>>;
    const format = outputFormat(options, ["text", "json"]);
    const since = options.since === undefined ? null : String(options.since);
    if (since !== null && !/^\d{4}-\d{2}-\d{2}$/u.test(since)) {
      throw new CommandInputError(`--since requires a date such as 2026-09-01, not ${since}`);
    }
    const report = await buildActivityReport(rootFrom(options), since, createLocalRecords());
    process.stdout.write(format === "json" ? encodeActivityReport(report) : renderActivityReport(report));
  });
});

addFormat(
  program
    .command("update")
    .description("Move this repository to the latest Railguard release")
    .option("--check", "report whether a newer release exists", false)
    .option("--plan-only", "review the update without applying it", false)
    .option("--yes", "pin the new version and apply its content", false)
    .option("--to <version>", "pin this exact release instead of the latest, also to go back"),
  ["text", "json"],
).action(async (_options, command: Command) => {
  await direct(async () => {
    const options = command.optsWithGlobals() as Readonly<Record<string, unknown>>;
    const selected = [Boolean(options.check), Boolean(options.planOnly), Boolean(options.yes)];
    if (selected.filter(Boolean).length !== 1) {
      throw new CommandInputError("update requires exactly one of --check, --plan-only or --yes");
    }
    const to = options.to === undefined ? undefined : String(options.to);
    if (to !== undefined && !/^\d+\.\d+\.\d+$/u.test(to)) {
      throw new CommandInputError(`--to requires a release version such as 0.2.0, not ${to}`);
    }
    process.exitCode = await runUpdate({
      root: rootFrom(options),
      action: selected[0] ? "check" : selected[1] ? "plan" : "apply",
      to,
      format: outputFormat(options, ["text", "json"]) === "json" ? "json" : "text",
    });
  });
});

program
  .command("self-update")
  .description("Replace this railguard command with the latest release")
  .option("--check", "report whether a newer release exists", false)
  .option("--to <version>", "install this exact release instead of the latest, also to go back")
  .action(async (_options, command: Command) => {
    await direct(async () => {
      const options = command.optsWithGlobals() as Readonly<Record<string, unknown>>;
      const to = options.to === undefined ? undefined : String(options.to);
      if (to !== undefined && !/^\d+\.\d+\.\d+$/u.test(to)) {
        throw new CommandInputError(`--to requires a release version such as 0.2.0, not ${to}`);
      }
      process.exitCode = await runSelfUpdate(
        { check: options.check === true, to },
        { binary: installedBinary(), source: latestReleaseSource() },
      );
    });
  });

program
  .command("refresh-latest", { hidden: true })
  .description("Record the latest release for the update notice")
  .action(async () => {
    await runRefreshLatest();
  });

program
  .command("issue")
  .description("Print the guide and template to report a bug or suggest an improvement")
  .addArgument(new Argument("[kind]", "what to report").choices(issueKinds))
  .option("--check <draft>", "find project, personal and secret data in an issue draft")
  .action(async (kind: IssueKind | undefined, _options, command: Command) => {
    await direct(async () => {
      const options = command.optsWithGlobals() as Readonly<Record<string, unknown>>;
      const draft = options.check === undefined ? undefined : requiredString(options.check, "--check");
      if ((kind === undefined) === (draft === undefined)) {
        throw new CommandInputError("issue requires either a kind (bug or improvement) or --check <draft>");
      }
      const root = rootFrom(options);
      if (draft !== undefined) {
        const findings = draftFindings(await readFile(resolve(draft), "utf8"), draftContext(root), releaseRepository);
        process.stdout.write(renderDraftFindings(draft, findings));
        process.exitCode = findings.length === 0 ? 0 : 8;
        return;
      }
      process.stdout.write(issueReport(kind as IssueKind, {
        engineVersion,
        pinnedVersion: repositoryPinnedVersion(root),
        platform: `${process.platform}-${process.arch}`,
      }, releaseRepository));
    });
  });

program
  .command("versions")
  .description("List the Railguard engines cached on this machine and remove the ones not needed")
  .option("--remove <versions...>", "cached versions to remove")
  .option("--yes", "remove them; without it, only report what would be removed", false)
  .action(async (_options, command: Command) => {
    await direct(async () => {
      const options = command.optsWithGlobals() as Readonly<Record<string, unknown>>;
      const remove = Array.isArray(options.remove) ? options.remove.map(String) : [];
      if (options.yes === true && remove.length === 0) {
        throw new CommandInputError("--yes requires --remove VERSION...");
      }
      process.exitCode = await runVersions(engineVersions(rootFrom(options)), { remove, yes: options.yes === true });
    });
  });

addFormat(program.command("doctor").description("Run read-only project diagnostics"))
  .action(async (_options, command) => {
    await invoke("doctor", command, (options) => ({
      command: "doctor",
      root: rootFrom(options),
    }));
  });

const mcp = program.command("mcp").description("Inspect and manage harness-native MCP authentication");
addFormat(
  mcp
    .command("status")
    .description("Inspect authentication for one configured MCP without changing it")
    .argument("<component>", "MCP component reference, for example mcp:atlassian-rovo")
    .requiredOption("--harness <harnesses...>", "configured harness targets"),
).action(async (component: string, _options, command) => {
  await invoke("mcp-status", command, (options) => ({
    command: "mcp-status",
    root: rootFrom(options),
    component: componentRef(component),
    targets: parseTargets(options.harness),
    approve: false,
  }));
});
addFormat(
  mcp
    .command("login")
    .description("Start native OAuth or return the exact guided action for one configured MCP")
    .argument("<component>", "MCP component reference, for example mcp:atlassian-rovo")
    .requiredOption("--harness <harnesses...>", "configured harness targets")
    .option("--yes", "approve starting native interactive login commands", false),
).action(async (component: string, _options, command) => {
  await invoke("mcp-login", command, (options) => ({
    command: "mcp-login",
    root: rootFrom(options),
    component: componentRef(component),
    targets: parseTargets(options.harness),
    approve: Boolean(options.yes),
  }));
});
addFormat(
  mcp
    .command("logout")
    .description("Remove a harness-native local OAuth session without uninstalling the MCP")
    .argument("<component>", "MCP component reference, for example mcp:atlassian-rovo")
    .requiredOption("--harness <harnesses...>", "configured harness targets")
    .requiredOption("--yes", "confirm native logout"),
).action(async (component: string, _options, command) => {
  await invoke("mcp-logout", command, (options) => ({
    command: "mcp-logout",
    root: rootFrom(options),
    component: componentRef(component),
    targets: parseTargets(options.harness),
    approve: true,
  }));
});

addDetailedHelp(program, catalog, mcp);

program.action(async () => {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    process.stderr.write(
      "railguard requires a subcommand when stdin/stdout are not TTYs. Run railguard --help.\n",
    );
    process.exitCode = 2;
    return;
  }
  const root = resolve(String(program.opts().cwd ?? process.cwd()));
  const sourcePath = sourceFrom(program.opts());
  const runtime = await createInteractionRuntime({
    ...(sourcePath === undefined ? {} : { sourcePath }),
  });
  try {
    await runWizard(runtime.session, root, clackUi(), version, engineVersions(root));
  } finally {
    await runtime.dispose();
  }
});

try {
  await program.parseAsync(process.argv);
} catch (error) {
  if (error instanceof CommanderError) {
    if (error.code === "commander.helpDisplayed" || error.code === "commander.version") {
      process.exitCode = 0;
    } else {
      // Commander reports every usage error with 1; the contract reserves 2 for invalid input.
      process.exitCode = 2;
    }
  } else {
    process.stderr.write(`${errorMessage(error)}\n`);
    process.exitCode = 70;
  }
}

function addFormat(
  command: Command,
  supported: readonly OutputFormat[] = ["text", "json", "ndjson"],
): Command {
  return command.option(
    "--format <format>",
    `output format (${supported.join("|")})`,
    supported[0],
  );
}

function addReadOptions(command: Command): Command {
  return addFormat(command);
}

async function invoke(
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
async function direct(action: () => Promise<void>): Promise<void> {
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

async function readStream(stream: NodeJS.ReadableStream): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk as Uint8Array));
  return Buffer.concat(chunks).toString("utf8");
}

async function runVerification(stage: "check" | "verify", command: Command): Promise<void> {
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

function outputFormat(
  options: Readonly<Record<string, unknown>>,
  supported: readonly OutputFormat[] = ["text", "json", "ndjson"],
): OutputFormat {
  if (options.plain === true) return "text";
  const value = String(options.format ?? "text");
  if (!(supported as readonly string[]).includes(value)) {
    throw new CommandInputError(`Unsupported output format: ${value}`);
  }
  return value as OutputFormat;
}

function pullRequestFrom(options: Readonly<Record<string, unknown>>): number | undefined {
  if (options.pullRequest === undefined) return undefined;
  const value = requiredString(options.pullRequest, "--pull-request");
  if (!/^[1-9][0-9]{0,8}$/u.test(value)) throw new CommandInputError("--pull-request must be a pull request number");
  return Number(value);
}

function gitHookFrom(options: Readonly<Record<string, unknown>>): GitHook | undefined {
  if (options.gitHook === undefined) return undefined;
  if (options.changed !== true) throw new CommandInputError("--git-hook requires --changed");
  const value = String(options.gitHook);
  if (value !== "pre-commit" && value !== "commit-msg" && value !== "pre-push") {
    throw new CommandInputError("--git-hook must be pre-commit, commit-msg or pre-push");
  }
  return value;
}

/** The commit-msg hook judges with the message Git is about to record. */
async function commitMessageFrom(options: Readonly<Record<string, unknown>>, gitHook: GitHook | undefined): Promise<string | undefined> {
  if (gitHook === "commit-msg" && options.commitMessage === undefined) throw new CommandInputError("--git-hook commit-msg requires --commit-message");
  if (options.commitMessage === undefined) return undefined;
  if (gitHook !== "commit-msg") throw new CommandInputError("--commit-message requires --git-hook commit-msg");
  const file = requiredString(options.commitMessage, "--commit-message");
  try {
    return await readFile(resolve(file), "utf8");
  } catch (error) {
    throw new CommandInputError(`Cannot read the commit message ${file}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function baseFrom(options: Readonly<Record<string, unknown>>): string | undefined {
  return options.base === undefined ? undefined : requiredString(options.base, "--base");
}

function hookHarness(value: unknown): StopHookHarness {
  const harness = String(value);
  if (harness !== "claude-code" && harness !== "codex" && harness !== "cursor") {
    throw new CommandInputError(`Unsupported hook harness: ${harness}`);
  }
  return harness;
}

function rootFrom(options: Readonly<Record<string, unknown>>): string {
  return resolve(String(options.cwd ?? process.cwd()));
}

function sourceFrom(options: Readonly<Record<string, unknown>>): string | undefined {
  if (options.source === undefined) return undefined;
  return resolve(requiredString(options.source, "--source"));
}

function mutationApproval(options: Readonly<Record<string, unknown>>): boolean {
  const planOnly = Boolean(options.planOnly);
  const yes = Boolean(options.yes);
  if (planOnly === yes) {
    throw new CommandInputError("Specify exactly one of --plan-only or --yes");
  }
  return yes;
}

function syncAction(
  options: Readonly<Record<string, unknown>>,
): "check" | "plan" | "apply" {
  const selected = [Boolean(options.check), Boolean(options.planOnly), Boolean(options.yes)];
  if (selected.filter(Boolean).length !== 1) {
    throw new CommandInputError("sync requires exactly one of --check, --plan-only or --yes");
  }
  return selected[0] ? "check" : selected[1] ? "plan" : "apply";
}

function parseRefs(value: unknown): readonly ComponentRef[] {
  return canonicalStrings(asStringArray(value).map(componentRef));
}

function parseTargets(value: unknown): readonly HarnessTargetId[] {
  const targets = canonicalStrings(asStringArray(value).map(harnessTargetId));
  if (targets.length === 0) throw new CommandInputError("At least one harness target is required");
  return targets;
}

function parseAssignments(value: unknown): readonly InputAssignment[] {
  const assignments = asStringArray(value).map((source) => {
    const equals = source.indexOf("=");
    const dot = source.lastIndexOf(".", equals);
    if (equals <= 0 || dot <= 0 || dot >= equals - 1) {
      throw new CommandInputError(
        `Invalid --set assignment ${source}; expected COMPONENT.INPUT=JSON`,
      );
    }
    const ref = componentRef(source.slice(0, dot));
    const input = source.slice(dot + 1, equals);
    if (!/^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/.test(input)) {
      throw new CommandInputError(`Invalid component input ID: ${input}`);
    }
    let decoded: unknown;
    try {
      decoded = JSON.parse(source.slice(equals + 1)) as unknown;
    } catch {
      throw new CommandInputError(`Input ${ref}.${input} must contain valid JSON`);
    }
    if (
      !Array.isArray(decoded) ||
      decoded.length === 0 ||
      decoded.some((entry) => typeof entry !== "string")
    ) {
      throw new CommandInputError(`Input ${ref}.${input} must be a non-empty JSON string array`);
    }
    return Object.freeze({ ref, input, values: Object.freeze([...decoded] as string[]) });
  });
  const keys = assignments.map((entry) => `${entry.ref}.${entry.input}`);
  if (new Set(keys).size !== keys.length) {
    throw new CommandInputError("Each component input may be assigned only once");
  }
  return Object.freeze(assignments);
}

function parseCatalogKind(value: string): CatalogComponent["kind"] {
  const aliases: Readonly<Record<string, CatalogComponent["kind"]>> = {
    skill: "skill",
    skills: "skill",
    mcp: "mcp-integration",
    "mcp-integration": "mcp-integration",
    quality: "verification-profile",
    "verification-profile": "verification-profile",
    automation: "git-gate",
    "git-gate": "git-gate",
    pack: "pack",
    packs: "pack",
    agent: "agent",
    agents: "agent",
    "agent-hook": "agent-hook",
  };
  const kind = aliases[value];
  if (kind === undefined) throw new CommandInputError(`Unknown catalog type: ${value}`);
  return kind;
}

function asStringArray(value: unknown): string[] {
  if (value === undefined) return [];
  if (typeof value === "string") return [value];
  if (Array.isArray(value) && value.every((entry) => typeof entry === "string")) {
    return [...value] as string[];
  }
  throw new CommandInputError("Expected one or more string values");
}

function canonicalStrings<Value extends string>(values: readonly Value[]): readonly Value[] {
  return Object.freeze([...new Set(values)].sort((left, right) =>
    Buffer.compare(Buffer.from(left, "utf8"), Buffer.from(right, "utf8")),
  ));
}

function requiredString(value: unknown, option: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new CommandInputError(`${option} requires a non-empty path`);
  }
  return value;
}

function optionalString(value: unknown): string | null {
  return value === undefined ? null : requiredString(value, "--out");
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

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function addDetailedHelp(root: Command, catalogCommand: Command, mcpCommand: Command): void {
  root.addHelpText("after", `
Interactive use:
  railguard [--cwd REPOSITORY] [--source LOCAL_CHECKOUT]
  With a TTY and no subcommand, opens the TUI and scans before enabling actions.

Machine-readable operation:
  Every subcommand is non-interactive. Use --format json for one result or ndjson for
  ordered progress events plus the final result. Mutations require --plan-only or --yes;
  no prompt is opened and stdout remains parseable.

Content source precedence:
  1. --source <path> for this invocation
  2. this local authoring checkout during development
  3. the content embedded in this railguard release

Component references:
  skill:NAME | mcp:NAME | verification-profile:NAME | git-gate:NAME |
  agent-hook:NAME | pack:NAME | agent:NAME
Harness targets:
  codex | claude-code | opencode | cursor | vscode

Project content update:
  railguard sync --check|--plan-only|--yes reconciles skills, configurations, managed
  sections and hooks in the repository with the current content.
Engine update:
  Each configured repository pins its engine in .railguard/bin/railguard, and a global
  railguard runs every command but update and issue with that pinned version.
  railguard update --check|--plan-only|--yes
  moves the repository to the latest release; railguard self-update [--check] replaces the
  global command itself with it. railguard versions lists the engines cached on this machine and
  railguard versions --remove VERSION... --yes deletes the ones no repository needs. A notice on stderr reports a newer release, checked once a day in
  the background (disabled in CI or with RAILGUARD_NO_UPDATE_CHECK=1).

Reporting:
  railguard issue bug|improvement prints the guide and template for a GitHub issue that
  describes Railguard without any project, company or personal data; railguard issue
  --check DRAFT finds the data a machine can recognize before it is published.

Exit codes:
  0 ready/succeeded/no changes; 2 invalid input; 3 invalid scope; 4 readiness blocked;
  5 blocked/rejected; 6 changes available; 7 failed/rolled back/partial rollback;
  8 verification failed; 70 internal error; 130 cancelled.

Run railguard COMMAND --help for exact effects and examples.`);

  command(root, "scan").addHelpText("after", commonReadHelp(`
Examples:
  railguard scan --cwd . --format json
  railguard --source ../agent-railguard scan --cwd . --format ndjson

Effect: loads current project content, then observes the real repository.
No repository mutation is attempted.`));
  command(root, "status").addHelpText("after", commonReadHelp(`
Examples:
  railguard status --cwd . --format json

Effect: compares Desired, Lock and real managed artifacts against current content.
No repository mutation is attempted.`));
  command(root, "init").addHelpText("after", mutationHelp(`
Component references use TYPE:NAME. Harness targets are codex, claude-code, opencode,
cursor and vscode. --set uses COMPONENT.INPUT=JSON_STRING_ARRAY.

Examples:
  railguard init --recommended --harness codex --plan-only --format json
  railguard init --add skill:tdd mcp:context7 --harness codex claude-code --yes

Effect: initializes an uninitialized repository from direct selections plus dependencies.
No prompt is opened; use --plan-only for Review or --yes for the exact approved plan.`));
  command(root, "plan").addHelpText("after", commonReadHelp(`
Examples:
  railguard plan --add skill:tdd --harness codex --format json
  railguard plan --remove mcp:context7 --out /tmp/railguard-plan.json

Effect: creates a reviewable plan from current content and real repository state. --out
must be outside the target repository and never overwrites an existing file.`));
  command(root, "apply").addHelpText("after", mutationHelp(`
Examples:
  railguard apply --plan /tmp/railguard-plan.json --yes --cwd . --format json

Effect: reconstructs the exported plan, rejects stale inputs and applies it transactionally.`));
  command(root, "remove").addHelpText("after", mutationHelp(`
Examples:
  railguard remove skill:tdd --plan-only --format json
  railguard remove --all --yes --format json

Effect: removes direct selections and only managed materialization no longer required.
Choose exactly one of COMPONENT... or --all.`));
  command(root, "sync").addHelpText("after", commonReadHelp(`
Examples:
  railguard sync --check --format json
  railguard sync --plan-only --format json
  railguard sync --yes --format ndjson

Effect: loads current project content, resolves installed selections, then checks,
reviews or transactionally applies the resulting repository changes.`));
  command(root, "repair").addHelpText("after", mutationHelp(`
Examples:
  railguard repair --plan-only --format json
  railguard repair --yes --format ndjson

Effect: restores only drifted Railguard-owned files, blocks and managed sections.`));
  command(root, "update").addHelpText("after", `
Examples:
  railguard update --check
  railguard update --plan-only
  railguard update --yes
  railguard update --yes --to 0.1.0

Effect: the target release, downloaded and verified like the launcher does, runs sync; it
rewrites .railguard/bin/railguard with its version and applies the content it ships as one
reviewable change of the repository. Exit codes: 0 applied or already current; 2 invalid
input; 4 release unavailable; 6 a newer release exists (--check).
Output: --format text|json.`);
  command(root, "self-update").addHelpText("after", `
Examples:
  railguard self-update --check
  railguard self-update
  railguard self-update --to 0.1.0

Effect: runs the install script this binary ships for the target release, which verifies its
SHA-256 and, with an authenticated gh, its build provenance, then atomically replaces this
binary. Repositories keep the version they pin; railguard update moves each one. Exit codes:
0 updated or already current; 2 invalid input or not an installed binary; 4 release
unavailable; 6 a newer release exists (--check).
Output: text.`);
  command(root, "versions").addHelpText("after", `
Examples:
  railguard versions
  railguard versions --remove 0.1.1 0.1.10
  railguard versions --remove 0.1.1 0.1.10 --yes

Effect: lists the engines launchers cached in $XDG_CACHE_HOME/railguard (or ~/.cache/railguard),
marking the version this repository pins, the running one and the latest release. --remove
without --yes only reports what it would delete; a launcher downloads a removed version again
when a repository needs it. Exit codes: 0 listed or removed; 2 invalid input or a version that
is not cached; 6 removal available (without --yes).`);
  command(root, "issue").addHelpText("after", `
Examples:
  railguard issue bug
  railguard issue improvement
  railguard issue --check /tmp/issue.md

Effect: with a kind, prints the reporting guide, the GitHub issue template of that kind and
the Railguard version and platform. The issue must hold no company, project, person, path or
secret, and an agent publishes it only after a person approves the draft.
--check finds in a draft the repository's and the person's names known to Git, emails,
absolute paths, internal URLs, IP addresses, secrets and commits of the repository. It
cannot recognize every company or project name, so a person still reads the draft.
Nothing is sent anywhere.

Exit codes: 0 no finding; 2 invalid input or unreadable draft; 8 findings.`);
  command(root, "doctor").addHelpText("after", commonReadHelp(`
Examples:
  railguard doctor --cwd . --format json

Effect: diagnoses content, repository and materialization without mutation.`));
  for (const stage of ["check", "verify"] as const) {
    command(root, stage).addHelpText("after", `
Examples:
  railguard ${stage} --changed
  railguard ${stage} --changed --staged
  railguard ${stage} --changed --base origin/release --format json
  railguard ${stage}

Effect: runs the ${stage === "check" ? "fast checks" : "checks of both stages"} of every selected verification profile.
With --changed each check judges only what changed since the merge-base with the default
branch (or --base); a repository with commits but no resolvable base is blocked. --staged
narrows it to what is staged for the next commit, as the pre-commit hook runs it: unstaged
edits and untracked files are left out and file content comes from the index, while code tools
such as tests still run on the working tree. The commit-msg hook runs change-integrity on the same
staged change with --git-hook commit-msg --commit-message <file>, so a Railguard-Justify trailer
in the message of the commit that carries a change justifies it; the pre-commit hook leaves that
check to it.

Profiles such as change-guard only check changes. Run railguard ${stage} --changed for those
profiles. Railguard generates .railguard/verify.sh only for whole-repository steps and
runs those steps without --changed. A missing or stale required script blocks the run
until railguard sync --yes regenerates it. No repository mutation is attempted.

Exit codes: 0 passed; 2 invalid input; 4 a check could not run; 5 blocked; 8 a check failed.
Output: --format text|json (railguard/verification-report/v1).`);
  }
  command(root, "gate").addHelpText("after", `
Examples:
  railguard gate --pull-request 42 --base origin/main
  railguard gate --pull-request 42 --base "$BASE_SHA" --format json

Effect: judges the pull request's change with the checks whose findings a person may accept
(change-integrity, change-size and secret-exposure) and reads its reviews from GitHub with
GITHUB_TOKEN (the job needs pull-requests: read) or the gh login. A finding that a commit asked a
person to accept with a Railguard-Request trailer passes only when a configured approver
approved the pull request's head commit; the pull request's author, bots and approvals of an
earlier commit never count. A finding with no request, or no approval, fails. The checkout
must be the pull request's head with full history. Nothing is written to GitHub or to the repository.

Exit codes: 0 passed; 2 invalid input; 4 a check could not run; 5 blocked; 8 a finding is not accepted.
Output: --format text|json (railguard/verification-report/v1, with pull_request).`);
  catalogCommand.addHelpText("after", `
Reads the current verified project-content source. Use --source <path> globally to
inspect a local authoring checkout.

Examples:
  railguard catalog list --format json
  railguard catalog show skill:tdd --format json`);
  command(catalogCommand, "list").addHelpText("after", commonReadHelp(`
Types: skill, mcp, verification-profile, git-gate, agent-hook, pack, agent.

Examples:
  railguard catalog list --type skill --format json`));
  command(catalogCommand, "show").addHelpText("after", commonReadHelp(`
Examples:
  railguard catalog show mcp:context7 --format json

Effect: returns version, trust, applicability and declared relations for one component.`));
  mcpCommand.addHelpText("after", `
Authentication is user-scoped and owned by each harness. These commands never read or
persist OAuth credentials and never change project materialization.

Examples:
  railguard mcp status mcp:atlassian-rovo --harness codex --format json
  railguard mcp login mcp:atlassian-rovo --harness codex claude-code --yes --format ndjson
  railguard mcp logout mcp:atlassian-rovo --harness codex --yes --format json`);
  command(mcpCommand, "status").addHelpText("after", commonReadHelp(`
Examples:
  railguard mcp status mcp:atlassian-rovo --harness codex opencode --format json

Effect: checks the configured project MCP through each harness adapter. If the harness
does not expose a stable read-only status command, returns authentication-unknown with
an exact native action instead of inferring success from project state.`));
  command(mcpCommand, "login").addHelpText("after", commonReadHelp(`
Examples:
  railguard mcp login mcp:atlassian-rovo --harness codex --yes --format ndjson
  railguard mcp login mcp:atlassian-rovo --harness claude-code --format json

Effect: without --yes, reports what would be required. With --yes, runs only documented
native CLI activation where available (Codex, Claude Code, OpenCode and Cursor Agent when
installed). UI-owned flows remain action_required; Railguard never automates harness UI.`));
  command(mcpCommand, "logout").addHelpText("after", commonReadHelp(`
Examples:
  railguard mcp logout mcp:atlassian-rovo --harness codex opencode --yes --format json

Effect: invokes or describes explicit harness-native logout. It does not uninstall the
MCP, edit project files or claim that Atlassian organization consent was revoked.`));
}

function command(parent: Command, name: string): Command {
  const child = parent.commands.find((candidate) => candidate.name() === name);
  if (child === undefined) throw new TypeError(`Missing CLI command: ${name}`);
  return child;
}

function commonReadHelp(body: string): string {
  return `${body}\n\nOutput: --format text|json|ndjson. Global --cwd, --source and --plain apply.`;
}

function mutationHelp(body: string): string {
  return `${body}\n\nMutations run preflight before writing and rollback automatically on failure.\nGlobal --cwd, --source and --plain apply.`;
}
