import type { ExecutableProbe, HarnessAdapter } from "../../domain/harness/model.js";
import { harnessTargetId } from "../../domain/shared/types.js";
import { inspectHarness } from "./shared/harness-inspection.js";

export function portableHarnessAdapters(probe: ExecutableProbe): HarnessAdapter[] {
  return Object.entries({
    "claude-code": "claude",
    codex: "codex",
    cursor: "cursor",
    gemini: "gemini",
    opencode: "opencode",
    vscode: "code",
  }).map(([name, command]): HarnessAdapter => {
    const id = harnessTargetId(name);
    return {
      id,
      inspect: (snapshot) => inspectHarness({
        target: id,
        command,
        probe,
        snapshot,
        surfaces: [
          { role: "instructions", path: "AGENTS.md", expected: "file" },
          { role: "skills", path: name === "claude-code" ? ".claude/skills" : ".agents/skills", expected: "directory" },
        ],
      }),
    };
  });
}
