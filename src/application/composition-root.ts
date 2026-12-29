import { availableParallelism } from "node:os";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { portableHarnessAdapters } from "../adapters/harness/portable-adapters.js";
import { NodeChangeSetReader, withStagedCheckout } from "../adapters/platform/git/node-change-set-reader.js";
import { NodePolicyReview } from "../adapters/platform/git/policy-review.js";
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
import { createDefaultContentSource } from "../catalog/source/content-source-composition.js";
import type { ContentSource, ContentSourceProgress } from "../catalog/source/content-source.js";
import { SourcedCatalog } from "../catalog/source/sourced-catalog.js";
import type { ExecutableProbe } from "../domain/harness/model.js";
import { DefaultProjectObserver } from "../domain/observation/observer.js";
import { DefaultProjectProjectionCoordinator } from "../domain/harness/projection-coordinator.js";
import { DefaultReconciler } from "../domain/reconciliation/reconciler.js";
import { DefaultRepositoryAssessment } from "../domain/repository/assessment.js";
import { DefaultResolver } from "../domain/resolution/resolver.js";
import { DurableProjectPlanner } from "../domain/transaction/project-planner.js";
import { engineVersion, releaseRepository } from "./engine-release.js";
import { RailguardApplication } from "./railguard-application.js";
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
  readonly events?: ApplicationEventSink;
}

export interface DefaultApplicationRuntime {
  readonly application: RailguardApplication;
  readonly verification: VerificationService;
  dispose(): Promise<void>;
}

export async function createDefaultApplication(
  options: DefaultApplicationOptions = {},
): Promise<DefaultApplicationRuntime> {
  const inventory = new NodeRepositoryInventory();
  const stackAdapters = registeredStackAdapters();
  const assessment = new DefaultRepositoryAssessment(stackAdapters);
  const executableProbe = options.executableProbe ?? new NodeExecutableProbe();
  const harnesses = portableHarnessAdapters(executableProbe);
  const gitConfig = new NodeGitConfig();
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
    new ChangeCheckProvider(changeSets),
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
    projectors: [new SharedSkillProjector(), quality, instructions],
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
    // Without the variables a hook sets, which name the repository being committed.
    policyReview: new NodePolicyReview(unitProcessRunner),
    observer: new DefaultProjectObserver(gitConfig),
    reconciler: new DefaultReconciler(),
    missingTools: (root) => verification.missingTools(root),
    ...(options.events === undefined ? {} : { events: options.events }),
  });
  const verification: VerificationService = new VerificationService({
    hasExecutable: async (name) => (await executableProbe.probe(name, [])).detected,
    scan: (root, staged) => application.verificationScan(root, staged),
    withStagedCheckout,
    async unstaged(root) {
      const result = await processRunner.run("git", [
        "status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=none", "--no-renames",
      ], { cwd: root });
      if (result.exitCode !== 0 || result.stdout === null) throw new Error("Unable to compare the working tree with the index.");
      return result.stdout.split("\0").filter(entry => entry && entry[1] !== " ").map(entry => entry.slice(3));
    },
    changeSets,
    providers: checkProviders,
    script: new NodeVerifyScript(unitProcessRunner),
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
