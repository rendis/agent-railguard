import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { NodeRepositoryInventory } from "../../src/adapters/platform/repository-inventory/node-repository-inventory.js";
import { NodeProcessRunner } from "../../src/adapters/platform/process/node-process-runner.js";
import { QualityProjector } from "../../src/adapters/project/quality/quality-projector.js";
import { registeredCheckProviders } from "../../src/adapters/stack/registry.js";
import { FilesystemCatalog } from "../../src/catalog/filesystem-catalog.js";
import type { ExecutableProbe } from "../../src/domain/harness/model.js";
import type { GitHookInventory } from "../../src/domain/project/model.js";
import { DefaultResolver } from "../../src/domain/resolution/resolver.js";
import {
  ReadonlyBytes,
  capabilityId,
  componentRef,
  harnessTargetId,
  languageId,
} from "../../src/domain/shared/types.js";
import { createTempRepository } from "../helpers/temp-repository.js";
import { registeredLanguages } from "../helpers/languages.js";

const available: ExecutableProbe = {
  async probe(command) {
    return { detected: true, path: `/test/${command}`, version: "test", diagnostics: [] };
  },
};

const availableWithoutVersionCommands: ExecutableProbe = {
  async probe(command, args) {
    if (args.length === 0) {
      return { detected: true, path: `/test/${command}`, version: null, diagnostics: [] };
    }
    return {
      detected: true,
      path: `/test/${command}`,
      version: null,
      diagnostics: [{
        code: "harness.executable.version-unavailable",
        severity: "warning",
        phase: "harness",
        subjects: [],
        location: null,
        message: "The executable does not expose a version command.",
        evidence: [args.join(" ")],
        impact: "A present prerequisite is reported with a misleading warning.",
        action: null,
      }],
    };
  },
};

const engine = { version: "1.2.3", repository: "example/railguard" };

/** A repository without project units, targets or selected inputs. */
const bytes = new ReadonlyBytes(Buffer.from("selections: []\n"));
const noUnits = [{ projectUnits: [] } as never, [], { state: { selections: [] }, bytes }] as const;

const noHooks: GitHookInventory = {
  async executableDefaultHooks() {
    return [];
  },
};

describe("QualityProjector", () => {
  it("requires prerequisite presence without requiring version commands", async () => {
    const repository = await createTempRepository({});
    try {
      const catalogResult = await new FilesystemCatalog({
        catalogFile: resolve("railguard.yaml"),
        supportedLanguages: registeredLanguages(),
      }).load();
      if (catalogResult.kind !== "ready") throw new Error("Expected ready catalog");
      const profile = componentRef("verification-profile:go-quality");
      const resolution = new DefaultResolver().resolve({
        catalog: catalogResult.catalog,
        directSelections: [profile],
        projectUnits: [],
        targets: [{
          target: harnessTargetId("codex"),
          capabilities: [capabilityId("project.instructions")],
        }],
      });
      if (resolution.kind !== "ready") throw new Error("Expected ready resolution");
      const snapshot = await new NodeRepositoryInventory().snapshot(repository.root);

      const projection = await new QualityProjector(availableWithoutVersionCommands,
        noHooks,
        engine, []).project(resolution, catalogResult.catalog, snapshot, ...noUnits);

      expect(projection.diagnostics).not.toContainEqual(
        expect.objectContaining({ code: "harness.executable.version-unavailable" }),
      );
    } finally {
      await repository.cleanup();
    }
  });

  it("reports a missing prerequisite as quality.executable.missing", async () => {
    const repository = await createTempRepository({});
    try {
      const catalogResult = await new FilesystemCatalog({
        catalogFile: resolve("railguard.yaml"),
        supportedLanguages: registeredLanguages(),
      }).load();
      if (catalogResult.kind !== "ready") throw new Error("Expected ready catalog");
      const profile = componentRef("verification-profile:go-quality");
      const resolution = new DefaultResolver().resolve({
        catalog: catalogResult.catalog,
        directSelections: [profile],
        projectUnits: [],
        targets: [{
          target: harnessTargetId("codex"),
          capabilities: [capabilityId("project.instructions")],
        }],
      });
      if (resolution.kind !== "ready") throw new Error("Expected ready resolution");
      const snapshot = await new NodeRepositoryInventory().snapshot(repository.root);
      const missing: ExecutableProbe = {
        async probe() {
          return { detected: false, path: null, version: null, diagnostics: [] };
        },
      };

      const projection = await new QualityProjector(missing, noHooks, engine, []).project(
        resolution,
        catalogResult.catalog,
        snapshot,
        ...noUnits,
      );

      expect(projection.diagnostics).toContainEqual(
        expect.objectContaining({ code: "quality.executable.missing" }),
      );
      expect(projection.diagnostics).not.toContainEqual(
        expect.objectContaining({ code: "quality.make.missing" }),
      );
    } finally {
      await repository.cleanup();
    }
  });

  it("projects a Git gate in a repository without Go when a language-less profile is selected", async () => {
    const repository = await createTempRepository({
      "package.json": "{\"name\":\"web\",\"private\":true}\n",
      "src/index.ts": "export const ready = true;\n",
    });
    try {
      const catalogResult = await new FilesystemCatalog({
        catalogFile: resolve("railguard.yaml"),
        supportedLanguages: registeredLanguages(),
      }).load();
      if (catalogResult.kind !== "ready") throw new Error("Expected ready catalog");
      const resolution = new DefaultResolver().resolve({
        catalog: catalogResult.catalog,
        directSelections: [
          componentRef("git-gate:pre-commit-check"),
          componentRef("verification-profile:secret-guard"),
        ],
        projectUnits: [],
        targets: [{
          target: harnessTargetId("codex"),
          capabilities: [capabilityId("project.instructions")],
        }],
      });
      if (resolution.kind !== "ready") throw new Error("Expected ready resolution");
      const snapshot = await new NodeRepositoryInventory().snapshot(repository.root);
      const onlyGit: ExecutableProbe = {
        async probe(command) {
          return command === "git"
            ? { detected: true, path: "/test/git", version: "test", diagnostics: [] }
            : { detected: false, path: null, version: null, diagnostics: [] };
        },
      };

      const projection = await new QualityProjector(onlyGit, noHooks, engine, []).project(
        resolution,
        catalogResult.catalog,
        snapshot,
        ...noUnits,
      );

      expect(resolution.components.map((component) => component.ref)).not.toContain(
        "verification-profile:go-quality",
      );
      expect(projection.diagnostics).toEqual([]);
      const hook = projection.units.find(
        (unit) =>
          unit.kind === "artifact" &&
          unit.intent.kind === "file" &&
          unit.intent.path === ".railguard/hooks/pre-commit",
      );
      expect(hook?.kind === "artifact" && hook.intent.kind === "file"
        ? Buffer.from(hook.intent.bytes.copy()).toString("utf8")
        : "").toContain(".railguard/bin/railguard check --changed --staged --git-hook pre-commit");
    } finally {
      await repository.cleanup();
    }
  });

  it("verification profiles also install the default gates alongside the pinned launcher", async () => {
    const repository = await createTempRepository({});
    try {
      const catalogResult = await new FilesystemCatalog({
        catalogFile: resolve("railguard.yaml"),
        supportedLanguages: registeredLanguages(),
      }).load();
      if (catalogResult.kind !== "ready") throw new Error("Expected ready catalog");
      const profiles = [
        componentRef("verification-profile:go-quality"),
        componentRef("verification-profile:go-assurance"),
      ];
      const resolution = new DefaultResolver().resolve({
        catalog: catalogResult.catalog,
        directSelections: profiles,
        projectUnits: [],
        targets: [{
          target: harnessTargetId("codex"),
          capabilities: [capabilityId("project.instructions")],
        }],
      });
      if (resolution.kind !== "ready") throw new Error("Expected ready resolution");
      const snapshot = await new NodeRepositoryInventory().snapshot(repository.root);

      const projection = await new QualityProjector(available, noHooks, engine, []).project(
        resolution,
        catalogResult.catalog,
        snapshot,
        ...noUnits,
      );

      expect(projection.units.map((unit) => unit.ownershipId)).toEqual([
        "project.git-gate.pre-commit", "project.git-gate.pre-push", "project.git-gates.activation", "project.launcher", "project.verify-script",
      ]);
      const blocked = projection.units.find(unit => unit.ownershipId === "project.verify-script");
      if (blocked?.intent.kind !== "file") throw new Error("Missing CI blocker for an unmatched stack");
      expect(blocked.intent.bytes.toString()).toContain("No matching project");
      expect(blocked.intent.bytes.toString()).toContain("exit 4");
      const launcher = projection.units.find((unit) => unit.ownershipId === "project.launcher");
      const text = launcher?.kind === "artifact" && launcher.intent.kind === "file"
        ? Buffer.from(launcher.intent.bytes.copy()).toString("utf8")
        : "";
      expect(launcher).toMatchObject({ intent: { path: ".railguard/bin/railguard", mode: 0o755 } });
      expect(text).toContain("version=1.2.3\nrepository=example/railguard\n");
      expect(launcher?.sources).toEqual(["git-gate:pre-commit-check", "git-gate:pre-push-verify", ...profiles.sort()]);
    } finally {
      await repository.cleanup();
    }
  });

  it("writes the verify script from the selected profiles, units and inputs", async () => {
    const repository = await createTempRepository({});
    try {
      const catalogResult = await new FilesystemCatalog({
        catalogFile: resolve("railguard.yaml"),
        supportedLanguages: registeredLanguages(),
      }).load();
      if (catalogResult.kind !== "ready") throw new Error("Expected ready catalog");
      const profiles = [
        componentRef("verification-profile:go-quality"),
        componentRef("verification-profile:change-guard"),
      ];
      const resolution = new DefaultResolver().resolve({
        catalog: catalogResult.catalog,
        directSelections: profiles,
        projectUnits: [],
        targets: [{ target: harnessTargetId("codex"), capabilities: [capabilityId("project.instructions")] }],
      });
      if (resolution.kind !== "ready") throw new Error("Expected ready resolution");
      const snapshot = await new NodeRepositoryInventory().snapshot(repository.root);

      const projection = await new QualityProjector(available, noHooks, engine, [
        ...registeredCheckProviders(new NodeProcessRunner()),
        {
          kinds: ["change-integrity", "change-size"],
          async run() { throw new Error("not called"); },
          full() { return { kind: "skipped", reason: "Judges a change" }; },
        },
      ]).project(
        resolution,
        catalogResult.catalog,
        snapshot,
        { projectUnits: [{ root: "svc", languages: [languageId("go")] }] } as never,
        [],
        { bytes, state: { selections: [{ ref: profiles[0]!, inputs: { test_packages: ["./internal/..."] } }] } },
      );

      const script = projection.units.find((unit) => unit.ownershipId === "project.verify-script");
      const text = script?.kind === "artifact" && script.intent.kind === "file"
        ? Buffer.from(script.intent.bytes.copy()).toString("utf8")
        : "";
      expect(script).toMatchObject({ sources: [profiles[0]], intent: { path: ".railguard/verify.sh", mode: 0o755 } });
      expect(text).toContain("    go-quality/race@svc) (\n      cd svc || exit 4\n      set +u\n      go test -count=1 -race -shuffle=on ./internal/... || exit 1\n");
      expect(text).toContain("  check)\n    run go-quality/format@svc\n    run go-quality/vet@svc\n    run go-quality/test@svc\n    ;;");
      expect(text).not.toContain("change-guard");
    } finally {
      await repository.cleanup();
    }
  });

  it("writes a managed hook that runs railguard --changed for the gate's operation", async () => {
    const repository = await createTempRepository({});
    try {
      const catalogResult = await new FilesystemCatalog({
        catalogFile: resolve("railguard.yaml"),
        supportedLanguages: registeredLanguages(),
      }).load();
      if (catalogResult.kind !== "ready") throw new Error("Expected ready catalog");
      const selections = [
        componentRef("verification-profile:go-quality"),
        componentRef("git-gate:pre-commit-verify"),
      ];
      const resolution = new DefaultResolver().resolve({
        catalog: catalogResult.catalog,
        directSelections: selections,
        projectUnits: [],
        targets: [{
          target: harnessTargetId("codex"),
          capabilities: [capabilityId("project.instructions")],
        }],
      });
      if (resolution.kind !== "ready") throw new Error("Expected ready resolution");
      const snapshot = await new NodeRepositoryInventory().snapshot(repository.root);

      const projection = await new QualityProjector(available, noHooks, engine, []).project(
        resolution,
        catalogResult.catalog,
        snapshot,
        ...noUnits,
      );

      const hook = projection.units.find(
        (unit) =>
          unit.kind === "artifact" &&
          unit.intent.kind === "file" &&
          unit.intent.path === ".railguard/hooks/pre-commit",
      );
      expect(hook?.kind === "artifact" && hook.intent.kind === "file"
        ? Buffer.from(hook.intent.bytes.copy()).toString("utf8")
        : "").toContain(".railguard/bin/railguard verify --changed --staged --git-hook pre-commit");
      expect(
        projection.units.some((unit) => unit.kind === "artifact" && unit.intent.kind === "managed-section"),
      ).toBe(false);
    } finally {
      await repository.cleanup();
    }
  });
});
