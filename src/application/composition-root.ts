import { availableParallelism } from "node:os";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CodexAdapter } from "../adapters/harness/codex/codex-adapter.js";
import { CodexMcpSessionAdapter } from "../adapters/harness/codex/codex-mcp-session-adapter.js";
import { ClaudeCodeAdapter } from "../adapters/harness/claude-code/claude-code-adapter.js";
import { ClaudeCodeMcpSessionAdapter } from "../adapters/harness/claude-code/claude-code-mcp-session-adapter.js";
import { CursorAdapter } from "../adapters/harness/cursor/cursor-adapter.js";
import { CursorMcpSessionAdapter } from "../adapters/harness/cursor/cursor-mcp-session-adapter.js";
import { OpenCodeAdapter } from "../adapters/harness/opencode/opencode-adapter.js";
import { OpenCodeMcpSessionAdapter } from "../adapters/harness/opencode/opencode-mcp-session-adapter.js";
import { VsCodeAdapter } from "../adapters/harness/vscode/vscode-adapter.js";
import { VsCodeMcpSessionAdapter } from "../adapters/harness/vscode/vscode-mcp-session-adapter.js";
import { NodeInteractiveCommandRunner } from "../adapters/platform/process/node-interactive-command-runner.js";
import { NodeChangeSetReader } from "../adapters/platform/git/node-change-set-reader.js";
import { NodeRevisionCheckouts } from "../adapters/platform/git/node-revision-checkouts.js";
import { GitHubPullRequests } from "../adapters/platform/github/github-pull-requests.js";
import { NodeGitConfig } from "../adapters/platform/git/node-git-config.js";
import { NodeGitHookInventory } from "../adapters/platform/git/node-git-hook-inventory.js";
import { NodeExecutableProbe } from "../adapters/platform/process/node-executable-probe.js";
import { NodeProcessRunner, withoutGitRepository } from "../adapters/platform/process/node-process-runner.js";
import { NodeRepositoryInventory } from "../adapters/platform/repository-inventory/node-repository-inventory.js";
import { NodeRepositoryGate } from "../adapters/platform/repository-gate/node-repository-gate.js";
import { NodeProjectStateStore } from "../adapters/platform/state/project-state-store.js";
import { NodeMutationEngine } from "../adapters/platform/transaction/node-mutation-engine.js";
import { PinnedToolInstaller, toolCacheRoot } from "../adapters/platform/tools/pinned-tool.js";
import { QualityProjector } from "../adapters/project/quality/quality-projector.js";
import { InstructionProjector } from "../adapters/project/instructions/instruction-projector.js";
import { SharedSkillProjector } from "../adapters/project/skills/shared-skill-projector.js";
import { registeredCheckProviders, registeredStackAdapters } from "../adapters/stack/registry.js";
import { ChangeCheckProvider } from "../adapters/verification/change-check-provider.js";
import { CommandCheckProvider } from "../adapters/verification/command-check-provider.js";
import { SecretCheckProvider } from "../adapters/verification/secret-check-provider.js";
import { NodeVerifyScript } from "../adapters/verification/node-verify-script.js";
import { UnverifiedChangeStore } from "../adapters/verification/unverified-change-store.js";
import { ActivityLogStore } from "../adapters/verification/activity-log-store.js";
import { GitAcceptanceHistory } from "../adapters/verification/acceptance-history.js";
import { createDefaultContentSource } from "../catalog/source/content-source-composition.js";
import type { ContentSource, ContentSourceProgress } from "../catalog/source/content-source.js";
import { SourcedCatalog } from "../catalog/source/sourced-catalog.js";
import type { ExecutableProbe } from "../domain/harness/model.js";
import type { CommandRunner } from "../domain/process/command-runner.js";
import { DefaultProjectObserver } from "../domain/observation/observer.js";
import { DefaultProjectProjectionCoordinator } from "../domain/harness/projection-coordinator.js";
import { DefaultReconciler } from "../domain/reconciliation/reconciler.js";
import { DefaultRepositoryAssessment } from "../domain/repository/assessment.js";
import { DefaultResolver } from "../domain/resolution/resolver.js";
import { DurableProjectPlanner } from "../domain/transaction/project-planner.js";
import { engineVersion, releaseRepository } from "./engine-release.js";
import { RailguardApplication } from "./railguard-application.js";
import { McpSessionCoordinator } from "./mcp-session-coordinator.js";
import type { ApplicationEventSink } from "./model.js";
import { VerificationService } from "./verification-service.js";

export interface DefaultApplicationOptions {
  readonly sourcePath?: string;
  readonly catalogFile?: string;
  readonly contentSource?: ContentSource;
  readonly environment?: Readonly<NodeJS.ProcessEnv>;
  readonly contentCacheRoot?: string;
  readonly developmentCatalogFile?: string;
  readonly executableProbe?: ExecutableProbe;
  readonly mcpCommandRunner?: CommandRunner;
  readonly events?: ApplicationEventSink;
}

export interface DefaultApplicationRuntime {
  readonly application: RailguardApplication;
  readonly verification: VerificationService;
  dispose(): Promise<void>;
}

/**
 * The local records hooks and `railguard report` use, without loading the catalog: the unverified
 * change, agent hook activity and accepted findings.
 */
export function createLocalRecords(): {
  readonly unverified: UnverifiedChangeStore;
  readonly activity: ActivityLogStore;
  readonly history: GitAcceptanceHistory;
} {
  const process = new NodeProcessRunner();
  return {
    unverified: new UnverifiedChangeStore(process),
    activity: new ActivityLogStore(process),
    history: new GitAcceptanceHistory(process),
  };
}

export async function createDefaultApplication(
  options: DefaultApplicationOptions = {},
): Promise<DefaultApplicationRuntime> {
  const inventory = new NodeRepositoryInventory();
  const stackAdapters = registeredStackAdapters();
  const assessment = new DefaultRepositoryAssessment(stackAdapters);
  const executableProbe = options.executableProbe ?? new NodeExecutableProbe();
  const harnesses = [
    new ClaudeCodeAdapter(executableProbe),
    new CodexAdapter(executableProbe),
    new CursorAdapter(executableProbe),
    new OpenCodeAdapter(executableProbe),
    new VsCodeAdapter(executableProbe),
  ];
  const gitConfig = new NodeGitConfig();
  const commandRunner = options.mcpCommandRunner ?? new NodeInteractiveCommandRunner();
  const progress = (event: ContentSourceProgress) =>
    options.events?.({
      operation: "catalog",
      phase: `source:${event.phase}`,
      status: event.status,
      message: event.message,
      ...(event.current === undefined ? {} : { current: event.current }),
      ...(event.total === undefined ? {} : { total: event.total }),
    });
  const contentSource = options.contentSource ?? createDefaultContentSource({
    ...(options.sourcePath === undefined ? {} : { sourcePath: options.sourcePath }),
    ...(options.catalogFile === undefined ? {} : { catalogFile: options.catalogFile }),
    developmentCatalogFile: options.developmentCatalogFile ?? defaultCatalogFile(),
    ...(options.environment === undefined ? {} : { environment: options.environment }),
    ...(options.contentCacheRoot === undefined ? {} : { cacheRoot: options.contentCacheRoot }),
    progress,
  });
  const processRunner = new NodeProcessRunner();
  // A hook runs the engine with Git's repository variables set; the engine's own Git reads need
  // them (a commit's index), but a unit's tools must find the repository from their directory.
  const unitProcessRunner = new NodeProcessRunner(() => withoutGitRepository(process.env));
  const changeSets = new NodeChangeSetReader(processRunner);
  const checkProviders = [
    ...registeredCheckProviders(unitProcessRunner),
    new CommandCheckProvider(unitProcessRunner),
    new ChangeCheckProvider(processRunner, changeSets),
    new SecretCheckProvider(
      processRunner,
      changeSets,
      new PinnedToolInstaller({ cacheRoot: toolCacheRoot(options.environment ?? process.env), process: processRunner }),
    ),
  ];
  const quality = new QualityProjector(
    executableProbe,
    new NodeGitHookInventory(),
    { version: engineVersion, repository: releaseRepository },
    checkProviders,
  );
  const instructions = new InstructionProjector();
  const projectionCoordinator = new DefaultProjectProjectionCoordinator();
  const application = new RailguardApplication({
    catalog: new SourcedCatalog({
      source: contentSource,
      supportedLanguages: stackAdapters.map((adapter) => adapter.id),
    }),
    inventory,
    repositoryGate: new NodeRepositoryGate(),
    assessment,
    resolver: new DefaultResolver(),
    harnesses,
    projectors: [
      new SharedSkillProjector(),
      {
        async project(...args) {
          const checks = await quality.project(...args);
          const guidance = await instructions.project(...args, checks.units);
          return projectionCoordinator.coordinate([checks, guidance]);
        },
      },
    ],
    projectionCoordinator,
    planner: new DurableProjectPlanner(gitConfig),
    mutationEngine: new NodeMutationEngine(
      gitConfig,
      (event) =>
        options.events?.({
          operation: "apply",
          phase: event.unitId === undefined ? event.phase : `${event.phase}:${event.unitId}`,
          status: event.status,
          message: event.message,
          ...(event.current === undefined ? {} : { current: event.current }),
          ...(event.total === undefined ? {} : { total: event.total }),
        }),
    ),
    projectState: new NodeProjectStateStore(),
    observer: new DefaultProjectObserver(gitConfig),
    reconciler: new DefaultReconciler(),
    mcpSessions: new McpSessionCoordinator({
      adapters: [
        new ClaudeCodeMcpSessionAdapter(commandRunner),
        new CodexMcpSessionAdapter(commandRunner),
        new CursorMcpSessionAdapter(commandRunner, executableProbe),
        new OpenCodeMcpSessionAdapter(commandRunner),
        new VsCodeMcpSessionAdapter(),
      ],
      progress: (event) => options.events?.({
        operation: "mcp-session",
        phase: `${event.operation}:${event.target}`,
        status: event.status,
        message: event.message,
      }),
    }),
    ...(options.events === undefined ? {} : { events: options.events }),
  });
  const verification = new VerificationService({
    scan: (root) => application.scan(root),
    changeSets,
    providers: checkProviders,
    script: new NodeVerifyScript(unitProcessRunner),
    pullRequests: new GitHubPullRequests(processRunner, options.environment ?? process.env),
    revisions: new NodeRevisionCheckouts(processRunner),
    // Go, linters and scanners spread over every core themselves: a few at once overlap their
    // serial parts without starving each other.
    concurrency: Math.max(1, Math.min(4, Math.floor(availableParallelism() / 2))),
  });
  return Object.freeze({
    application,
    verification,
    async dispose() {
      // Durable state is repository-owned; there is no process-local store to remove.
    },
  });
}

function defaultCatalogFile(): string {
  const moduleDirectory = dirname(fileURLToPath(import.meta.url));
  return resolve(
    moduleDirectory,
    basename(moduleDirectory) === "dist" ? "../railguard.yaml" : "../../railguard.yaml",
  );
}
