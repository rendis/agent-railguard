import { describe, expect, it } from "vitest";
import { NodeRepositoryInventory } from "../../src/adapters/platform/repository-inventory/node-repository-inventory.js";
import { registeredStackAdapters } from "../../src/adapters/stack/registry.js";
import { DefaultRepositoryAssessment } from "../../src/domain/repository/assessment.js";
import { languageId, relativePosixPath } from "../../src/domain/shared/types.js";
import { createTempRepository } from "../helpers/temp-repository.js";

const cases = [
  {
    language: "go",
    files: { "service/go.mod": "module example.com/service\n" },
    manifest: "service/go.mod",
  },
  {
    language: "python",
    files: { "service/pyproject.toml": "[project]\nname = \"service\"\n" },
    manifest: "service/pyproject.toml",
  },
  {
    language: "typescript",
    files: {
      "service/package.json": '{"name":"service","private":true}\n',
      "service/tsconfig.json": "{}\n",
    },
    manifest: "service/package.json",
  },
  {
    language: "java",
    files: { "service/build.gradle": "plugins { id 'java' }\n" },
    manifest: "service/build.gradle",
  },
  {
    language: "rust",
    files: { "service/Cargo.toml": "[package]\nname = \"service\"\nversion = \"0.1.0\"\n", "service/Cargo.lock": "version = 4\n" },
    manifest: "service/Cargo.lock",
  },
] as const;

describe("Stack adapter contract", () => {
  it.each(cases)("detects one $language root without executing the project", async (fixture) => {
    const repository = await createTempRepository(fixture.files);
    try {
      const snapshot = await new NodeRepositoryInventory().snapshot(repository.root);
      const adapter = registeredStackAdapters().find(
        (candidate) => candidate.id === fixture.language,
      );
      if (adapter === undefined) throw new Error(`Missing ${fixture.language} adapter`);

      const result = await adapter.assess(snapshot);

      expect(result.diagnostics.filter((diagnostic) => diagnostic.severity === "blocked")).toEqual([]);
      expect(result.contributions).toHaveLength(1);
      expect(result.contributions[0]).toMatchObject({
        root: relativePosixPath("service"),
        language: languageId(fixture.language),
      });
      expect(result.contributions[0]?.manifests).toContain(
        relativePosixPath(fixture.manifest),
      );
    } finally {
      await repository.cleanup();
    }
  });

  it("leaves out a Go module that only pins tools, but keeps a new module without code", async () => {
    const repository = await createTempRepository({
      "go.mod": "module example.com/service\n\ngo 1.26\n",
      "tools/go.mod": "module example.com/service/tools\n\ngo 1.26\n\ntool github.com/golangci/golangci-lint/v2/cmd/golangci-lint\n",
      "tools/.cache/ignored.go": "package ignored\n",
      "fresh/go.mod": "module example.com/fresh\n",
      "pinned/go.mod": "module example.com/pinned\n\ntool (\n\texample.com/tool\n)\n",
      "pinned/cmd/main.go": "package main\n\nfunc main() {}\n",
    });
    try {
      const snapshot = await new NodeRepositoryInventory().snapshot(repository.root);
      const go = registeredStackAdapters().find((candidate) => candidate.id === languageId("go"));

      const result = await go!.assess(snapshot);

      expect(result.contributions.map((contribution) => contribution.root)).toEqual(["fresh", ".", "pinned"]);
    } finally {
      await repository.cleanup();
    }
  });

  it("keeps an empty repository valid for every registered adapter", async () => {
    const repository = await createTempRepository({});
    try {
      const snapshot = await new NodeRepositoryInventory().snapshot(repository.root);
      for (const adapter of registeredStackAdapters()) {
        expect(await adapter.assess(snapshot)).toEqual({ contributions: [], diagnostics: [] });
      }
    } finally {
      await repository.cleanup();
    }
  });

  it("leaves out a workspace root that only shares configuration with its TypeScript members", async () => {
    const repository = await createTempRepository({
      "package.json": '{"private":true,"workspaces":["packages/*"],"devDependencies":{"typescript":"6.0.3"}}\n',
      "tsconfig.base.json": "{}\n",
      "packages/a/package.json": '{"name":"a"}\n',
      "packages/a/tsconfig.json": "{}\n",
      "tools/package.json": '{"name":"tools","devDependencies":{"typescript":"6.0.3"}}\n',
      "tools/pnpm-workspace.yaml": "packages: []\n",
      "tools/tsconfig.json": "{}\n",
    });
    try {
      const snapshot = await new NodeRepositoryInventory().snapshot(repository.root);
      const adapter = registeredStackAdapters().find((candidate) => candidate.id === "typescript")!;

      const result = await adapter.assess(snapshot);

      expect(result.contributions.map((contribution) => contribution.root)).toEqual(["packages/a", "tools"]);
    } finally {
      await repository.cleanup();
    }
  });

  it("records which TypeScript and Python units depend on others", async () => {
    const repository = await createTempRepository({
      "package.json": '{"private":true,"workspaces":["packages/*"]}\n',
      "packages/core/package.json": '{"name":"@acme/core","devDependencies":{"typescript":"6.0.3"}}\n',
      "packages/core/tsconfig.json": "{}\n",
      "packages/api/package.json": '{"name":"@acme/api","dependencies":{"@acme/core":"workspace:*","zod":"4.0.0"}}\n',
      "packages/api/tsconfig.json": "{}\n",
      "packages/web/package.json": '{"name":"web","devDependencies":{"@acme/api":"^1.0.0"}}\n',
      "packages/web/tsconfig.json": "{}\n",
      "py/shared/pyproject.toml": "[project]\nname = \"Shared_Lib\"\n",
      "py/service/pyproject.toml": "[project]\nname = \"service\"\ndependencies = [\n  # the shared code\n  \"shared-lib>=1.0; python_version >= '3.12'\",\n  \"httpx\",\n]\n\n[dependency-groups]\ntest = [\"pytest\"]\n",
      "py/poetry-app/pyproject.toml": "[tool.poetry]\nname = \"poetry-app\"\n\n[tool.poetry.group.dev.dependencies]\nshared_lib = { path = \"../shared\", develop = true }\n",
      "py/legacy/requirements.txt": "-e ../poetry-app\nrequests==2.32.0\n",
      "py/tools/pyproject.toml": "[project]\nname = \"tools\"\n",
      "py/tools/requirements-dev.txt": "--editable legacy-copy\n-e ../legacy\n-e git+https://example.com/x.git#egg=x\n",
    });
    try {
      const assessment = await new DefaultRepositoryAssessment(registeredStackAdapters()).assess(await new NodeRepositoryInventory().snapshot(repository.root));
      const dependsOn = Object.fromEntries(assessment.projectUnits.map((unit) => [unit.root, unit.dependsOn ?? []]));

      expect(dependsOn).toEqual({
        "packages/api": ["packages/core"],
        "packages/core": [],
        "packages/web": ["packages/api"],
        "py/legacy": ["py/poetry-app"],
        "py/poetry-app": ["py/shared"],
        "py/service": ["py/shared"],
        "py/shared": [],
        "py/tools": ["py/legacy"],
      });
    } finally {
      await repository.cleanup();
    }
  });

  it("does not let a generated copy stand in for the package it was built from", async () => {
    const lib = '{"name":"lib","devDependencies":{"typescript":"6.0.3"}}\n';
    const repository = await createTempRepository({
      "apps/consumer/package.json": '{"name":"consumer","dependencies":{"lib":"*"},"devDependencies":{"typescript":"6.0.3"}}\n',
      "apps/lib/package.json": lib,
      "apps/lib/index.ts": "export const a = 1;\n",
      "dist/lib/package.json": lib,
      "dist/lib/index.js": "export const a = 1;\n",
      "dist/lib/index.d.ts": "export declare const a = 1;\n",
      // One with sources of its own is a project, so what depends on the name depends on both.
      "old/lib/package.json": lib,
      "old/lib/index.ts": "export const a = 0;\n",
      // Without another package of its name, a package needs no TypeScript file to be one.
      "scripts/package.json": '{"name":"scripts","devDependencies":{"typescript":"6.0.3"}}\n',
      "py/a/pyproject.toml": "[project]\nname = \"shared\"\n",
      "py/b/pyproject.toml": "[project]\nname = \"shared\"\n",
      "py/c/pyproject.toml": "[project]\nname = \"user\"\ndependencies = [\"shared\"]\n",
    });
    try {
      const assessment = await new DefaultRepositoryAssessment(registeredStackAdapters()).assess(await new NodeRepositoryInventory().snapshot(repository.root));
      expect(Object.fromEntries(assessment.projectUnits.map((unit) => [unit.root, unit.dependsOn ?? []]))).toEqual({
        "apps/consumer": ["apps/lib", "old/lib"],
        "apps/lib": [],
        "old/lib": [],
        "py/a": [],
        "py/b": [],
        "py/c": ["py/a", "py/b"],
        "scripts": [],
      });
    } finally {
      await repository.cleanup();
    }
  });

  it("tells a project it could not read from a broken file that is no project", async () => {
    const repository = await createTempRepository({
      "go/go.mod": "go 1.24\n",
      "go/main.go": "package main\n",
      "go/testdata/bad/go.mod": "nothing\n",
      "go/testdata/bad/a.go": "package a\n",
      "ts/package.json": "{\n",
      "ts/src/index.ts": "export {};\n",
      "ts/fixtures/broken/package.json": "{\n",
      "py/pyproject.toml": "[project\n",
      "py/app/main.py": "print()\n",
      // Its own code and tests count, also in a folder that the Go tool skips when it walks a parent.
      ".tools/go.mod": "module example.com/tools\n\ntool example.com/x\n",
      ".tools/main.go": "package main\n",
      "pinned/go.mod": "module example.com/pinned\n\ntool example.com/x\n",
    });
    try {
      const assessment = await new DefaultRepositoryAssessment(registeredStackAdapters()).assess(await new NodeRepositoryInventory().snapshot(repository.root));
      expect(assessment.unreadable.map(({ language, path }) => [language, path])).toEqual([
        ["go", "go/go.mod"], ["python", "py/pyproject.toml"], ["typescript", "ts/package.json"],
      ]);
      expect(assessment.projectUnits.map(({ root }) => root)).toContain(".tools");
      expect(assessment.projectUnits.map(({ root }) => root)).not.toContain("pinned");
    } finally {
      await repository.cleanup();
    }
  });

  it("takes a Gradle settings file as a build root, and records the parent POM beside a unit and the builds it includes", async () => {
    const parent = (path?: string) => `<project><parent><artifactId>p</artifactId>${path === undefined ? "" : `<relativePath>${path}</relativePath>`}</parent></project>\n`;
    const repository = await createTempRepository({
      "g/settings.gradle.kts": 'include("app")\nincludeBuild("../shared")\nincludeBuild(file("build-logic"))\n',
      "g/app/build.gradle.kts": "plugins { java }\n",
      "g/build-logic/settings.gradle.kts": "",
      "shared/settings.gradle": 'include("api")\n',
      "shared/build.gradle": "plugins { id 'java' }\n",
      "shared/api/build.gradle": "plugins { id 'java' }\n",
      "shared/tools/pom.xml": "<project/>\n",
      "m/parent/pom.xml": "<project><modules><module>../a</module></modules></project>\n",
      "m/a/pom.xml": parent("../parent"),
      "m/b/pom.xml": parent("../parent/pom.xml"),
      "m/b/c/pom.xml": parent(),
      "m/alone/pom.xml": parent(""),
    });
    try {
      const assessment = await new DefaultRepositoryAssessment(registeredStackAdapters()).assess(await new NodeRepositoryInventory().snapshot(repository.root));
      const dependsOn = Object.fromEntries(assessment.projectUnits.map((unit) => [unit.root, unit.dependsOn ?? []]));

      expect(dependsOn).toEqual({
        "g": ["g/build-logic", "shared", "shared/api"],
        "g/app": [],
        "g/build-logic": [],
        "m/a": ["m/parent"],
        "m/alone": [],
        "m/b": ["m/parent"],
        "m/b/c": [],
        "m/parent": [],
        "shared": [],
        "shared/api": [],
        "shared/tools": [],
      });
    } finally {
      await repository.cleanup();
    }
  });

  it("keeps independent Gradle consumers out of each other's dependency graphs", async () => {
    const repository = await createTempRepository({
      "settings.gradle": "include 'libs:api'\n",
      "libs/api/build.gradle": "",
      "one/settings.gradle": "includeBuild('..')\nincludeBuild('../standalone')\n",
      "two/settings.gradle.kts": 'includeBuild("..")\ninclude("ui")\n',
      "two/ui/build.gradle.kts": "",
      "standalone/build.gradle": "",
    });
    try {
      const snapshot = await new NodeRepositoryInventory().snapshot(repository.root);
      const assessment = await new DefaultRepositoryAssessment(registeredStackAdapters()).assess(snapshot);
      const dependencies = Object.fromEntries(assessment.projectUnits.map((unit) => [unit.root, unit.dependsOn ?? []]));
      expect(dependencies.one).toEqual([".", "libs/api", "standalone"]);
      expect(dependencies.two).toEqual([".", "libs/api"]);
    } finally {
      await repository.cleanup();
    }
  });

  it.each(["", "workspace/"])("follows subprojects of a Gradle build included from above at '%s'", async (prefix) => {
    const repository = await createTempRepository({
      [`${prefix}settings.gradle`]: "include 'api'\n",
      [`${prefix}api/build.gradle`]: "plugins { id 'java' }\n",
      [`${prefix}app/settings.gradle`]: "includeBuild('..')\ninclude 'ui'\n",
      [`${prefix}app/ui/build.gradle`]: "plugins { id 'java' }\n",
      [`${prefix}tools/pom.xml`]: "<project/>\n",
    });
    try {
      const snapshot = await new NodeRepositoryInventory().snapshot(repository.root);
      const assessment = await new DefaultRepositoryAssessment(registeredStackAdapters()).assess(snapshot);
      const app = assessment.projectUnits.find((unit) => unit.root === `${prefix}app`);
      expect(app?.dependsOn).toEqual([prefix ? "workspace" : ".", `${prefix}api`]);
    } finally {
      await repository.cleanup();
    }
  });

  it("combines a mixed monorepo and reports lockfile ambiguity as non-blocking evidence", async () => {
    const repository = await createTempRepository({
      "services/api/go.mod": "module example.com/api\n",
      "services/api/pyproject.toml": "[project]\nname = \"api-tools\"\n",
      "web/package.json": '{"name":"web","devDependencies":{"typescript":"5.9.0"}}\n',
      "web/tsconfig.json": "{}\n",
      "web/bun.lockb": "lock\n",
      "web/package-lock.json": "{}\n",
      "web/pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
      "backend/build.gradle.kts": "plugins { java }\n",
      "backend/gradlew": "#!/bin/sh\n",
    });
    try {
      const snapshot = await new NodeRepositoryInventory().snapshot(repository.root);
      const result = await new DefaultRepositoryAssessment(registeredStackAdapters()).assess(
        snapshot,
      );

      expect(result.projectUnits.map((unit) => ({ root: unit.root, languages: unit.languages }))).toEqual([
        { root: "backend", languages: ["java"] },
        { root: "services/api", languages: ["go", "python"] },
        { root: "web", languages: ["typescript"] },
      ]);
      expect(result.diagnostics).toContainEqual(
        expect.objectContaining({
          code: "stack.typescript.lockfiles-ambiguous",
          severity: "info",
        }),
      );
    } finally {
      await repository.cleanup();
    }
  });
});
