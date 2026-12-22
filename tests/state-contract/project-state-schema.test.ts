import { Ajv2020 } from "ajv/dist/2020.js";
import { describe, expect, it } from "vitest";
import projectStateSchema from "../../schemas/project-state.v1.schema.json" with {
  type: "json",
};

const digest = `sha256:${"a".repeat(64)}`;
const otherDigest = `sha256:${"b".repeat(64)}`;

const project = {
  schema: "railguard/project/v1",
  targets: ["codex", "gemini"],
  projects: {
    "services/api": { inputs: { "verification-profile:go-quality": { test_packages: ["./cmd/..."] } } },
  },
  selections: [
    { ref: "skill:testing" },
    {
      ref: "verification-profile:go-quality",
      inputs: { test_packages: ["./...", "./internal/..."] },
    },
  ],
};

const lock = {
  schema: "railguard/lock/v1",
  desired_digest: digest,
  catalog: { revision: "release-0.1.0", digest },
  targets: [
    {
      id: "codex",
      adapter: { id: "codex", version: "0.1.0" },
      capabilities: ["project.skills"],
    },
  ],
  components: [
    {
      ref: "skill:testing",
      version: "0.1.0",
      digest,
      direct: true,
      causes: [],
    },
  ],
  directories: [
    {
      ownership_id: "directory.agents-skills-testing",
      path: ".agents/skills/testing",
      sources: ["skill:testing"],
    },
  ],
  artifacts: [
    {
      kind: "file",
      ownership_id: "codex.skill.testing",
      target: "codex",
      adapter: "codex",
      path: ".agents/skills/testing/SKILL.md",
      sources: ["skill:testing"],
      content_digest: digest,
      portable_mode: "regular",
    },
    {
      kind: "managed-section",
      ownership_id: "codex.skills.mapping",
      target: "codex",
      adapter: "codex",
      path: "AGENTS.md",
      section_id: "skills.mapping",
      placement: "append",
      marker_style: "markdown",
      sources: ["skill:testing"],
      content_digest: otherDigest,
    },
  ],
  local_effects: [],
};

describe("project state v1 schema", () => {
  const validate = new Ajv2020({ allErrors: true, strict: true }).compile(projectStateSchema);

  it.each([
    ["desired state", project],
    ["portable lock", lock],
  ])("accepts a representative %s envelope", (_name, value) => {
    expect(validate(value), JSON.stringify(validate.errors)).toBe(true);
  });

  it("restricts per-project inputs to relative roots and profile references", () => {
    const override = project.projects["services/api"];
    for (const root of [".", "services/api"]) expect(validate({ ...project, projects: { [root]: override } })).toBe(true);
    for (const root of ["/tmp", "a/../b", "a//b", "C:/project"]) {
      expect(validate({ ...project, projects: { [root]: override } })).toBe(false);
    }
    for (const inputs of [{ "skill:testing": { key: ["x"] } }, { "verification-profile:go-quality": {} }]) {
      expect(validate({ ...project, projects: { ".": { inputs } } })).toBe(false);
    }
  });

  it("rejects unknown project fields", () => {
    expect(validate({ ...project, installed: true })).toBe(false);
  });

  it("rejects absolute artifact paths", () => {
    const invalid = structuredClone(lock);
    invalid.artifacts[0]!.path = "/tmp/SKILL.md";

    expect(validate(invalid)).toBe(false);
  });

  it("rejects traversal artifact paths", () => {
    const invalid = structuredClone(lock);
    invalid.artifacts[0]!.path = ".agents/../outside/SKILL.md";

    expect(validate(invalid)).toBe(false);
  });
});
