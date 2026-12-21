import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { cli, goRepository } from "../helpers/cli.js";

const skillRoot = "skills/configure-go-quality";
const selection = "schema: railguard/project/v1\ntargets: []\nselections:\n  - ref: verification-profile:go-quality\n";

describe("configure-go-quality contract", () => {
  // A setup check cannot infer a product result. Exercise the same CLI the skill asks the agent to use.
  it.each([
    ["missing inputs", "  - ref: verification-profile:go-e2e\n    inputs:\n      packages: [disabled]", false, 4, "blocked", []],
    ["broken inputs", "    inputs:\n      build_tags: [bad!]", false, 5, "blocked", []],
    ["unavailable tool", "  - ref: verification-profile:go-assurance", false, 4, "blocked", ["lint:unavailable"]],
    ["unavailable tool and a finding", "  - ref: verification-profile:go-assurance", true, 8, "failed", ["lint:unavailable", "format:failed"]],
    ["product finding", "", true, 8, "failed", ["format:failed"]],
    ["verified setup", "", false, 0, "passed", ["format:passed", "vet:passed", "test:passed"]],
  ] as const)("reports %s from actual checks", { timeout: 60_000 }, async (_, extra, issue, code, verdict, evidence) => {
    const repo = await goRepository("readiness");
    try {
      const run = (command: string, ...args: string[]) => cli([command, ...args, "--format", "json", "--cwd", repo.root]);
      await mkdir(join(repo.root, ".railguard"));
      await writeFile(join(repo.root, ".railguard/project.yaml"), selection + extra + "\n");
      await writeFile(join(repo.root, "price.go"), issue ? "package price\nconst Price=10\n" : "package price\n\nconst Price = 10\n");
      const sync = await run("sync", "--yes");
      const doctor = await run("doctor");
      expect(sync.code).toBe(evidence.length ? 0 : code);
      expect(doctor.code).toBe(sync.code);
      const result = await run("check");
      expect(result.code, result.stdout).toBe(code);
      const report = JSON.parse(result.stdout);
      expect(report.verdict).toBe(verdict);
      const checks = report.results.map(({ check, status }: { check: string; status: string }) => `${check}:${status}`);
      if (evidence.length) expect(checks).toEqual(expect.arrayContaining([...evidence]));
      else expect(report.diagnostics).toContainEqual(expect.objectContaining({
        code: code === 4 ? "readiness.project" : "project-state.input-value",
      }));
    } finally {
      await repo.cleanup();
    }
  });

  it.each([
    ["missing value", "build_tags:", "schema-invalid"],
    ["invalid value", "build_tags: [bad!]", "input-value"],
    ["duplicate input", "build_tags: [e2e]\n      build_tags: [none]", "yaml-invalid"],
    ["missing scope", "test_packages: []", "schema-invalid"],
    ["empty scope", "test_packages: ['']", "schema-invalid"],
    ["blank scope", "test_packages: ['   ']", "input-value"],
    ["unknown input", "other: [value]", "input-unknown"],
  ])("rejects %s before running a check", async (_, input, problem) => {
    const repo = await goRepository("inputs");
    try {
      await mkdir(join(repo.root, ".railguard"));
      await writeFile(join(repo.root, ".railguard/project.yaml"), selection + "    inputs:\n      " + input + "\n");
      const result = await cli(["check", "--format", "json", "--cwd", repo.root]);
      expect(result.code).toBe(5);
      expect(JSON.parse(result.stdout)).toMatchObject({
        verdict: "blocked", results: [], diagnostics: [expect.objectContaining({ code: "project-state." + problem })],
      });
    } finally {
      await repo.cleanup();
    }
  });

  it("uses the managed v1 profile as the generic default without promising undeclared targets", async () => {
    const [skill, profile] = await Promise.all([
      readFile(`${skillRoot}/SKILL.md`, "utf8"),
      readFile(`${skillRoot}/references/default-go-service-profile.md`, "utf8"),
    ]);

    expect(skill).toContain("railguard doctor");
    expect(skill).toContain("railguard check --format json");
    expect(skill).not.toContain("classify-readiness");
    expect(skill).toContain("[default-go-service-profile.md](references/default-go-service-profile.md)");
    expect(profile).toContain("## Baseline");
    expect(profile).toContain("`verification-profile:go-quality`");
    expect(profile).toContain("`railguard check`");
    expect(profile).toContain("`railguard verify`");
    expect(profile).not.toContain("make check");
    expect(profile).toContain("profile whose inputs keep the default `disabled` sentinel");
    expect(skill).not.toContain("submit semantic scopes and required targets");
    expect(skill).not.toContain("silently absent race, fuzz, vulnerability, mutation, or E2E is incomplete");
  });

  it("defines strict AI-code assurance as managed profiles behind check and verify", async () => {
    const [skill, profile, profiles, gate, policy, rawLint, catalog] = await Promise.all([
      readFile(`${skillRoot}/SKILL.md`, "utf8"),
      readFile(`${skillRoot}/references/default-go-service-profile.md`, "utf8"),
      readFile(`${skillRoot}/references/quality-profiles.md`, "utf8"),
      readFile(`${skillRoot}/references/deterministic-gate.md`, "utf8"),
      readFile(`${skillRoot}/references/tool-policy.md`, "utf8"),
      readFile(`${skillRoot}/assets/golangci.yml`, "utf8"),
      readFile("railguard.yaml", "utf8"),
    ]);
    const authoring = parse(catalog) as {
      catalog: {
        "verification-profiles": Record<string, {
          checks: Array<{ id: string; kind: string; stage: "check" | "verify" }>;
        }>;
      };
    };
    const lint = parse(rawLint) as {
      run: {
        tests: boolean;
        "modules-download-mode": string;
        "build-tags"?: string[];
      };
      linters: {
        enable: string[];
        settings: {
          cyclop: { "max-complexity": number; "package-average": number };
          funlen: { lines: number; statements: number; "ignore-comments": boolean };
          gocognit: { "min-complexity": number };
          goconst: {
            "ignore-tests": boolean;
            "ignore-calls": boolean;
            "min-len": number;
            "min-occurrences": number;
          };
          dupl: { threshold: number };
          godox: { keywords: string[] };
          maintidx: { under: number };
          nestif: { "min-complexity": number };
          revive: { rules: Array<{ name: string; arguments?: number[] }> };
          nolintlint: {
            "allow-unused": boolean;
            "require-explanation": boolean;
            "require-specific": boolean;
          };
        };
        exclusions: {
          rules: Array<{ path: string; linters: string[] }>;
        };
      };
    };

    expect(skill).toContain("strict AI-generated or AI-modified Go assurance");
    expect(skill).toContain("`verification-profile:go-assurance`");
    expect(skill).toContain("`verification-profile:go-fuzz`");
    expect(skill).toContain("`verification-profile:go-mutation`");
    expect(skill).toContain("`verification-profile:go-e2e`");
    expect(profile).toContain("Local `verify` includes whole-service and applicable change checks");
    expect(profiles).toContain("actual SonarQube Quality Gate");
    expect(gate).toContain("`sonar.qualitygate.wait=true`");
    expect(policy).toContain("cyclomatic complexity `5`");
    expect(policy).toContain("cognitive complexity `6`");
    expect(policy).toContain("Do not add a whole-repository aggregate");
    expect(Object.keys(authoring.catalog["verification-profiles"]).sort()).toEqual([
      "architecture",
      "change-guard",
      "go-architecture",
      "go-assurance",
      "go-e2e",
      "go-fuzz",
      "go-mutation",
      "go-quality",
      "java-assurance",
      "java-e2e",
      "java-mutation",
      "java-quality",
      "python-assurance",
      "python-e2e",
      "python-quality",
      "rust-assurance",
      "rust-e2e",
      "rust-mutation",
      "rust-quality",
      "secret-guard",
      "typescript-assurance",
      "typescript-css",
      "typescript-e2e",
      "typescript-mutation",
      "typescript-quality",
    ]);
    for (const id of ["go-architecture", "go-assurance", "go-e2e", "go-fuzz", "go-mutation", "go-quality"]) {
      const checks = authoring.catalog["verification-profiles"][id]?.checks ?? [];
      expect(checks.length).toBeGreaterThan(0);
      expect(checks.every((check) => check.stage === "check" || check.stage === "verify")).toBe(true);
    }

    expect(lint.run).toEqual({
      timeout: "5m",
      tests: true,
      "modules-download-mode": "readonly",
    });
    expect(lint.linters.enable).toEqual([
      "bodyclose",
      "contextcheck",
      "cyclop",
      "dupl",
      "durationcheck",
      "errcheck",
      "errorlint",
      "fatcontext",
      "funlen",
      "gocognit",
      "goconst",
      "gocritic",
      "godoclint",
      "godox",
      "gosec",
      "govet",
      "ineffassign",
      "loggercheck",
      "maintidx",
      "musttag",
      "nestif",
      "nilerr",
      "nilnil",
      "noctx",
      "nolintlint",
      "revive",
      "sloglint",
      "staticcheck",
      "testifylint",
      "thelper",
      "unused",
      "usetesting",
      "wastedassign",
    ]);
    expect(lint.linters.settings.cyclop).toEqual({
      "max-complexity": 5,
      "package-average": 0,
    });
    expect(lint.linters.settings.funlen).toEqual({
      lines: 80,
      statements: 40,
      "ignore-comments": true,
    });
    expect(lint.linters.settings.gocognit["min-complexity"]).toBe(6);
    expect(lint.linters.settings.goconst).toEqual({
      "ignore-tests": true,
      "ignore-calls": false,
      "min-len": 3,
      "min-occurrences": 3,
    });
    expect(lint.linters.settings.dupl.threshold).toBe(100);
    expect(lint.linters.settings.godox.keywords).toEqual(expect.arrayContaining(["FIXME", "TODO"]));
    expect(lint.linters.settings.maintidx.under).toBe(20);
    expect(lint.linters.settings.nestif["min-complexity"]).toBe(4);
    expect(lint.linters.settings.revive.rules.map((rule) => rule.name)).toEqual(
      expect.arrayContaining([
        "argument-limit",
        "bare-return",
        "early-return",
        "empty-block",
        "superfluous-else",
      ]),
    );
    expect(lint.linters.settings.revive.rules.find((rule) => rule.name === "argument-limit"))
      .toEqual({ name: "argument-limit", arguments: [7] });
    expect(lint.linters.exclusions.rules).toContainEqual({
      path: "_test\\.go",
      linters: ["cyclop", "funlen", "gocognit", "godoclint", "maintidx", "nestif", "nilnil"],
    });
    expect(lint.linters.settings.nolintlint).toEqual({
      "allow-unused": false,
      "require-explanation": true,
      "require-specific": true,
    });
  });
});
