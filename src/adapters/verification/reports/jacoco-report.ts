import { posix } from "node:path";
import type { LineCoverage } from "../../../domain/verification/coverage.js";
import { UnreadableReportError } from "./report-paths.js";
import { children, parseXmlReport, text } from "./xml-report.js";

/**
 * Reads a JaCoCo XML report (`jacoco:report`), the coverage format of the JVM. A source file is
 * named by its package directory and file name, so `sourceRoot` (such as `src/main/java`) places
 * it in the unit. A line with covered instructions (`ci`) ran.
 */
export function readJacocoReport(xml: string, sourceRoot: string): LineCoverage {
  const root = parseXmlReport("JaCoCo", xml, ["group", "package", "sourcefile", "line"]).report;
  if (root === undefined) throw new UnreadableReportError("JaCoCo", "no report element");
  const files = new Map<string, Map<number, number>>();
  const visit = (node: unknown) => {
    for (const group of children(node, "group")) visit(group);
    for (const pkg of children(node, "package")) {
      const dir = text(pkg, "name") ?? "";
      for (const source of children(pkg, "sourcefile")) {
        const name = text(source, "name");
        if (name === undefined) continue;
        const path = posix.normalize(posix.join(sourceRoot, dir, name));
        const lines = files.get(path) ?? new Map<number, number>();
        files.set(path, lines);
        for (const line of children(source, "line")) {
          const number = Number(text(line, "nr"));
          const covered = Number(text(line, "ci"));
          if (!Number.isInteger(number) || !Number.isFinite(covered)) continue;
          lines.set(number, Math.max(lines.get(number) ?? 0, covered));
        }
      }
    }
  };
  visit(root);
  return files;
}
