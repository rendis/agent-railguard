import { readFile, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Argument, Command } from "commander";
import { buildActivityReport } from "../application/activity-report.js";
import { guardAction } from "../application/agent-action-guard.js";
import { isDuplicateCursorInvocation } from "../application/agent-tool-input.js";
import { runEditFeedbackHook } from "../application/agent-edit-feedback.js";
import { runSessionStartHook } from "../application/agent-session-start.js";
import { runStopHook } from "../application/agent-stop-hook.js";
import { createDefaultApplication, createLocalRecords } from "../application/composition-root.js";
import { engineVersion, releaseRepository } from "../application/engine-release.js";
import { decodePublicPlan } from "../application/serialization/public-plan.js";
import { componentRef } from "../domain/shared/types.js";
import { encodeActivityReport, renderActivityReport } from "./activity-report-output.js";
import { CommandInputError } from "./command-runner.js";
import {
  delegateToPinnedEngine,
  printUpdateNotice,
  repositoryPinnedVersion,
  runRefreshLatest,
  latestReleaseSource,
  runUpdate,
} from "./engine-updates.js";
import { engineVersions, runVersions } from "./engine-versions.js";
import { activateDeclaredGitGates } from "./git-gate-activation.js";
import { addDetailedHelp } from "./help.js";
import { direct, invoke, readStream, runVerification } from "./invocation.js";
import { draftContext, draftFindings, renderDraftFindings } from "./issue-draft-check.js";
import { issueKinds, issueReport, type IssueKind } from "./issue-report.js";
import {
  addFormat,
  addReadOptions,
  hookHarness,
  mutationApproval,
  optionalString,
  outputFormat,
  parseAssignments,
  parseCatalogKind,
  parseRefs,
  parseTargets,
  requiredString,
  rootFrom,
  syncAction,
} from "./options.js";
import { installedBinary, runSelfUpdate } from "./self-update.js";
import { renderVerificationReport } from "./verification-output.js";

/** The railguard command with every subcommand registered; the entrypoint adds the wizard and runs it. */
export function createProgram(): Command {
  const program = new Command()
    .name("railguard")
    .description("Configure an AI-assisted development environment for this repository")
    .version(engineVersion)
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
  return program;
}
