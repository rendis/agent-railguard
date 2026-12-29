import { posix } from "node:path";
import { isLineChanged, type ChangedLines } from "../../../domain/verification/checks.js";

export interface LintIssue {
  readonly linter: string;
  readonly text: string;
  /** Relative to the module, with forward slashes. */
  readonly file: string;
  readonly line: number;
  readonly column: number;
}

/** Null when it is not a golangci-lint JSON report. `locate` makes a reported path relative to the module. */
export async function parseLintReport(report: string, locate: (file: string) => Promise<string>): Promise<readonly LintIssue[] | null> {
  try {
    const { Issues } = JSON.parse(report) as { Issues: unknown };
    if (Issues === null) return [];
    if (!Array.isArray(Issues)) return null;
    const issues: LintIssue[] = [];
    for (const issue of Issues as { FromLinter: unknown; Text: unknown; Pos?: { Filename: unknown; Line: unknown; Column: unknown } }[]) {
      const { FromLinter: linter, Text: text, Pos: position } = issue;
      if (typeof linter !== "string" || typeof text !== "string" || typeof position?.Filename !== "string") return null;
      issues.push({
        linter, text, file: await locate(position.Filename), line: Number(position.Line) || 0, column: Number(position.Column) || 0,
      });
    }
    return issues;
  } catch {
    return null;
  }
}

/** Code that does not compile hides the other findings, so it is never old. */
export function isCompileError({ linter }: LintIssue): boolean {
  return linter === "typecheck";
}

/**
 * Splits the findings into those a changed line explains and those elsewhere in a changed package.
 * A linter reports a function's complexity where the function starts and unused code where it is
 * declared, so a change can cause a finding on a line it does not touch.
 */
export function classifyLint(
  issues: readonly LintIssue[], changed: ReadonlyMap<string, ChangedLines>, deleted: readonly string[],
): { readonly introduced: readonly LintIssue[]; readonly elsewhere: readonly LintIssue[] } {
  const packages = new Set([...changed.keys(), ...deleted].filter((file) => file.endsWith(".go")).map((file) => posix.dirname(file)));
  const introduced: LintIssue[] = [];
  const elsewhere: LintIssue[] = [];
  for (const issue of issues) {
    if (isCompileError(issue) || isLineChanged(changed.get(issue.file), issue.line)) introduced.push(issue);
    else if (packages.has(posix.dirname(issue.file))) elsewhere.push(issue);
  }
  return { introduced, elsewhere };
}

/** The findings that the base does not have. Of equal ones, those in a changed file count as the new ones. */
export function newLintIssues(
  current: readonly LintIssue[], base: readonly LintIssue[], changed: ReadonlyMap<string, ChangedLines>,
): readonly LintIssue[] {
  const known = new Map<string, number>();
  for (const issue of base) known.set(identity(issue), (known.get(identity(issue)) ?? 0) + 1);
  return [...current].sort((left, right) => Number(changed.has(left.file)) - Number(changed.has(right.file))).filter((issue) => {
    const left = known.get(identity(issue)) ?? 0;
    known.set(identity(issue), left - 1);
    return left <= 0;
  });
}

/** Lines and measurements move with any edit, and code moves between the files of a package. */
function identity({ linter, text, file }: LintIssue): string {
  return JSON.stringify([posix.dirname(file), linter, text.replace(/\b\d+\b/gu, "#")]);
}
