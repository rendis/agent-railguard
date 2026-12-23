import { chmod, symlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { FilesystemCatalog } from "../../src/catalog/filesystem-catalog.js";
import { componentRef } from "../../src/domain/shared/types.js";
import { createTempRepository } from "../helpers/temp-repository.js";
import { registeredLanguages } from "../helpers/languages.js";

const supportedLanguages = registeredLanguages();

describe("FilesystemCatalog", () => {
  it("loads the nine real skills as one immutable canonical snapshot", async () => {
    const catalog = new FilesystemCatalog({
      catalogFile: resolve("railguard.yaml"),
      supportedLanguages,
    });

    const first = await catalog.load();
    const second = await catalog.load();

    expect(first.kind).toBe("ready");
    expect(second.kind).toBe("ready");
    if (first.kind !== "ready" || second.kind !== "ready") {
      throw new Error("Expected the authoring catalog to be valid");
    }

    expect(first.catalog.digest).toBe(second.catalog.digest);
    expect(
      first.catalog.components
        .filter((component) => component.kind === "skill")
        .map((component) => component.ref),
    ).toEqual([
      "skill:build-e2e-test-suite",
      "skill:configure-go-quality",
      "skill:define-acceptance-criteria",
      "skill:develop-go-hexagonal-service",
      "skill:develop-hexagonal-service",
      "skill:review-go-quality",
      "skill:test-go-service",
      "skill:testing",
    ]);
    expect(
      first.catalog.components.filter((component) => component.kind === "skill").flatMap((component) =>
        component.payload.files.filter((file) => file.path.endsWith("railguard.yaml")),
      ),
    ).toEqual([]);
    expect(
      first.catalog.components.filter((component) => component.kind === "skill").every((component) =>
        component.payload.files.some((file) => file.path === "SKILL.md"),
      ),
    ).toBe(true);

    const firstFile = first.catalog.components.find((component) => component.kind === "skill")?.payload.files[0];
    expect(firstFile).toBeDefined();
    if (firstFile !== undefined) {
      const copy = firstFile.bytes.copy();
      copy[0] = copy[0] === 0 ? 1 : 0;
      expect(firstFile.bytes.digest()).toBe(firstFile.digest);
    }
  });

  it("loads the Go verification profile and optional Git gates as typed components", async () => {
    const result = await new FilesystemCatalog({
      catalogFile: resolve("railguard.yaml"),
      supportedLanguages,
    }).load();

    expect(result.kind).toBe("ready");
    if (result.kind !== "ready") {
      throw new Error("Expected centralized quality authoring to be valid");
    }
    expect(
      result.catalog.components
        .filter((component) => component.ref.startsWith("verification-profile:"))
        .map((component) => component.ref),
    ).toEqual([
      "verification-profile:architecture",
      "verification-profile:change-guard",
      "verification-profile:go-architecture",
      "verification-profile:go-assurance",
      "verification-profile:go-e2e",
      "verification-profile:go-fuzz",
      "verification-profile:go-mutation",
      "verification-profile:go-quality",
      "verification-profile:java-assurance",
      "verification-profile:java-e2e",
      "verification-profile:java-mutation",
      "verification-profile:java-quality",
      "verification-profile:python-assurance",
      "verification-profile:python-e2e",
      "verification-profile:python-quality",
      "verification-profile:rust-assurance",
      "verification-profile:rust-e2e",
      "verification-profile:rust-mutation",
      "verification-profile:rust-quality",
      "verification-profile:secret-guard",
      "verification-profile:typescript-assurance",
      "verification-profile:typescript-css",
      "verification-profile:typescript-dead-code",
      "verification-profile:typescript-e2e",
      "verification-profile:typescript-mutation",
      "verification-profile:typescript-quality",
    ]);
    expect(
      result.catalog.components
        .filter((component) => component.ref.startsWith("git-gate:"))
        .map((component) => component.ref),
    ).toEqual([
      "git-gate:pre-commit-check",
      "git-gate:pre-commit-verify",
      "git-gate:pre-push-check",
      "git-gate:pre-push-verify",
      "git-gate:pre-push-verify-changed",
    ]);
    expect(
      result.catalog.components
        .find((component) => component.ref === "skill:configure-go-quality")
        ?.relations.map((relation) => [relation.kind, relation.target]),
    ).toContainEqual(["recommends", "verification-profile:go-quality"]);
    const profile = result.catalog.components.find(
      (component) => component.ref === "verification-profile:go-quality",
    );
    expect(profile?.kind === "verification-profile" ? profile.inputs : []).toEqual([
      {
        id: "build_tags",
        type: "string-list",
        default: ["e2e"],
        itemPattern: "^(?:none|[A-Za-z0-9_.]+(?:,[A-Za-z0-9_.]+)*)$",
      },
      {
        id: "dead_code_roots",
        type: "string-list",
        default: ["./..."],
        itemPattern: "^(?:disabled|(?:\\./|[A-Za-z0-9_])[A-Za-z0-9_./-]*(?:\\.\\.\\.)?)$",
      },
      {
        id: "test_packages",
        type: "string-list",
        default: ["./..."],
        itemPattern: "^(?:\\./|[A-Za-z0-9_])[A-Za-z0-9_./-]*(?:\\.\\.\\.)?$",
      },
    ]);
    expect(profile?.kind === "verification-profile" ? profile.checks : []).toEqual([
      { id: "format", kind: "go-format", stage: "check", params: {} },
      { id: "vet", kind: "go-vet", stage: "check", params: {} },
      { id: "test", kind: "go-test", stage: "check", params: {} },
      { id: "race", kind: "go-test", stage: "verify", params: { race: true } },
      { id: "dead-code", kind: "go-deadcode", stage: "verify", params: {} },
    ]);
  });

  it("loads every v0.1 component family from the single central catalog", async () => {
    const result = await new FilesystemCatalog({
      catalogFile: resolve("railguard.yaml"),
      supportedLanguages,
    }).load();

    expect(result.kind).toBe("ready");
    if (result.kind !== "ready") {
      throw new Error("Expected the complete centralized catalog to be valid");
    }

    const byRef = new Map(result.catalog.components.map((component) => [component.ref, component]));
    expect(new Set(result.catalog.components.map((component) => component.kind))).toEqual(
      new Set([
        "skill",
        "verification-profile",
        "git-gate",
        "pack",
      ]),
    );
    expect(
      result.catalog.components.every(
        (component) => component.description.length > 0 && component.details.length >= 40,
      ),
    ).toBe(true);

    expect(byRef.get(componentRef("pack:testing-foundation"))?.relations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "includes", target: "skill:testing" }),
      ]),
    );
    expect(byRef.get(componentRef("pack:go-service-foundation"))?.relations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "includes",
          target: "skill:develop-go-hexagonal-service",
        }),
        expect.objectContaining({ kind: "includes", target: "verification-profile:go-quality" }),
        expect.objectContaining({ kind: "includes", target: "verification-profile:go-architecture" }),
        expect.objectContaining({ kind: "includes", target: "verification-profile:change-guard" }),
        expect.objectContaining({ kind: "includes", target: "verification-profile:secret-guard" }),
      ]),
    );
    expect(byRef.get(componentRef("pack:go-service-foundation"))?.relations.some(
      ({ target }) => target.startsWith("git-gate:"),
    )).toBe(false);
  });

  it.each(["mcps", "agents", "agent-hooks", "instruction-fragments"])("rejects the retired %s family", async (family) => {
    const source = authoring([], [`  ${family}: {}`]);
    const root = await createTempRepository({ "railguard.yaml": source });
    try {
      const result = await new FilesystemCatalog({
        catalogFile: join(root.root, "railguard.yaml"),
        supportedLanguages,
      }).load();
      expect(result.kind).toBe("invalid");
    } finally {
      await root.cleanup();
    }
  });

  it("requires detailed guidance for every catalog component", async () => {
    const definition = skillDefinition("undocumented").filter(
      (line) => !line.trimStart().startsWith("details:"),
    );
    const root = await createTempRepository({
      "railguard.yaml": authoring(definition),
      "skills/undocumented/SKILL.md": skill("undocumented"),
    });
    try {
      const result = await new FilesystemCatalog({
        catalogFile: join(root.root, "railguard.yaml"),
        supportedLanguages,
      }).load();

      expect(result.kind).toBe("invalid");
      if (result.kind === "invalid") {
        expect(result.diagnostics.map((diagnostic) => diagnostic.code)).toContain(
          "catalog.authoring.schema-invalid",
        );
      }
    } finally {
      await root.cleanup();
    }
  });

  it("rejects default values exceeding a profile input's max_items", async () => {
    const source = qualityAuthoring("check").replace(
      '          default: ["./..."]',
      '          max_items: 1\n          default: ["./...", "./other"]',
    );
    const root = await createTempRepository({ "railguard.yaml": source });
    try {
      const result = await new FilesystemCatalog({
        catalogFile: join(root.root, "railguard.yaml"),
        supportedLanguages,
      }).load();
      expect(result).toMatchObject({ kind: "invalid", diagnostics: [{ code: "catalog.input.default-invalid" }] });
    } finally {
      await root.cleanup();
    }
  });

  it("rejects a verification input pattern that cannot be compiled", async () => {
    const source = qualityAuthoring("check").replace(
      '          item_pattern: "^\\\\./.*$"',
      '          item_pattern: "["',
    );
    const root = await createTempRepository({ "railguard.yaml": source });
    try {
      const result = await new FilesystemCatalog({
        catalogFile: join(root.root, "railguard.yaml"),
        supportedLanguages,
      }).load();

      expect(result.kind).toBe("invalid");
      if (result.kind === "invalid") {
        expect(result.diagnostics.map((diagnostic) => diagnostic.code)).toContain(
          "catalog.input.pattern-invalid",
        );
      }
    } finally {
      await root.cleanup();
    }
  });

  it("includes the centralized catalog version in the snapshot identity", async () => {
    const firstRoot = await createTempRepository({
      "railguard.yaml": authoring(skillDefinition("stable"), [], "0.1.0"),
      "skills/stable/SKILL.md": skill("stable"),
    });
    const secondRoot = await createTempRepository({
      "railguard.yaml": authoring(skillDefinition("stable"), [], "0.2.0"),
      "skills/stable/SKILL.md": skill("stable"),
    });
    try {
      const first = await new FilesystemCatalog({
        catalogFile: join(firstRoot.root, "railguard.yaml"),
        supportedLanguages,
      }).load();
      const second = await new FilesystemCatalog({
        catalogFile: join(secondRoot.root, "railguard.yaml"),
        supportedLanguages,
      }).load();

      expect(first.kind).toBe("ready");
      expect(second.kind).toBe("ready");
      if (first.kind === "ready" && second.kind === "ready") {
        expect(first.catalog.digest).not.toBe(second.catalog.digest);
      }
    } finally {
      await Promise.all([firstRoot.cleanup(), secondRoot.cleanup()]);
    }
  });

  it("rejects invalid centralized authoring through Catalog.load", async () => {
    const invalidAuthoring = [
      authoring(["    bad:", "      version: 0.1.0"]),
      authoring([
        "    bad:",
        "      version: 0.1.0",
        "      source: skills/bad",
        "      unknown: true",
      ]),
      authoring([
        "    bad:",
        "      version: ^1.0.0",
        "      source: skills/bad",
      ]),
      authoring([
        "    bad:",
        "      version: 0.1.0",
        "      source: skills/bad",
        "      relations:",
        "        - kind: includes",
        "          target: skill:other",
        "          reason: Packs own includes.",
      ]),
    ];

    for (const [index, source] of invalidAuthoring.entries()) {
      const root = await createTempRepository({
        "railguard.yaml": source,
        "skills/bad/SKILL.md": skill("bad"),
      });
      try {
        const result = await new FilesystemCatalog({
          catalogFile: join(root.root, "railguard.yaml"),
          supportedLanguages,
        }).load();
        expect(result.kind, `case:${index}`).toBe("invalid");
        if (result.kind === "invalid") {
          expect(result.diagnostics.map((diagnostic) => diagnostic.code)).toContain(
            "catalog.authoring.schema-invalid",
          );
        }
      } finally {
        await root.cleanup();
      }
    }
  });

  it.each([
    {
      name: "missing relation target",
      files: {
        "railguard.yaml": authoring([
          ...skillDefinition("source", [
            "      relations:",
            "        - kind: requires",
            "          target: skill:missing",
            "          reason: Missing target must fail closed.",
          ]),
        ]),
        "skills/source/SKILL.md": skill("source"),
      },
      code: "catalog.relation.target-missing",
    },
    {
      name: "hard dependency cycle",
      files: {
        "railguard.yaml": authoring([
          ...skillDefinition("a", [
            "      relations:",
            "        - kind: requires",
            "          target: skill:b",
            "          reason: A requires B.",
          ]),
          ...skillDefinition("b", [
            "      relations:",
            "        - kind: requires",
            "          target: skill:a",
            "          reason: B requires A.",
          ]),
        ]),
        "skills/a/SKILL.md": skill("a"),
        "skills/b/SKILL.md": skill("b"),
      },
      code: "catalog.graph.cycle",
    },
    {
      name: "unknown language",
      files: {
        "railguard.yaml": authoring([
          ...skillDefinition("unknown", [
            "      applies:",
            "        languages: [cobol]",
          ]),
        ]),
        "skills/unknown/SKILL.md": skill("unknown"),
      },
      code: "catalog.language.unknown",
    },
    {
      name: "identity mismatch",
      files: {
        "railguard.yaml": authoring(skillDefinition("directory")),
        "skills/directory/SKILL.md": skill("different"),
      },
      code: "catalog.skill.standard-invalid",
    },
    {
      name: "broken local markdown link",
      files: {
        "railguard.yaml": authoring(skillDefinition("linked")),
        "skills/linked/SKILL.md": `${skill("linked")}\n[missing](references/missing.md)\n`,
      },
      code: "catalog.payload.invalid",
    },
    {
      name: "oversized skill description",
      files: {
        "railguard.yaml": authoring(skillDefinition("verbose")),
        "skills/verbose/SKILL.md": skill("verbose", "x".repeat(321)),
      },
      code: "catalog.skill.standard-invalid",
    },
    {
      name: "unreferenced skill reference",
      files: {
        "railguard.yaml": authoring(skillDefinition("orphaned")),
        "skills/orphaned/SKILL.md": skill("orphaned"),
        "skills/orphaned/references/orphan.md": "# Orphan\n",
      },
      code: "catalog.skill.reference-unreachable",
    },
  ])("fails closed for $name", async ({ files, code }) => {
    const root = await createTempRepository(files);
    try {
      const result = await new FilesystemCatalog({
        catalogFile: join(root.root, "railguard.yaml"),
        supportedLanguages,
      }).load();
      expect(result.kind).toBe("invalid");
      if (result.kind === "invalid") {
        expect(result.diagnostics.map((diagnostic) => diagnostic.code)).toContain(code);
      }
    } finally {
      await root.cleanup();
    }
  });

  it("rejects a payload symlink without reading its target", async () => {
    const root = await createTempRepository({
      "railguard.yaml": authoring(skillDefinition("linked")),
      "skills/linked/SKILL.md": skill("linked"),
    });
    const outside = await createTempRepository({ "outside.md": "secret\n" });
    try {
      await symlink(
        join(outside.root, "outside.md"),
        join(root.root, "skills", "linked", "outside.md"),
      );
      const result = await new FilesystemCatalog({
        catalogFile: join(root.root, "railguard.yaml"),
        supportedLanguages,
      }).load();
      expect(result.kind).toBe("invalid");
      if (result.kind === "invalid") {
        expect(result.diagnostics.map((diagnostic) => diagnostic.code)).toContain(
          "catalog.payload.invalid",
        );
      }
    } finally {
      await Promise.all([root.cleanup(), outside.cleanup()]);
    }
  });

  it("preserves executable payload mode in its digest and projection bytes", async () => {
    const root = await createTempRepository({
      "railguard.yaml": authoring(skillDefinition("executable")),
      "skills/executable/SKILL.md": skill("executable"),
      "skills/executable/scripts/run.sh": "#!/bin/sh\nexit 0\n",
    });
    try {
      await chmod(join(root.root, "skills", "executable", "scripts", "run.sh"), 0o755);
      const result = await new FilesystemCatalog({
        catalogFile: join(root.root, "railguard.yaml"),
        supportedLanguages,
      }).load();
      expect(result.kind).toBe("ready");
      if (result.kind === "ready") {
        const executable = result.catalog.components.find(
          (component) => component.kind === "skill",
        )?.payload.files.find(
          (file) => file.path === "scripts/run.sh",
        );
        expect(executable?.mode).toBe("100755");
      }
    } finally {
      await root.cleanup();
    }
  });
});

function authoring(
  skillLines: readonly string[],
  familyOverride: readonly string[] = [],
  version = "0.1.0",
): string {
  const overriddenFamily = familyOverride[0]?.trim().replace(/:$/, "");
  return [
    "schema: railguard/v1",
    `version: ${version}`,
    "catalog:",
    ...(skillLines.length === 0 ? ["  skills: {}"] : ["  skills:", ...skillLines]),
    ...familyOverride,
    ...(overriddenFamily === "verification-profiles" ? [] : ["  verification-profiles: {}"]),
    ...(overriddenFamily === "git-gates" ? [] : ["  git-gates: {}"]),
    ...(overriddenFamily === "packs" ? [] : ["  packs: {}"]),
    "",
  ].join("\n");
}

function skillDefinition(id: string, extra: readonly string[] = []): readonly string[] {
  return [
    `    ${id}:`,
    "      version: 0.1.0",
    `      details: Detailed guidance for ${id}, including when to use it and the outcome it provides.`,
    `      source: skills/${id}`,
    ...extra,
  ];
}

function skill(name: string, description = `Use ${name} when its workflow is required.`): string {
  return [
    "---",
    `name: ${name}`,
    `description: ${description}`,
    "---",
    "",
    `# ${name}`,
    "",
  ].join("\n");
}

function qualityAuthoring(gateOperation: string): string {
  return [
    "schema: railguard/v1",
    "version: 0.1.0",
    "catalog:",
    "  skills: {}",
    "  verification-profiles:",
    "    go-quality:",
    "      version: 0.2.0",
    "      description: Test profile.",
    "      details: Detailed test profile guidance and its complete project verification purpose.",
    "      applies:",
    "        languages: [go]",
    "      executables: [go, gofmt]",
    "      inputs:",
    "        test_packages:",
    "          type: string-list",
    "          default: [\"./...\"]",
    "          item_pattern: \"^\\\\./.*$\"",
    "      checks:",
    "        - id: format",
    "          kind: go-format",
    "          stage: check",
    "        - id: test",
    "          kind: go-test",
    "          stage: verify",
    "  git-gates:",
    "    pre-commit:",
    "      version: 0.2.0",
    "      description: Test gate.",
    "      details: Detailed test gate guidance and the exact lifecycle point it protects.",
    "      event: pre-commit",
    `      operation: ${gateOperation}`,
    "      relations:",
    "        - kind: requires",
    "          target: verification-profile:go-quality",
    "          reason: Test gate requires its profile.",
    "  packs: {}",
    "",
  ].join("\n");
}
