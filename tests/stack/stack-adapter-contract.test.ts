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

  it("leaves out workspace roots that compile nothing of their own", async () => {
    const repository = await createTempRepository({
      "rust/Cargo.toml": "[workspace]\nmembers = [\"crates/*\"]\n",
      "rust/crates/foo/Cargo.toml": "[package]\nname = \"foo\"\nversion = \"0.1.0\"\n",
      "rust-app/Cargo.toml": "[package]\nname = \"app\"\nversion = \"0.1.0\"\n\n[workspace]\n",
      "maven/pom.xml": "<project><packaging>pom</packaging><modules><module>a</module></modules></project>\n",
      "maven/a/pom.xml": "<project><artifactId>a</artifactId></project>\n",
      "gradle/settings.gradle": "include 'lib'\n",
      "gradle/build.gradle": "",
      "gradle/lib/build.gradle": "plugins { id 'java' }\n",
      "gradle-app/build.gradle": "plugins { id 'java' }\n",
      "gradle-app/src/main/java/App.java": "class App {}\n",
      "gradle-app/plugin/build.gradle": "plugins { id 'java' }\n",
      "gradle-shared/settings.gradle": "include 'app', 'core'\n",
      "gradle-shared/build.gradle": "subprojects { apply plugin: 'java' }\n",
      "gradle-shared/app/build.gradle": "",
      "gradle-shared/core/src/main/java/Core.java": "class Core {}\n",
      "python-tests/pyproject.toml": "[tool.uv.workspace]\nmembers = [\"packages/*\"]\n",
      "python-tests/tests/test_flow.py": "def test_flow():\n    pass\n",
      "python/noxfile.py": "import nox\n",
      "gradle/web/src/index.js": "",
      "python-tests/packages/a/pyproject.toml": "[project]\nname = \"a\"\n",
      "python/pyproject.toml": "[tool.uv.workspace]\nmembers = [\"packages/*\"]\n",
      "python/packages/core/pyproject.toml": "[project]\nname = \"core\"\n",
    });
    try {
      const assessment = await new DefaultRepositoryAssessment(registeredStackAdapters()).assess(await new NodeRepositoryInventory().snapshot(repository.root));

      // A root keeps its unit while it holds code no unit below claims: a Gradle project that
      // settings.gradle configures without a build file of its own, or tests at a uv root.
      expect(assessment.projectUnits.map((unit) => unit.root)).toEqual([
        "gradle-app", "gradle-app/plugin", "gradle-shared", "gradle-shared/app", "gradle/lib", "maven/a",
        "python-tests", "python-tests/packages/a", "python/packages/core", "rust-app", "rust/crates/foo",
      ]);
      // A build with modules below it shares its build directories with them.
      expect(assessment.sharedDirectories?.map(({ path, language }) => `${language}:${path}`)).toEqual([
        "java:gradle-app/build-logic", "java:gradle-app/buildSrc", "java:gradle-app/gradle",
        "java:gradle-shared/build-logic", "java:gradle-shared/buildSrc", "java:gradle-shared/gradle",
        "java:gradle/build-logic", "java:gradle/buildSrc", "java:gradle/gradle",
        "java:maven/.mvn", "rust:rust/.cargo",
      ]);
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
