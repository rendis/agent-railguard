import { isAbsolute, posix, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

/** A tool's report could not be read: it is missing, malformed or not the format it claims. */
export class UnreadableReportError extends Error {
  public constructor(format: string, reason: string) {
    super(`Unreadable ${format} report: ${reason}`);
    this.name = "UnreadableReportError";
  }
}

/**
 * The unit-relative POSIX path of a file a report names, or `null` when it lies outside the unit.
 * Reports name files as paths relative to where the tool ran (the unit root), absolute paths or
 * `file:` URIs.
 */
function unitRelativePath(name: string, unitDir: string): string | null {
  const absolute = name.startsWith("file:") ? fileURLToPath(name) : resolve(unitDir, name);
  const path = relative(unitDir, absolute);
  if (path === "" || path === ".." || path.startsWith(`..${sep}`) || isAbsolute(path)) return null;
  return path.split(sep).join(posix.sep);
}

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
  if (typeof report?.schemaVersion !== "string" || !report.schemaVersion ||
      typeof report.files !== "object" || report.files === null || Array.isArray(report.files)) {
    throw new UnreadableReportError("mutation-testing-elements", "no schemaVersion or files");
  }
  const survivors: SurvivingMutant[] = [];
  for (const [name, file] of Object.entries(report.files)) {
    if (!name || !Array.isArray(file?.mutants)) {
      throw new UnreadableReportError("mutation-testing-elements", "expected a file name and mutants array");
    }
    const path = unitRelativePath(name, unitDir);
    if (path === null) continue;
    for (const mutant of file.mutants) {
      if (mutant?.status === "Pending") {
        throw new UnreadableReportError("mutation-testing-elements", "mutation run is still pending");
      }
      if (!["Killed", "Survived", "NoCoverage", "Timeout", "CompileError", "RuntimeError", "Ignored"].includes(mutant?.status ?? "")) {
        throw new UnreadableReportError("mutation-testing-elements", "missing or unknown mutant status");
      }
      if (mutant.status !== "Survived" && mutant.status !== "NoCoverage") continue;
      const line = mutant.location?.start?.line;
      if (line === undefined || !Number.isSafeInteger(line) || line < 1) {
        throw new UnreadableReportError("mutation-testing-elements", "a surviving mutant needs a positive start line");
      }
      survivors.push({
        path,
        line,
        mutator: mutant.mutatorName ?? "unknown",
        status: mutant.status,
        ...(mutant.replacement === undefined ? {} : { replacement: mutant.replacement }),
      });
    }
  }
  return survivors.sort((left, right) => left.path.localeCompare(right.path) || left.line - right.line);
}
