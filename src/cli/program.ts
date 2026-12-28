import { resolve } from "node:path";
import { Command } from "commander";
import { engineVersion } from "../application/engine-release.js";
import { CommandInputError } from "./command-runner.js";
import {
  delegateToPinnedEngine,
  printUpdateNotice,
  runRefreshLatest,
  latestReleaseSource,
  runUpdate,
} from "./engine-updates.js";
import { engineVersions, runVersions } from "./engine-versions.js";
import { addDetailedHelp } from "./help.js";
import { runConnect, runConnectBelow } from "./connect.js";
import { direct, invoke, runVerification } from "./invocation.js";
import {
  addFormat,
  mutationApproval,
  outputFormat,
  parseAssignments,
  parseCatalogKind,
  parseComponent,
  parseRefs,
  parseRepositories,
  parseTargets,
  rootFrom,
  syncAction,
} from "./options.js";
import { installedBinary, runSelfUpdate } from "./self-update.js";

/**
 * The railguard command with every subcommand registered. The entrypoint adds the wizard, which
 * `chooseRepositories` opens to configure the repositories below, and runs it.
 */
export function createProgram(chooseRepositories: () => Promise<void>): Command {
  const program = new Command()
    .name("railguard")
    .description("Configure an AI-assisted development environment for this repository")
    .version(engineVersion)
    .option("--cwd <path>", "repository root", process.cwd())
    .option("--source <path>", "use this local Railguard checkout for project content")
    .option("--plain", "render human output without terminal styling", false)
    .showHelpAfterError()
    .exitOverride();

  // Updating a pin or managing global engines must work even when the pinned engine is unavailable.
  const commandsWithoutDelegation = new Set(["refresh-latest", "update", "self-update", "versions"]);
  program.hook("preAction", (_program, actionCommand) => {
    const options = actionCommand.optsWithGlobals() as Readonly<Record<string, unknown>>;
    if (!commandsWithoutDelegation.has(actionCommand.name())) {
      const status = delegateToPinnedEngine(rootFrom(options), process.argv.slice(2));
      if (status !== null) process.exit(status);
    }
  });

  const commandsWithoutUpdateNotice = new Set(["refresh-latest", "update", "self-update"]);
  program.hook("postAction", async (_program, actionCommand) => {
    if (!commandsWithoutUpdateNotice.has(actionCommand.name())) await printUpdateNotice();
  });

  addFormat(program.command("status").description("Report stacks, harnesses, recommendations, drift and readiness"))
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
      .option("--recommended", "include recommendations from railguard status", false)
      .option("--repositories [languages...]", "configure the repositories below this one, with what is recommended for these languages")
      .option("--add <components...>", "direct component references")
      .option("--harness <harnesses...>", "harness targets to add (required on first initialization)")
      .option("--set <assignments...>", "component input assignment COMPONENT.INPUT=JSON")
      .option("--plan-only", "review without applying", false)
      .option("--yes", "approve and apply the exact generated plan", false),
  ).action(async (given: Readonly<Record<string, unknown>>, command: Command) => {
    // Alone in a terminal it asks for the rest.
    if (given.repositories === true && process.stdin.isTTY && process.stdout.isTTY &&
      ["recommended", "add", "harness", "set", "planOnly", "yes"].every((name) => !given[name])) {
      return await chooseRepositories();
    }
    await invoke("init", command, (options) => {
      const repositories = parseRepositories(options.repositories);
      const recommended = Boolean(options.recommended) || (repositories?.length ?? 0) > 0;
      const add = parseRefs(options.add);
      const setInputs = parseAssignments(options.set);
      if (!recommended && repositories === undefined && add.length === 0 && setInputs.length === 0) {
        throw new CommandInputError("init requires --recommended, --add, --set or --repositories");
      }
      return {
        command: "init",
        root: rootFrom(options),
        recommended,
        ...(repositories === undefined ? {} : { repositories }),
        add,
        targets: options.harness === undefined ? [] : parseTargets(options.harness),
        setInputs,
        approve: mutationApproval(options),
      };
    });
  });

  program
    .command("connect")
    .description("Check the commits and pushes of the repositories below with the Railguard above them")
    .argument("[checkout]", "root of one clone or linked worktree; without it, every one below this folder")
    .option("--off", "disconnect, before removing the worktree", false)
    .action(async (checkout: string | undefined, options: { readonly off: boolean }, command: Command) => {
      await direct(async () => {
        process.exitCode = checkout === undefined ? await runConnectBelow(rootFrom(command.optsWithGlobals()), options.off)
          : await runConnect(resolve(rootFrom(command.optsWithGlobals()), checkout), options.off);
      });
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

  addFormat(
    program
      .command("sync")
      .description("Check, review or apply project content updates from the current source")
      .option("--repair", "restore drifted Railguard-owned files and sections", false)
      .option("--check", "report whether changes are available", false)
      .option("--plan-only", "review without applying", false)
      .option("--yes", "approve and apply the exact generated plan", false),
  ).action(async (_options, command) => {
    await invoke("sync", command, (options) => ({
      command: "sync",
      root: rootFrom(options),
      action: syncAction(options),
      repair: Boolean(options.repair),
    }));
  });

  const catalog = program.command("catalog").description("Inspect the current project-content catalog");
  addFormat(
    catalog
      .command("list")
      .description("List catalog components")
      .option("--type <type>", "filter by component type")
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
      .argument("<component>", "typed component reference")
  ).action(async (component: string, _options, command) => {
    await invoke("catalog-show", command, () => ({
      command: "catalog-show",
      ref: parseComponent(component),
    }));
  });

  for (const stage of ["check", "verify"] as const) {
    addFormat(
      program
        .command(stage)
        .description(
          stage === "check"
            ? "Run the fast checks on changes"
            : "Run whole-repository checks and change checks",
        )
        .option("--changed", "judge only what changed relative to the base branch", false)
        .option("--staged", "judge only what is staged for the next commit", false)
        .option("--git-hook <event>", "run profiles enabled for pre-commit or pre-push")
        .option("--if-enabled", "with --git-hook, pass when the configuration turns that hook off", false)
        .option("--base <ref>", "compare with this ref (defaults to the merge-base with the default branch)")
    ).action(async (_options, command: Command) => {
      await direct(() => runVerification(stage, command));
    });
  }

  addFormat(
    program
      .command("update")
      .description("Move this repository to the latest Railguard release")
      .option("--check", "report whether a newer release exists", false)
      .option("--plan-only", "review the update without applying it", false)
      .option("--yes", "pin the new version and apply its content", false)
      .option("--to <version>", "pin this exact release instead of the latest, also to go back")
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
        format: outputFormat(options) === "json" ? "json" : "text",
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

  addDetailedHelp(program, catalog);
  return program;
}
