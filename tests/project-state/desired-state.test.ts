import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { FilesystemCatalog } from "../../src/catalog/filesystem-catalog.js";
import { DesiredStateModule } from "../../src/domain/project-state/desired-state.js";
import { registeredLanguages } from "../helpers/languages.js";

const catalogFile = fileURLToPath(new URL("../../railguard.yaml", import.meta.url));

describe("DesiredStateModule", () => {
  it("normalizes equivalent draft and YAML input to identical portable state", async () => {
    const loaded = await new FilesystemCatalog({
      catalogFile,
      supportedLanguages: registeredLanguages(),
    }).load();
    expect(loaded.kind).toBe("ready");
    if (loaded.kind !== "ready") return;

    const module = new DesiredStateModule();
    const fromDraft = module.evaluate(
      {
        kind: "draft",
        targets: ["codex"],
        selections: [
          {
            ref: "verification-profile:go-quality",
            inputs: {
              test_packages: ["./internal/...", "./..."],
            },
          },
        ],
      },
      loaded.catalog,
    );
    const fromYaml = module.evaluate(
      {
        kind: "yaml",
        source: `schema: railguard/project/v1
targets: [codex]
selections:
  - inputs:
      test_packages: [./internal/..., ./...]
    ref: verification-profile:go-quality
`,
      },
      loaded.catalog,
    );

    expect(fromDraft.kind).toBe("ready");
    expect(fromYaml.kind).toBe("ready");
    if (fromDraft.kind !== "ready" || fromYaml.kind !== "ready") return;

    expect(fromDraft.state).toEqual(fromYaml.state);
    expect(fromDraft.digest).toBe(fromYaml.digest);
    expect(fromDraft.bytes.toString()).toBe(`schema: railguard/project/v1
targets:
  - codex
selections:
  - ref: verification-profile:go-quality
    inputs:
      test_packages:
        - "./..."
        - "./internal/..."
`);
  });

  it("keeps a disabled selection without inputs and rejects one that has inputs", async () => {
    const module = new DesiredStateModule();
    const catalog = await readyCatalog();
    const source = "schema: railguard/project/v1\ntargets: []\nselections:\n  - ref: pack:go-service-foundation\n  - ref: verification-profile:change-guard\n    disabled: true\n";

    const result = module.evaluate({ kind: "yaml", source }, catalog);
    const withInputs = module.evaluate({
      kind: "draft",
      targets: [],
      selections: [{ ref: "verification-profile:change-guard", disabled: true, inputs: { max_changed_lines: ["10"] } }],
    }, catalog);

    expect(result.kind).toBe("ready");
    if (result.kind === "ready") {
      expect(result.state.selections[1]).toEqual({ ref: "verification-profile:change-guard", inputs: {}, disabled: true });
      expect(result.bytes.toString()).toBe(source);
    }
    expect(withInputs.kind).toBe("invalid");
    if (withInputs.kind === "invalid") expect(withInputs.diagnostics.map((diagnostic) => diagnostic.code)).toEqual(["project-state.disabled-inputs"]);
  });

  it("round-trips inputs by project root without changing inherited selections", async () => {
    const module = new DesiredStateModule();
    const catalog = await readyCatalog();
    const ref = "verification-profile:go-quality";
    const projects = {
      "services/api": { inputs: { [ref]: { test_packages: ["./z/...", "./a/..."] } } },
      ".": { inputs: { [ref]: { test_packages: ["./..."] } } },
    };
    const draft = { kind: "draft", targets: ["gemini"], selections: [{ ref: "pack:go-service-foundation" }] } as const;
    const result = module.evaluate({ ...draft, projects }, catalog);
    const inherited = module.evaluate(draft, catalog);
    expect(result.kind).toBe("ready");
    if (result.kind !== "ready" || inherited.kind !== "ready") throw new Error("Expected valid projects");
    expect(result.digest).not.toBe(inherited.digest);
    expect(result.state.selections).toEqual(inherited.state.selections);
    expect(result.state.projects?.["services/api"]?.inputs[ref]?.test_packages).toEqual(["./a/...", "./z/..."]);
    const saved = module.evaluate({ kind: "yaml", source: result.bytes.toString() }, catalog);
    expect(saved).toMatchObject({ kind: "ready", state: result.state, digest: result.digest });
    if (saved.kind === "ready") expect(saved.bytes.toString()).toBe(result.bytes.toString());
  });

  it("validates override roots, profile references and values before persisting", async () => {
    const module = new DesiredStateModule();
    const catalog = await readyCatalog();
    const ref = "verification-profile:go-quality";
    const evaluate = (root: string, profile = ref, values = ["./..."], disabled = false) => module.evaluate({
      kind: "draft", targets: [], selections: [{ ref, disabled }],
      projects: { [root]: { inputs: { [profile]: { test_packages: values } } } },
    }, catalog);
    for (const root of ["", "/", "/tmp", "C:/tmp", "a\\b", "a/../b", "./a", "a/.", "a/", "a//b", ".."]) {
      expect(evaluate(root).kind, root).toBe("invalid");
    }
    expect(evaluate(".", "skill:testing").kind).toBe("invalid");
    expect(evaluate(".", "verification-profile:missing").kind).toBe("invalid");
    expect(evaluate(".", ref, ["./..."], true).kind).toBe("invalid");
    for (const values of [[], ["./...", "./..."], ["../outside/..."]]) {
      expect(evaluate("nested", ref, values).kind).toBe("invalid");
    }
  });

  it("enforces the same change limit in selections and overrides", async () => {
    const module = new DesiredStateModule();
    const catalog = await readyCatalog();
    const ref = "verification-profile:change-guard";
    for (const values of [["1"], ["100", "200"], ["0"], ["1.5"], ["1000000"]]) {
      const inputs = { max_changed_lines: values };
      const expected = values[0] === "1" ? "ready" : "invalid";
      const base = { kind: "draft", targets: [] } as const;
      expect(module.evaluate({ ...base, selections: [{ ref, inputs }] }, catalog).kind).toBe(expected);
      expect(module.evaluate({
        ...base, selections: [{ ref }], projects: { ".": { inputs: { [ref]: inputs } } },
      }, catalog).kind).toBe(expected);
    }
  });

  it("renders an empty project deterministically without blocking a new repository", async () => {
    const module = new DesiredStateModule();
    const catalog = await readyCatalog();
    const result = module.evaluate({ kind: "draft", targets: [], selections: [] }, catalog);

    expect(result.kind).toBe("ready");
    if (result.kind === "ready") {
      expect(result.bytes.toString()).toBe(`schema: railguard/project/v1
targets: []
selections: []
`);
    }
  });

  it.each([
    {
      name: "unknown component",
      input: {
        kind: "draft" as const,
        targets: ["codex"],
        selections: [{ ref: "skill:missing" }],
      },
      code: "project-state.component-unknown",
    },
    {
      name: "unknown semantic input",
      input: {
        kind: "draft" as const,
        targets: ["codex"],
        selections: [
          { ref: "verification-profile:go-quality", inputs: { missing: ["./..."] } },
        ],
      },
      code: "project-state.input-unknown",
    },
    {
      name: "invalid semantic input value",
      input: {
        kind: "draft" as const,
        targets: ["codex"],
        selections: [
          {
            ref: "verification-profile:go-quality",
            inputs: { test_packages: ["../outside/..."] },
          },
        ],
      },
      code: "project-state.input-value",
    },
    {
      name: "unsafe managed fuzz command input",
      input: {
        kind: "draft" as const,
        targets: ["codex"],
        selections: [
          {
            ref: "verification-profile:go-fuzz",
            inputs: { cases: ["./internal/parser:FuzzDecode:5s;rm"] },
          },
        ],
      },
      code: "project-state.input-value",
    },
    {
      name: "duplicate target",
      input: {
        kind: "draft" as const,
        targets: ["codex", "codex"],
        selections: [],
      },
      code: "project-state.schema-invalid",
    },
    {
      name: "duplicate selection",
      input: {
        kind: "draft" as const,
        targets: [],
        selections: [{ ref: "skill:testing" }, { ref: "skill:testing" }],
      },
      code: "project-state.selection-duplicate",
    },
  ])("rejects $name", async ({ input, code }) => {
    const result = new DesiredStateModule().evaluate(input, await readyCatalog());
    expect(result.kind).toBe("invalid");
    if (result.kind === "invalid") {
      expect(result.diagnostics.map((diagnostic) => diagnostic.code)).toContain(code);
    }
  });

  it("rejects aliases and unknown YAML fields before semantic normalization", async () => {
    const catalog = await readyCatalog();
    const module = new DesiredStateModule();
    const unsafe = module.evaluate(
      {
        kind: "yaml",
        source: `schema: railguard/project/v1
targets: &targets [codex]
selections: *targets
`,
      },
      catalog,
    );
    const unknownField = module.evaluate(
      {
        kind: "yaml",
        source: `schema: railguard/project/v1
targets: []
selections: []
installed: true
`,
      },
      catalog,
    );

    expect(unsafe.kind).toBe("invalid");
    expect(unknownField.kind).toBe("invalid");
    if (unsafe.kind === "invalid") {
      expect(unsafe.diagnostics[0].code).toBe("project-state.yaml-invalid");
    }
    if (unknownField.kind === "invalid") {
      expect(unknownField.diagnostics[0].code).toBe("project-state.schema-invalid");
    }
  });

  it("inherits everything an exception does not name", async () => {
    const catalog = await readyCatalog();
    const source = `schema: railguard/project/v1
scope: repositories
targets: [codex]
selections:
  - ref: verification-profile:go-assurance
    inputs: { core_min: ["90"], other_min: ["80"] }
  - ref: verification-profile:go-quality
projects:
  api:
    inputs:
      verification-profile:go-assurance: { other_min: ["70"], branch_min: ["60"] }
      verification-profile:go-quality: { test_packages: [./api/...] }
`;
    const merged = (exception: string) => new DesiredStateModule().evaluate(
      { kind: "yaml", source, exception: `schema: railguard/project/v1\n${exception}` }, catalog);
    const assurance = "verification-profile:go-assurance", quality = "verification-profile:go-quality";

    expect(merged(`selections:\n  - ref: ${assurance}\n    inputs: { other_min: ["50"] }\n`)).toMatchObject({ kind: "ready", state: {
      scope: "repositories", targets: ["codex"],
      selections: [{ ref: assurance, inputs: { core_min: ["90"], other_min: ["50"] } }, { ref: quality }],
      // The folder's own value for that root would otherwise win over the exception.
      projects: { api: { inputs: { [assurance]: { branch_min: ["60"] }, [quality]: { test_packages: ["./api/..."] } } } },
    } });
    const projects = merged(`projects:\n  api:\n    inputs:\n      ${assurance}: { other_min: ["40"] }\n  web:\n    inputs:\n      ${assurance}: { other_min: ["30"] }\n`);
    expect(projects).toMatchObject({ kind: "ready", state: {
      selections: [{ ref: assurance, inputs: { core_min: ["90"], other_min: ["80"] } }, { ref: quality }],
      projects: {
        api: { inputs: { [assurance]: { other_min: ["40"], branch_min: ["60"] } } },
        web: { inputs: { [assurance]: { other_min: ["30"] } } },
      },
    } });
    const off = merged(`selections:\n  - ref: ${assurance}\n    disabled: true\n  - ref: verification-profile:change-guard\n`);
    expect(off).toMatchObject({ kind: "ready", state: { selections: [
      { ref: "verification-profile:change-guard" }, { ref: assurance, disabled: true }, { ref: quality }] } });
    expect(off).not.toHaveProperty(["state", "projects", "api", "inputs", assurance]);
    expect(merged(`selections:\n  - ref: ${quality}\n  - ref: ${quality}\n`)).toMatchObject({
      kind: "invalid", diagnostics: [{ code: "project-state.selection-duplicate" }] });
  });
});

async function readyCatalog() {
  const loaded = await new FilesystemCatalog({
    catalogFile,
    supportedLanguages: registeredLanguages(),
  }).load();
  if (loaded.kind !== "ready") throw new Error("Expected real catalog to be ready");
  return loaded.catalog;
}
