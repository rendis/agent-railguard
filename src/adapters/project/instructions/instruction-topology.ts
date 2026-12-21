import type { RepositorySnapshot } from "../../../domain/repository/model.js";
import { relativePosixPath, type Diagnostic } from "../../../domain/shared/types.js";

export const instructionPath = relativePosixPath("AGENTS.md");

export function instructionDiagnostics(snapshot: RepositorySnapshot): Diagnostic[] {
  const entry = snapshot.entries.find(({ path }) => path === instructionPath);
  if (entry === undefined || entry.kind === "file") return [];
  return [{
    code: "project.instructions.topology-unsafe",
    severity: "blocked",
    phase: "harness",
    subjects: [],
    location: { path: instructionPath },
    message: "Railguard cannot safely write AGENTS.md.",
    evidence: [`kind:${entry.kind}`],
    impact: "Project instructions cannot be installed.",
    action: "Use a regular file for AGENTS.md.",
  }];
}
