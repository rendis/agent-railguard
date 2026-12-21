import { symlink } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { NodeRepositoryInventory } from "../../src/adapters/platform/repository-inventory/node-repository-inventory.js";
import { instructionDiagnostics } from "../../src/adapters/project/instructions/instruction-topology.js";
import { createTempRepository } from "../helpers/temp-repository.js";

describe("instruction topology", () => {
  it.each(["CLAUDE.md", "missing.md", "../outside"])("blocks AGENTS.md pointing at %s", async (target) => {
    const repository = await createTempRepository({ "CLAUDE.md": "# User\n" });
    try {
      await symlink(target, join(repository.root, "AGENTS.md"));
      const snapshot = await new NodeRepositoryInventory().snapshot(repository.root);
      expect(instructionDiagnostics(snapshot)).toMatchObject([
        { code: "project.instructions.topology-unsafe", severity: "blocked" },
      ]);
    } finally {
      await repository.cleanup();
    }
  });

  it("ignores CLAUDE.md even if the link is broken", async () => {
    const repository = await createTempRepository({});
    try {
      await symlink("missing", join(repository.root, "CLAUDE.md"));
      const snapshot = await new NodeRepositoryInventory().snapshot(repository.root);
      expect(instructionDiagnostics(snapshot)).toEqual([]);
    } finally {
      await repository.cleanup();
    }
  });
});
