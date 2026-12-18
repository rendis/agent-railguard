import type { LineCoverage } from "../../../domain/verification/coverage.js";
import { unitRelativePath } from "./report-paths.js";

/**
 * Reads an LCOV tracefile (`SF`, `DA`, `end_of_record`), which Vitest, Jest, coverage.py and
 * cargo-llvm-cov write. Files outside the unit are left out; records repeated for a file merge, a
 * line counting as run when any record ran it.
 */
export function readLcovReport(tracefile: string, unitDir: string): LineCoverage {
  const files = new Map<string, Map<number, number>>();
  let current: Map<number, number> | null = null;
  for (const raw of tracefile.split("\n")) {
    const line = raw.trim();
    if (line.startsWith("SF:")) {
      const path = unitRelativePath(line.slice(3), unitDir);
      current = path === null ? null : (files.get(path) ?? new Map<number, number>());
      if (path !== null && current !== null) files.set(path, current);
    } else if (line === "end_of_record") {
      current = null;
    } else if (line.startsWith("DA:") && current !== null) {
      const [number, hits] = line.slice(3).split(",");
      const lineNumber = Number(number);
      const count = Number(hits);
      if (!Number.isInteger(lineNumber) || !Number.isFinite(count)) continue;
      current.set(lineNumber, Math.max(current.get(lineNumber) ?? 0, count));
    }
  }
  return files;
}
