import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import type { ScanResult } from "../../src/application/model.js";
import { VerificationService } from "../../src/application/verification-service.js";
import { FilesystemCatalog } from "../../src/catalog/filesystem-catalog.js";
import { ReadonlyBytes, componentRef, languageId } from "../../src/domain/shared/types.js";
import type {
  CatalogSnapshot,
  CatalogVerificationProfileComponent,
} from "../../src/domain/catalog/model.js";
import type {
  ChangeSet,
  CheckOutcome,
  CheckProvider,
  CheckRequest,
  FullCheckRequest,
} from "../../src/domain/verification/checks.js";
import { changedFilesInUnit } from "../../src/domain/verification/checks.js";
import { planVerification } from "../../src/domain/verification/plan.js";
import { fullSteps, renderVerifyScript } from "../../src/domain/verification/verify-script.js";
import { registeredLanguages } from "../helpers/languages.js";

describe("VerificationService", () => {
  it.each(["typescript", "python"])("combines the default %s test and coverage suite only in full verify", { tags: ["portable"] }, async language => {
    const units = [{ root: ".", language }];
    const provider = { ...recordingProvider(() => passed()), kinds: ["command", "command-coverage"] };
    const quality = "verification-profile:" + language + "-quality";
    const assurance = "verification-profile:" + language + "-assurance";
    const profiles = [quality, assurance];
    const {service, steps} = await serviceFor(provider, profiles, {}, units);
    await service.run({root: "/repo", stage: "check", changed: false});
    expect(steps).toContain(language + "-quality/test@.");
    steps.length = 0;
    await service.run({root: "/repo", stage: "verify", changed: false});
    expect(steps).toContain(language + "-assurance/coverage@.");
    expect(steps).not.toContain(language + "-quality/test@.");
    const custom = await serviceFor(provider, profiles, {[quality]: {test_command: ["custom-suite"]}}, units);
    await custom.service.run({root: "/repo", stage: "verify", changed: false});
    expect(custom.steps).toContain(language + "-quality/test@.");
  });

  it.each(["typescript", "python"])("runs a single %s suite only when changed coverage actually exercises it", { tags: ["portable"] }, async language => {
    const units = [{ root: "app", language }];
    const quality = "verification-profile:" + language + "-quality";
    const assurance = "verification-profile:" + language + "-assurance";
    const ext = language === "typescript" ? "ts" : "py";
    async function calls(file: string, overrides: Record<string, string[]> = {}) {
      const provider = { ...recordingProvider(() => passed()), kinds: ["command", "command-coverage"] };
      const changes: ChangeSet = {
        files: new Map([["app/" + file, "all"]]), deleted: [], base: null, baseRef: null, staged: false,
      };
      const { service } = await serviceFor(provider, [quality, assurance], {[assurance]: overrides}, units, changes);
      await service.run({ root: "/repo", stage: "verify", changed: true });
      return provider.requests.map(request => request.params.input);
    }
    const file = "src/logic." + ext;
    expect(await calls(file)).not.toContain("test_command");
    expect(await calls(file)).toContain("coverage_command");
    expect(await calls("tests/test_case." + ext)).toContain("test_command");
    expect(await calls(file, {coverage_exclude: ["src"]})).toContain("test_command");
    expect(await calls(file, {coverage_command: ["custom-runner"]})).toContain("test_command");
    expect(await calls(file, {coverage_command: ["disabled"]})).toContain("test_command");
  });

  it("reuses Go coverage only for the same full package suite and preserves the race check", { tags: ["portable"] }, async () => {
    const quality = "verification-profile:go-quality";
    const assurance = "verification-profile:go-assurance";
    const profiles = [quality, assurance];
    const { service, steps } = await serviceFor(recordingProvider(() => passed()), profiles);
    await service.run({ root: "/repo", stage: "verify", changed: false });
    expect(steps).toContain("go-assurance/coverage@.");
    expect(steps).toContain("go-quality/race@.");
    expect(steps).not.toContain("go-quality/test@.");
    const custom = await serviceFor(recordingProvider(() => passed()), profiles, {
      [assurance]: { test_packages: ["./internal/..."] },
    });
    await custom.service.run({ root: "/repo", stage: "verify", changed: false });
    expect(custom.steps).toContain("go-quality/test@.");
    const changed = await serviceFor(recordingProvider(() => passed()), profiles, {}, ["."], {
      files: new Map([["pkg/file.go", "all"]]), deleted: [], base: null, baseRef: null, staged: false,
    });
    const partial = await changed.service.run({ root: "/repo", stage: "verify", changed: true });
    expect(partial.results.map(r => r.check)).toContain("test");
  });

  it("does not confuse a net-empty diff with an empty commit history", async () => {
    const provider = recordingProvider(() => passed());
    const changes: ChangeSet = {
      files: new Map(), deleted: [], base: "a".repeat(40), head: "b".repeat(40), baseRef: "main", staged: false,
    };
    const { service } = await serviceFor(provider, ["verification-profile:secret-guard"], {}, ["."], changes);
    await service.run({root: "/repo", stage: "verify", changed: true});
    expect(provider.requests).toHaveLength(1);
  });

  it("runs the stage's steps of the verify script in full mode", async () => {
    const provider = recordingProvider(() => passed());
    const { service, steps } = await serviceFor(provider, ["verification-profile:go-quality"]);

    const check = await service.run({ root: "/repo", stage: "check", changed: false });
    const verify = await service.run({ root: "/repo", stage: "verify", changed: false });

    expect(check.results.map((result) => result.check)).toEqual(["format", "vet", "test"]);
    expect(verify.results.map((result) => result.check)).toEqual(["format", "vet", "test", "race", "dead-code"]);
    expect(steps.slice(-5)).toEqual([
      "go-quality/format@.", "go-quality/vet@.", "go-quality/test@.", "go-quality/race@.", "go-quality/dead-code@.",
    ]);
    expect(provider.fullRequests.map((request) => request.params)).toContainEqual({ race: true });
    expect(provider.requests).toEqual([]);
    expect(verify).toMatchObject({ mode: "full", verdict: "passed" });
  });

  it("merges selected inputs over catalog defaults", async () => {
    const provider = recordingProvider(() => passed());
    const { service } = await serviceFor(provider, ["verification-profile:go-assurance"], {
      "verification-profile:go-assurance": { core_packages: ["./domain/..."] },
    });

    await service.run({ root: "/repo", stage: "verify", changed: false });

    expect(provider.fullRequests[0]?.inputs).toMatchObject({
      core_packages: ["./domain/..."],
      test_packages: ["./..."],
      tool_modfile: ["go.mod"],
    });
  });

  it("maps step exit codes and ranks failed above unavailable", async () => {
    const exits = (codes: Readonly<Record<string, number>>) => (id: string) => codes[id] ?? 0;
    const unavailable = await (await serviceFor(recordingProvider(() => passed()), ["verification-profile:go-quality"], {}, ["."], undefined, {
      exit: exits({ "go-quality/vet@.": 4 }),
    })).service.run({ root: "/repo", stage: "check", changed: false });
    const failed = await (await serviceFor(recordingProvider(() => passed()), ["verification-profile:go-quality"], {}, ["."], undefined, {
      exit: exits({ "go-quality/vet@.": 4, "go-quality/test@.": 1 }),
    })).service.run({ root: "/repo", stage: "check", changed: false });

    expect(unavailable.verdict).toBe("blocked");
    expect(failed.verdict).toBe("failed");
    expect(failed.results.map((result) => result.outcome.status)).toEqual(["passed", "unavailable", "failed"]);
    expect(failed.results[2]?.outcome.details).toEqual(["output of go-quality/test@."]);
  });

  it("blocks a full run when the verify script is missing or out of date", async () => {
    for (const content of ["missing", "stale"] as const) {
      const { service, steps } = await serviceFor(recordingProvider(() => passed()), ["verification-profile:go-quality"], {}, ["."], undefined, { content });

      const report = await service.run({ root: "/repo", stage: "check", changed: false });

      expect(report.verdict).toBe("blocked");
      expect(report.diagnostics.map((entry) => entry.code)).toEqual(["verification.script.stale"]);
      expect(steps).toEqual([]);
    }
  });

  it("reports a step that found nothing to check as skipped, with its reason", async () => {
    const { service } = await serviceFor(recordingProvider(() => passed()), ["verification-profile:go-quality"], {}, ["."], undefined, {
      stdout: "No lockfile\n-- skipped\n",
    });

    const report = await service.run({ root: "/repo", stage: "check", changed: false });

    expect(report.verdict).toBe("passed");
    expect(report.results.map((result) => result.outcome)).toContainEqual({ status: "skipped", summary: "No lockfile", details: [] });
    expect(report.results.some((result) => result.outcome.status === "passed")).toBe(false);
  });

  it("reports a check that does not judge a whole unit as skipped without a script", async () => {
    const provider: CheckProvider = {
      kinds: ["change-integrity", "change-size"],
      async run() { return passed(); },
      full() { return { kind: "skipped", reason: "Judges a change" }; },
    };
    const { service, steps } = await serviceFor(provider, ["verification-profile:change-guard"], {}, ["."], undefined, { content: "missing" });

    const report = await service.run({ root: "/repo", stage: "verify", changed: false });

    expect(report.results.map((result) => result.outcome)).toEqual([
      { status: "skipped", summary: "Judges a change", details: [] },
      { status: "skipped", summary: "Judges a change", details: [] },
    ]);
    expect(steps).toEqual([]);
  });

  it.each([false, true])("keeps base guard inputs despite a weaker worktree policy (staged=%s)", async (staged) => {
    const provider = recordingProvider(() => passed());
    const guard = "verification-profile:change-guard";
    const changes: ChangeSet = { base: "a".repeat(40), baseRef: "main", files: new Map([["main.go", "all"]]), deleted: [], staged };
    const baseProject = [
      "schema: railguard/project/v1",
      "targets: [codex]",
      "selections:",
      "  - ref: verification-profile:change-guard",
      "    inputs:",
      '      protected_paths: [".railguard/project.yaml"]',
      '      max_changed_lines: ["120"]',
    ].join("\n");
    const { service } = await serviceFor(provider, [guard], {
      [guard]: { protected_paths: ["other.yml"], max_changed_lines: ["999"] },
    }, ["."], changes, {}, baseProject);

    await service.run({ root: "/repo", stage: "verify", changed: true, staged });

    expect(provider.requests.map((request) => request.inputs.max_changed_lines)).toEqual([["120"], ["120"]]);
    expect(provider.requests[0]?.inputs.protected_paths).toContain(".railguard/project.yaml");
  });

  it("applies the base guard when the base names components or inputs this version no longer defines", async () => {
    const provider = recordingProvider(() => passed());
    const guard = "verification-profile:change-guard";
    const changes: ChangeSet = { base: "a".repeat(40), baseRef: "main", files: new Map([["main.go", "all"]]), deleted: [], staged: true };
    const base = [
      "schema: railguard/project/v1",
      "targets: [codex]",
      "selections:",
      "  - ref: skill:retired",
      "  - ref: retired-kind:helper",
      "  - ref: verification-profile:change-guard",
      "    inputs:",
      '      retired_input: ["someone"]',
      '      protected_paths: [".railguard/project.yaml"]',
      '      max_changed_lines: ["120"]',
    ].join("\n");
    const { service } = await serviceFor(provider, [guard], {
      [guard]: { protected_paths: ["other.yml"], max_changed_lines: ["999"] },
    }, ["."], changes, {}, base);

    const report = await service.run({ root: "/repo", stage: "verify", changed: true, staged: true });

    expect(report.diagnostics).toEqual([]);
    expect(provider.requests.map((request) => request.inputs.max_changed_lines)).toEqual([["120"], ["120"]]);
    expect(provider.requests[0]?.inputs.protected_paths).toContain(".railguard/project.yaml");
  });

  it.each([[], ["verification-profile:typescript-quality"]].map(profiles => ({ profiles })))(
    "rejects a false green without any matching project ($profiles)", async ({ profiles }) => {
      const changes: ChangeSet = {base: null, baseRef: null, files: new Map(), deleted: [], staged: false};
      const {service} = await serviceFor(recordingProvider(() => passed()), profiles, {}, ["."], changes);
      const report = await service.run({root: "/repo", stage: "verify", changed: false});
      expect(report.verdict).toBe("blocked");
      expect(report.diagnostics[0]?.code).toBe("readiness.scope");
    },
  );

  it.each([
    ["invalid YAML", "invalid: ["],
    ["invalid guard input", `schema: railguard/project/v1
targets: []
selections:
  - ref: verification-profile:change-guard
    inputs:
      max_changed_lines: ["unbounded"]`],
  ])("blocks malformed base policy (%s) before running any command", async (_, base) => {
    const provider = recordingProvider(() => passed());
    const changes: ChangeSet = { base: "a".repeat(40), baseRef: "main", files: new Map([["main.go", "all"]]), deleted: [], staged: false };
    const { service } = await serviceFor(provider, ["verification-profile:go-quality"], {}, ["."], changes, {}, base);
    const report = await service.run({ root: "/repo", stage: "verify", changed: false });
    expect(report.verdict).toBe("blocked");
    expect(report.diagnostics[0]?.evidence.join()).toContain("base policy");
    expect(provider.requests).toEqual([]);
  });

  it("skips units without changes and hands the change set to providers", async () => {
    const provider = recordingProvider(() => passed());
    const changes: ChangeSet = {
      base: "a".repeat(40),
      baseRef: "main",
      files: new Map([["svc/b/main.go", "all"]]),
      deleted: [],
      staged: false,
    };
    const { service } = await serviceFor(provider, ["verification-profile:go-quality"], {}, ["svc/a", "svc/b"], changes);

    const report = await service.run({ root: "/repo", stage: "check", changed: true });

    expect(report).toMatchObject({ mode: "changed", baseRef: "main" });
    expect(report.results.filter((result) => result.unit === "svc/a").every((result) => result.outcome.status === "skipped")).toBe(true);
    expect(provider.requests.every((request) => request.unitRoot === "svc/b" && request.changes === changes)).toBe(true);
  });

  it("gives a nested unit's files to it alone and runs units that inherit a changed root file", async () => {
    const provider = recordingProvider(() => passed());
    const changes: ChangeSet = {
      base: "a".repeat(40),
      baseRef: "main",
      files: new Map([["go.work", "all"], ["svc/a/main.go", "all"], ["README.md", "all"]]),
      deleted: [],
      staged: false,
    };
    const { service } = await serviceFor(provider, ["verification-profile:go-quality"], {}, [".", "svc/a", "svc/b"], changes);

    const report = await service.run({ root: "/repo", stage: "check", changed: true });

    const byUnit = (unit: string) => provider.requests.filter((request) => request.unitRoot === unit);
    expect([...byUnit(".")[0]!.changes.files.keys()]).toEqual(["go.work", "README.md"]);
    expect([...changedFilesInUnit(byUnit("svc/a")[0]!.changes, "svc/a").keys()]).toEqual(["main.go"]);
    expect(byUnit("svc/a")[0]!.inheritedChange).toBeUndefined();
    expect(byUnit("svc/b")[0]).toMatchObject({ inheritedChange: true });
    expect(changedFilesInUnit(byUnit("svc/b")[0]!.changes, "svc/b").size).toBe(0);
    expect(report.results.some((result) => result.unit === "svc/b" && result.outcome.status === "skipped")).toBe(false);
  });

  it("leaves a unit the files of its language that sit in a nested unit of another language", async () => {
    const provider = recordingProvider(() => passed());
    const changes: ChangeSet = { base: "a".repeat(40), baseRef: "main", files: new Map([["web/embed.go", "all"]]), deleted: [], staged: false };
    const { service } = await serviceFor(provider, ["verification-profile:go-quality"], {}, [".", { root: "web", language: "typescript" }], changes);

    await service.run({ root: "/repo", stage: "check", changed: true });

    expect(provider.requests.length).toBeGreaterThan(0);
    expect(provider.requests.every((request) => request.unitRoot === "." && request.changes.files.has("web/embed.go"))).toBe(true);
  });

  it("runs a unit when a unit it depends on changed, directly or through another", async () => {
    const provider = recordingProvider(() => passed());
    const changes: ChangeSet = { base: "a".repeat(40), baseRef: "main", files: new Map([["packages/core/src/a.ts", "all"]]), deleted: [], staged: false };
    const units = [
      { root: "packages/core", language: "typescript" },
      { root: "packages/api", language: "typescript", dependsOn: ["packages/core"] },
      { root: "apps/web", language: "typescript", dependsOn: ["packages/api"] },
      { root: "apps/docs", language: "typescript" },
    ];
    const { service } = await serviceFor({ ...provider, kinds: ["command"] }, ["verification-profile:typescript-quality"], {}, units, changes);

    await service.run({ root: "/repo", stage: "check", changed: true });

    const ran = (root: string) => provider.requests.filter((request) => request.unitRoot === root);
    expect(ran("packages/core").every((request) => request.inheritedChange === undefined)).toBe(true);
    expect(ran("packages/api").length).toBeGreaterThan(0);
    expect([...ran("packages/api"), ...ran("apps/web")].every((request) => request.inheritedChange === true)).toBe(true);
    expect(ran("apps/web").length).toBeGreaterThan(0);
    expect(ran("apps/docs")).toEqual([]);
  });

  it.each(["typescript", "python"])("limits custom %s commands to a deletion and its consumers across cycles", async language => {
    const profile = "verification-profile:" + language + "-quality";
    const provider = { ...recordingProvider(() => passed()), kinds: ["command"] };
    const units = [
      { root: ".", language },
      { root: "app", language, dependsOn: ["lib", "shared"] },
      { root: "lib", language, dependsOn: ["app", "shared"] },
      { root: "shared", language, dependsOn: ["app"] },
      { root: "other", language, dependsOn: ["other/lib"] },
      { root: "other/lib", language, dependsOn: ["other"] },
    ];
    const changes: ChangeSet = {
      base: null, baseRef: null, files: new Map(), deleted: ["shared/config.json"], staged: false,
    };
    const inputs = { [profile]: { test_command: ["custom-suite"] } };
    const { service } = await serviceFor(provider, [profile], inputs, units, changes);

    await service.run({ root: "/repo", stage: "check", changed: true });

    const tests = provider.requests.filter(request => request.params.input === "test_command");
    expect(tests.map(request => request.unitRoot).sort()).toEqual(["app", "lib", "shared"]);
    for (const request of tests) {
      expect(request.inputs.test_command).toEqual(["custom-suite"]);
      expect(request.inheritedChange).toBe(request.unitRoot === "shared" ? undefined : true);
    }
  });

  it("does not run a unit for a documentation change above it", async () => {
    const provider = recordingProvider(() => passed());
    const changes: ChangeSet = { base: "a".repeat(40), baseRef: "main", files: new Map([["README.md", "all"], ["LICENSE", "all"]]), deleted: [], staged: false };
    const { service } = await serviceFor(provider, ["verification-profile:go-quality"], {}, ["svc/a"], changes);

    const report = await service.run({ root: "/repo", stage: "check", changed: true });

    expect(provider.requests).toEqual([]);
    expect(report.results.every((result) => result.outcome.status === "skipped")).toBe(true);
  });

  it("runs a profile without languages once for the whole repository", async () => {
    const provider = recordingProvider(() => passed());
    const changes: ChangeSet = { base: "a".repeat(40), baseRef: "main", files: new Map([["svc/b/main.go", "all"]]), deleted: [], staged: false };
    const { service } = await serviceFor(
      { ...provider, kinds: ["change-integrity", "change-size"] },
      ["verification-profile:change-guard"],
      {},
      ["svc/a", "svc/b"],
      changes,
    );

    const report = await service.run({ root: "/repo", stage: "verify", changed: true });

    expect(report.results.map((result) => [result.check, result.unit])).toEqual([["integrity", "."], ["size", "."]]);
    expect(provider.requests.map((request) => request.inputs.max_changed_lines)).toEqual([["400"], ["400"]]);
  });

  it("runs a change's checks concurrently up to the limit and reports them in catalog order", async () => {
    const changes: ChangeSet = { base: "a".repeat(40), baseRef: "main", files: new Map([["main.go", "all"]]), deleted: [], staged: false };
    let running = 0;
    let peak = 0;
    const finished: string[] = [];
    const base = recordingProvider(() => passed());
    const provider: CheckProvider = {
      ...base,
      async run(kind) {
        running += 1;
        peak = Math.max(peak, running);
        // Earlier checks take longer, so they finish after later ones.
        await new Promise((done) => setTimeout(done, kind === "go-format" ? 40 : kind === "go-vet" ? 20 : 1));
        running -= 1;
        finished.push(kind);
        return passed();
      },
    };
    const serial = await serviceFor(provider, ["verification-profile:go-quality"], {}, ["."], changes);
    const parallel = await serviceFor(provider, ["verification-profile:go-quality"], {}, ["."], changes, {}, null, 2);

    await serial.service.run({ root: "/repo", stage: "check", changed: true });
    expect(peak).toBe(1);
    expect(finished).toEqual(["go-format", "go-vet", "go-test"]);

    finished.length = 0;
    const report = await parallel.service.run({ root: "/repo", stage: "check", changed: true });
    expect(peak).toBe(2);
    expect(finished).not.toEqual(["go-format", "go-vet", "go-test"]);
    expect(report.results.map((result) => result.check)).toEqual(["format", "vet", "test"]);
  });

  it("runs an exclusive check alone, after the others", async () => {
    const changes: ChangeSet = { base: "a".repeat(40), baseRef: "main", files: new Map([["main.go", "all"]]), deleted: [], staged: false };
    let running = 0;
    const overlapped: string[] = [];
    const order: string[] = [];
    const base = recordingProvider(() => passed());
    const provider: CheckProvider = {
      ...base,
      kinds: [...base.kinds, "go-mutation"],
      async run(kind) {
        running += 1;
        if (running > 1 && kind === "go-mutation") overlapped.push(kind);
        await new Promise((done) => setTimeout(done, 10));
        if (kind === "go-mutation" && running > 1) overlapped.push(kind);
        running -= 1;
        order.push(kind);
        return passed();
      },
    };
    const { service } = await serviceFor(
      provider, ["verification-profile:go-mutation", "verification-profile:go-quality"], {}, ["."], changes, {}, null, 4,
    );

    const report = await service.run({ root: "/repo", stage: "verify", changed: true });

    expect(overlapped).toEqual([]);
    expect(order.at(-1)).toBe("go-mutation");
    expect(report.results.map((result) => result.kind).indexOf("go-mutation")).toBeLessThan(report.results.length - 1);
  });

  it("reports a changed-mode check kind without provider as unavailable", async () => {
    const changes: ChangeSet = { base: "a".repeat(40), baseRef: "main", files: new Map([["main.go", "all"]]), deleted: [], staged: false };
    const { service } = await serviceFor(
      { kinds: [], async run() { return passed(); }, full() { return { kind: "skipped", reason: "none" }; } },
      ["verification-profile:go-quality"],
      {},
      ["."],
      changes,
    );

    const report = await service.run({ root: "/repo", stage: "check", changed: true });

    expect(report.verdict).toBe("blocked");
    expect(report.results[0]?.outcome.summary).toContain("no provider for go-format");
  });

  it("says which tools the selected checks lack and where, without running them", async () => {
    const provider: CheckProvider = {
      ...recordingProvider(() => { throw new Error("A check ran"); }),
      missing: async (kind, request) => kind === "golangci-lint" && request.unitRoot !== "c" ? { tool: "golangci-lint", action: "Pin it." } : null,
    };
    const profiles = ["verification-profile:go-assurance", "verification-profile:go-quality"];
    const missingTools = async (selected: readonly string[] | null, absent: readonly string[] = []) =>
      (await serviceFor(provider, selected, {}, ["a", "b", "c"], undefined, {}, null, 2, absent)).service.missingTools("/repo");

    expect(await missingTools(profiles)).toEqual([{ tool: "golangci-lint", action: "Pin it.", users: ["go-assurance/lint [a]", "go-assurance/lint [b]"] }]);
    // A profile without the language's own command lacks that first.
    expect(await missingTools(profiles, ["go", "gofmt"])).toEqual([
      { tool: "go", action: "Install go.", users: ["go-assurance", "go-quality"] },
      { tool: "gofmt", action: "Install gofmt.", users: ["go-quality"] },
    ]);
    expect(await missingTools(["verification-profile:typescript-quality"], ["node"])).toEqual([]);
    expect(await missingTools(null)).toEqual([]);
  });

  it("blocks an uninitialized repository instead of passing vacuously", async () => {
    const { service } = await serviceFor(recordingProvider(() => passed()), null);

    const report = await service.run({ root: "/repo", stage: "check", changed: false });

    expect(report.verdict).toBe("blocked");
    expect(report.diagnostics.map((entry) => entry.code)).toEqual(["verification.project.uninitialized"]);
  });
});

function passed(): CheckOutcome {
  return { status: "passed", summary: "ok", details: [] };
}

function recordingProvider(
  outcome: (kind: string) => CheckOutcome,
): CheckProvider & { requests: CheckRequest[]; fullRequests: FullCheckRequest[] } {
  const requests: CheckRequest[] = [];
  const fullRequests: FullCheckRequest[] = [];
  return {
    requests,
    fullRequests,
    kinds: [
      "go-format", "go-vet", "go-test", "go-mod-verify", "golangci-lint", "go-coverage", "govulncheck",
      "change-integrity", "change-size", "secret-exposure",
    ],
    async run(kind, request) {
      requests.push(request);
      return outcome(kind);
    },
    full(kind, request) {
      fullRequests.push(request);
      return { kind: "script", body: `echo ${kind}` };
    },
  };
}

interface ScriptFake {
  readonly content?: "current" | "stale" | "missing";
  readonly exit?: (id: string) => number;
  readonly stdout?: string;
}

async function serviceFor(
  provider: CheckProvider,
  selections: readonly string[] | null,
  inputs: Readonly<Record<string, Readonly<Record<string, readonly string[]>>>> = {},
  units: readonly (string | { readonly root: string; readonly language: string; readonly dependsOn?: readonly string[] })[] = ["."],
  changes?: ChangeSet,
  script: ScriptFake = {},
  baseProject: string | null = null,
  concurrency?: number,
  absent: readonly string[] = [],
): Promise<{ service: VerificationService; steps: string[] }> {
  const catalog = await loadCatalog();
  const projectUnits = units.map((unit) => typeof unit === "string"
    ? { id: unit, root: unit, languages: [languageId("go")] }
    : { id: unit.root, root: unit.root, languages: [languageId(unit.language)], ...(unit.dependsOn === undefined ? {} : { dependsOn: unit.dependsOn }) });
  const bytes = new ReadonlyBytes(Buffer.from("project"));
  const scan = {
    kind: "ready",
    snapshot: { realRoot: "/repo" },
    catalog,
    assessment: { projectUnits, unreadable: [] },
    desired: selections === null
      ? null
      : {
          bytes,
          state: {
            selections: selections.map((ref) => ({ ref: componentRef(ref), inputs: inputs[ref] ?? {} })),
          },
        },
    resolution: null,
    diagnostics: [],
  } as unknown as ScanResult;
  const profiles = catalog.components.filter(
    (component): component is CatalogVerificationProfileComponent =>
      component.kind === "verification-profile" && (selections ?? []).includes(component.ref),
  );
  const probe = { ...provider, full: (kind: string, request: FullCheckRequest) => provider.full(kind, request) };
  const plan = planVerification(
    profiles,
    projectUnits as never,
    new Map(Object.entries(inputs).map(([ref, values]) => [componentRef(ref), values])),
  );
  const current = renderVerifyScript(fullSteps(plan, [probe]), plan.diagnostics, bytes);
  const steps: string[] = [];
  const service = new VerificationService({
    scan: async () => scan,
    hasExecutable: async (name) => !absent.includes(name),
    unstaged: async () => [],
    withStagedCheckout: async () => { throw new Error("Unexpected isolated checkout"); },
    changeSets: {
      async read() {
        return changes ?? { base: null, baseRef: null, files: new Map(), deleted: [], staged: false };
      },
      addedLines: async () => null,
      content: async () => null,
      show: async (_root, revision, path) => revision === changes?.base && path === ".railguard/project.yaml" ? baseProject : null,
    },
    providers: [provider],
    ...(concurrency === undefined ? {} : { concurrency }),
    script: {
      async read() {
        return script.content === "missing" ? null : script.content === "stale" ? "#!/bin/sh\n" : current;
      },
      async step(_root, id) {
        steps.push(id);
        return { exitCode: script.exit?.(id) ?? 0, stdout: script.stdout ?? `output of ${id}`, stderr: "", timedOut: false };
      },
    },
  });
  return { service, steps };
}

async function loadCatalog(): Promise<CatalogSnapshot> {
  const result = await new FilesystemCatalog({
    catalogFile: resolve("railguard.yaml"),
    supportedLanguages: registeredLanguages(),
  }).load();
  if (result.kind !== "ready") throw new Error(result.diagnostics[0]?.message);
  return result.catalog;
}
