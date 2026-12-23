import { execFile, execFileSync } from "node:child_process";
import { chmod, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { InstructionProjector } from "../../src/adapters/project/instructions/instruction-projector.js";
import { NodeRepositoryInventory } from "../../src/adapters/platform/repository-inventory/node-repository-inventory.js";
import { NodeProjectStateStore } from "../../src/adapters/platform/state/project-state-store.js";
import { NodeGitConfig } from "../../src/adapters/platform/git/node-git-config.js";
import { NodeMutationEngine } from "../../src/adapters/platform/transaction/node-mutation-engine.js";
import { FilesystemCatalog } from "../../src/catalog/filesystem-catalog.js";
import type { GitConfigPort, GitConfigValue } from "../../src/domain/planning/model.js";
import type { ManagedProjection } from "../../src/domain/projection/model.js";
import { DefaultResolver } from "../../src/domain/resolution/resolver.js";
import { DefaultProjectProjectionCoordinator } from "../../src/domain/harness/projection-coordinator.js";
import {
  capabilityId,
  componentRef,
  harnessTargetId,
  relativePosixPath,
} from "../../src/domain/shared/types.js";
import { DurableProjectPlanner } from "../../src/domain/transaction/project-planner.js";
import { DesiredStateModule } from "../../src/domain/project-state/desired-state.js";
import { createTempRepository } from "../helpers/temp-repository.js";
import { repositoryAssessment } from "../helpers/repository-assessment.js";
import { registeredLanguages } from "../helpers/languages.js";

const execute = promisify(execFile);

describe("NodeMutationEngine", () => {
  it("commits project state, restarts as a no-op, and leaves clean observed ownership", async () => {
    const foreign = {
      "CLAUDE.md": "# Local instructions\n",
      ".codex/config.toml": "model = 'local'\n",
      ".claude/settings.json": "{}\n",
      ".mcp.json": "preserve invalid JSON too\n",
    };
    const repository = await gitRepository({ "AGENTS.md": "# User\n", ...foreign });
    const gitConfig = memoryGitConfig();
    try {
      const prepared = await prepare(repository.root, gitConfig);
      const engine = new NodeMutationEngine(gitConfig);

      const applied = await engine.apply(prepared.plan);

      expect(applied.kind).toBe("applied");
      if (prepared.plan.desiredAfter === null || prepared.plan.lockAfter === null) {
        throw new Error("Expected installed durable state");
      }
      expect(await readFile(join(repository.root, ".railguard/project.yaml"), "utf8")).toBe(
        prepared.plan.desiredAfter.bytes.toString(),
      );
      expect(await readFile(join(repository.root, ".railguard/lock.json"), "utf8")).toBe(
        prepared.plan.lockAfter.bytes.toString(),
      );
      expect(await readFile(join(repository.root, "AGENTS.md"), "utf8")).toContain(
        '<!-- railguard:managed:start id="workflow" -->',
      );

      for (const [path, contents] of Object.entries(foreign)) {
        expect(await readFile(join(repository.root, path), "utf8")).toBe(contents);
      }
      const state = new NodeProjectStateStore();
      const desired = await state.loadDesired(repository.root, prepared.catalog);
      expect(desired.kind).toBe("ready");
      if (desired.kind !== "ready") return;
      const lock = await state.loadLock(repository.root, {
        desiredDigest: desired.digest,
        catalog: prepared.catalog,
      });
      expect(lock.kind).toBe("ready");
      if (lock.kind !== "ready") return;
      const snapshot = await new NodeRepositoryInventory().snapshot(repository.root);
      const noOp = await new DurableProjectPlanner(gitConfig).plan({
        mode: "reconcile",
        snapshot,
        catalog: prepared.catalog,
        resolution: prepared.resolution,
        projections: prepared.projections,
        desiredBefore: desired,
        lockBefore: lock,
        desiredAfter: desired,
      });
      expect(noOp.kind).toBe("ready");
      if (noOp.kind !== "ready") return;
      expect(noOp.operations).toEqual([]);
      expect((await engine.apply(noOp)).kind).toBe("no-changes");
    } finally {
      await repository.cleanup();
    }
  });

  it("rejects the entire plan when the repository changes after review", async () => {
    const repository = await gitRepository({ "AGENTS.md": "# User\n" });
    const gitConfig = memoryGitConfig();
    try {
      const prepared = await prepare(repository.root, gitConfig);
      await writeFile(join(repository.root, "AGENTS.md"), "# changed after review\n");

      const result = await new NodeMutationEngine(gitConfig).apply(prepared.plan);

      expect(result.kind).toBe("rejected");
      expect(result.changedPaths).toEqual([]);
      expect(await readFile(join(repository.root, "AGENTS.md"), "utf8")).toBe(
        "# changed after review\n",
      );
      await expect(readFile(join(repository.root, ".railguard/project.yaml"))).rejects.toMatchObject({
        code: "ENOENT",
      });
    } finally {
      await repository.cleanup();
    }
  });

  it("rejects creating a directory through a symlinked ancestor", async () => {
    const repository = await gitRepository({ "AGENTS.md": "# User\n" });
    const outside = await mkdtemp(join(tmpdir(), "railguard-outside-"));
    const gitConfig = memoryGitConfig();
    try {
      await symlink(outside, join(repository.root, "escape"));
      const prepared = await prepare(repository.root, gitConfig);
      const template = prepared.plan.operations.find((operation) => operation.kind === "create-directory");
      if (template === undefined) throw new Error("Expected a planned directory");
      const plan = Object.freeze({
        ...prepared.plan,
        operations: Object.freeze([
          Object.freeze({ ...template, path: relativePosixPath("escape/created") }),
        ]),
      });

      const result = await new NodeMutationEngine(gitConfig).apply(plan);

      expect(result.kind).toBe("rejected");
      expect(await readdir(outside)).toEqual([]);
    } finally {
      await Promise.all([repository.cleanup(), rm(outside, { recursive: true, force: true })]);
    }
  });

  it("refuses to activate an unrelated executable in the proposed hooks directory", async () => {
    const path = ".railguard/hooks/post-commit";
    const repository = await gitRepository({ [path]: "#!/bin/sh\nexit 0\n" });
    try {
      await chmod(join(repository.root, path), 0o755);
      await expect(prepare(repository.root, memoryGitConfig(), true)).rejects.toThrow("planning.git-hooks.foreign");
      expect(await readFile(join(repository.root, path), "utf8")).toBe("#!/bin/sh\nexit 0\n");
    } finally {
      await repository.cleanup();
    }
  });

  it.each([false, true])("rolls back activation without deleting a concurrent Git setting (changed=%s)", async (changed) => {
    const repository = await gitRepository({});
    const gitConfig = new NodeGitConfig();
    try {
      const { plan } = await prepare(repository.root, gitConfig, true);
      const engine = new NodeMutationEngine(gitConfig, (event) => {
        if (event.phase !== "verify" || event.status !== "started") return;
        if (changed) execFileSync("git", ["-C", repository.root, "config", "--local", "core.hooksPath", ".custom"]);
        throw new Error("late verification failure");
      });
      const result = await engine.apply(plan);
      expect(result.kind).toBe(changed ? "recovery-required" : "rolled-back");
      const current = await gitConfig.get(repository.root, "core.hooksPath");
      if (changed) expect(current).toMatchObject({ kind: "value", value: ".custom" });
      else expect(current).toEqual({ kind: "absent" });
    } finally {
      await repository.cleanup();
    }
  });

  it("restores every prior unit when a late Git effect fails", async () => {
    const repository = await gitRepository({ "AGENTS.md": "# User\n" });
    let value: GitConfigValue = Object.freeze({ kind: "absent" });
    const gitConfig: GitConfigPort = {
      async get() {
        return value;
      },
      async set(_root, _key, next) {
        if (next.kind !== "absent") throw new Error("simulated Git config failure");
        value = Object.freeze({ kind: "absent" });
      },
    };
    try {
      const prepared = await prepare(repository.root, gitConfig, true);
      const baseline = await new NodeRepositoryInventory().snapshot(repository.root);

      const result = await new NodeMutationEngine(gitConfig).apply(prepared.plan);

      expect(result.kind).toBe("rolled-back");
      expect((await new NodeRepositoryInventory().snapshot(repository.root)).fingerprint).toBe(
        baseline.fingerprint,
      );
      expect(value).toEqual({ kind: "absent" });
      expect(await readFile(join(repository.root, "AGENTS.md"), "utf8")).toBe("# User\n");
    } finally {
      await repository.cleanup();
    }
  });

  it("restores applied units when the operation is cancelled mid-apply", async () => {
    const repository = await gitRepository({ "AGENTS.md": "# User\n" });
    const gitConfig = memoryGitConfig();
    try {
      const prepared = await prepare(repository.root, gitConfig);
      const baseline = await new NodeRepositoryInventory().snapshot(repository.root);
      const controller = new AbortController();
      let applied = 0;
      const engine = new NodeMutationEngine(gitConfig, (event) => {
        if (event.phase === "apply" && event.status === "completed" && ++applied === 2) controller.abort();
      });

      const result = await engine.apply(prepared.plan, { signal: controller.signal });

      expect(result.kind).toBe("rolled-back");
      expect(result.diagnostics.map((entry) => entry.code)).toEqual(["apply.cancelled"]);
      expect((await new NodeRepositoryInventory().snapshot(repository.root)).fingerprint).toBe(
        baseline.fingerprint,
      );
    } finally {
      await repository.cleanup();
    }
  });
});

async function prepare(root: string, gitConfig: GitConfigPort, withGitEffect = false) {
  const catalogResult = await new FilesystemCatalog({
    catalogFile: resolve("railguard.yaml"),
    supportedLanguages: registeredLanguages(),
  }).load();
  if (catalogResult.kind !== "ready") throw new Error("Expected catalog");
  const catalog = catalogResult.catalog;
  const resolution = new DefaultResolver().resolve({
    catalog,
    directSelections: [componentRef("skill:testing")],
    projectUnits: [],
    targets: [
      { target: harnessTargetId("codex"), capabilities: [capabilityId("project.skills")] },
    ],
  });
  if (resolution.kind !== "ready") throw new Error("Expected resolution");
  const snapshot = await new NodeRepositoryInventory().snapshot(root);
  const projectProjection = new DefaultProjectProjectionCoordinator().coordinate([
    await new InstructionProjector().project(
      resolution,
      catalog,
      snapshot,
      repositoryAssessment(snapshot),
      [harnessTargetId("codex")],
      { state: { selections: [] } },
    ),
  ]);
  const projection: ManagedProjection = withGitEffect
    ? Object.freeze({
        ...projectProjection,
        units: Object.freeze([
          ...projectProjection.units,
          Object.freeze({
            kind: "local-effect" as const,
            ownershipId: "codex.test.activation",
            sources: Object.freeze([componentRef("skill:testing")]),
            intent: Object.freeze({
              kind: "git-config" as const,
              owner: "codex:test.activation",
              path: relativePosixPath(".git/config"),
              key: "core.hooksPath" as const,
              value: ".railguard/hooks",
            }),
          }),
        ]),
      })
    : projectProjection;
  const desired = new DesiredStateModule().evaluate(
    { kind: "draft", targets: ["codex"], selections: [{ ref: "skill:testing" }] },
    catalog,
  );
  if (desired.kind !== "ready") throw new Error("Expected desired state");
  const projections = Object.freeze([projection]);
  const plan = await new DurableProjectPlanner(gitConfig).plan({
    mode: "reconcile",
    snapshot,
    catalog,
    resolution,
    projections,
    desiredBefore: null,
    lockBefore: null,
    desiredAfter: desired,
  });
  if (plan.kind !== "ready") throw new Error(`Expected ready plan: ${plan.diagnostics[0]?.code}`);
  return { catalog, resolution, projections, plan };
}

function memoryGitConfig(): GitConfigPort {
  let value: GitConfigValue = Object.freeze({ kind: "absent" });
  return {
    async get() {
      return value;
    },
    async set(_root, _key, next) {
      value = next;
    },
  };
}

async function gitRepository(files: Readonly<Record<string, string>>) {
  const repository = await createTempRepository(files);
  await execute("git", ["init", "--quiet", repository.root]);
  return repository;
}
