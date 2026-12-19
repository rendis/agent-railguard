import { UnreadableReportError, unitRelativePath } from "./report-paths.js";

/** A mutant a mutation run left alive: one the tests did not kill, or that no test ran. */
export interface SurvivingMutant {
  readonly path: string;
  readonly line: number;
  readonly mutator: string;
  readonly status: "Survived" | "NoCoverage";
  readonly replacement?: string;
}

interface ElementsReport {
  schemaVersion?: string;
  files?: Record<string, { mutants?: Array<{ status?: string; mutatorName?: string; replacement?: string; location?: { start?: { line?: number } } }> }>;
}

/**
 * Reads a mutation-testing-elements report, the JSON schema StrykerJS, Stryker.NET and Stryker4s
 * write, and returns its surviving mutants in the unit. Lines are one-based, as in the schema.
 */
export function readMutationReport(json: string, unitDir: string): SurvivingMutant[] {
  let report: ElementsReport;
  try {
    report = JSON.parse(json) as ElementsReport;
  } catch (error) {
    throw new UnreadableReportError("mutation-testing-elements", error instanceof Error ? error.message : String(error));
  }
  if (typeof report.schemaVersion !== "string" || typeof report.files !== "object" || report.files === null) {
    throw new UnreadableReportError("mutation-testing-elements", "no schemaVersion or files");
  }
  const survivors: SurvivingMutant[] = [];
  for (const [name, file] of Object.entries(report.files)) {
    const path = unitRelativePath(name, unitDir);
    if (path === null) continue;
    for (const mutant of file.mutants ?? []) {
      if (mutant.status !== "Survived" && mutant.status !== "NoCoverage") continue;
      survivors.push({
        path,
        line: mutant.location?.start?.line ?? 0,
        mutator: mutant.mutatorName ?? "unknown",
        status: mutant.status,
        ...(mutant.replacement === undefined ? {} : { replacement: mutant.replacement }),
      });
    }
  }
  return survivors.sort((left, right) => left.path.localeCompare(right.path) || left.line - right.line);
}
