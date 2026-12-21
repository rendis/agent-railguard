import { describe, expect, it } from "vitest";
import { portableHarnessAdapters } from "../../src/adapters/harness/portable-adapters.js";
import { NodeRepositoryInventory } from "../../src/adapters/platform/repository-inventory/node-repository-inventory.js";
import { createTempRepository } from "../helpers/temp-repository.js";

describe("portable harnesses", () => {
  it("only inspects AGENTS.md and the relevant skill root", async () => {
    const repository = await createTempRepository({
      "AGENTS.md": "# Existing instructions",
      ".codex/config.toml/foreign": "ignored",
      ".claude/settings.json/user": "ignored",
      ".agents/skills/local/SKILL.md": "# Local",
    });
    try {
      const snapshot = await new NodeRepositoryInventory().snapshot(repository.root);
      const adapters = portableHarnessAdapters({
        async probe(command) {
          return { detected: true, path: command, version: "1", diagnostics: [] };
        },
      });
      expect(adapters.map((adapter) => adapter.id)).toEqual(["claude-code", "codex", "cursor", "gemini", "opencode", "vscode"]);
      for (const adapter of adapters) {
        const inspection = await adapter.inspect(snapshot);
        expect(inspection.capabilities).toEqual(["project.instructions", "project.skills"]);
        expect(inspection.diagnostics).toEqual([]);
        expect(inspection.surfaces).toEqual([
          { role: "instructions", path: "AGENTS.md", kind: "file" },
          adapter.id === "claude-code"
            ? { role: "skills", path: ".claude/skills", kind: "absent" }
            : { role: "skills", path: ".agents/skills", kind: "directory" },
        ]);
      }
    } finally {
      await repository.cleanup();
    }
  });
});
