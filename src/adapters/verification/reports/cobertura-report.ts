import { existsSync } from "node:fs";
import { resolve } from "node:path";
import type { LineCoverage } from "../../../domain/verification/coverage.js";
import { unitRelativePath } from "./report-paths.js";
import { children, parseXmlReport, text } from "./xml-report.js";

/**
 * Reads a Cobertura XML report, which coverage.py, Vitest, cargo-llvm-cov and GitLab's coverage view
 * share. A class's `filename` is relative to one of the report's `source` directories: with several,
 * the first where the file exists. Files outside the unit are left out.
 */
export function readCoberturaReport(xml: string, unitDir: string, exists = existsSync): LineCoverage {
  const root = parseXmlReport("Cobertura", xml, ["source", "package", "class", "line"]).coverage;
  const sources = children(children(root, "sources")[0], "source")
    .map((source) => text(source, "#text")?.trim() ?? "")
    .filter((source) => source !== "");
  const files = new Map<string, Map<number, number>>();
  for (const pkg of children(children(root, "packages")[0], "package")) {
    for (const cls of children(children(pkg, "classes")[0], "class")) {
      const filename = text(cls, "filename");
      if (filename === undefined) continue;
      const candidates = sources.length === 0 ? [resolve(unitDir, filename)] : sources.map((source) => resolve(unitDir, source, filename));
      const located = candidates.length === 1 ? candidates[0]! : (candidates.find((candidate) => exists(candidate)) ?? candidates[0]!);
      const path = unitRelativePath(located, unitDir);
      if (path === null) continue;
      const lines = files.get(path) ?? new Map<number, number>();
      files.set(path, lines);
      for (const line of children(children(cls, "lines")[0], "line")) {
        const number = Number(text(line, "number"));
        const hits = Number(text(line, "hits"));
        if (!Number.isInteger(number) || !Number.isFinite(hits)) continue;
        lines.set(number, Math.max(lines.get(number) ?? 0, hits));
      }
    }
  }
  return files;
}
