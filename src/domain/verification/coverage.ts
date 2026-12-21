import { isLineChanged, type ChangedLines, type CheckParams, type FullCheckRequest } from "./checks.js";

/**
 * Line coverage of a unit, whatever tool measured it: for each unit-relative POSIX path, the
 * executable lines and how many times they ran. A line absent from a file has no statement.
 */
export type LineCoverage = ReadonlyMap<string, ReadonlyMap<number, number>>;

export interface CoverageTally {
  readonly covered: number;
  readonly total: number;
}

/**
 * Coverage of changed lines that hold statements, among the files `include` accepts. Returns the
 * uncovered lines per file for diagnostics.
 */
export function changedLineCoverage(
  coverage: LineCoverage,
  changed: ReadonlyMap<string, ChangedLines>,
  include: (file: string) => boolean,
): CoverageTally & { readonly uncovered: ReadonlyMap<string, readonly number[]> } {
  let covered = 0;
  let total = 0;
  const uncovered = new Map<string, number[]>();
  for (const [file, lines] of [...coverage].sort(([left], [right]) => left.localeCompare(right))) {
    const fileChanges = changed.get(file);
    if (fileChanges === undefined || !include(file)) continue;
    for (const [line, hits] of [...lines].sort(([left], [right]) => left - right)) {
      if (!isLineChanged(fileChanges, line)) continue;
      total += 1;
      if (hits > 0) {
        covered += 1;
      } else {
        const missing = uncovered.get(file) ?? [];
        missing.push(line);
        uncovered.set(file, missing);
      }
    }
  }
  return { covered, total, uncovered };
}

/** The finding when a tally with statements falls below `minimum` percent; none otherwise. */
export function belowThreshold(label: string, tally: CoverageTally, minimum: number): string[] {
  if (tally.total === 0) return [];
  return tally.covered * 100 < tally.total * minimum
    ? [`${label}: ${coveragePercent(tally)} is below the required ${minimum}%`]
    : [];
}

export function coveragePercent(tally: CoverageTally): string {
  if (tally.total === 0) return "n/a";
  return `${((tally.covered * 100) / tally.total).toFixed(1)}% (${tally.covered}/${tally.total})`;
}

/** Renders `[3, 4, 5, 9]` as `3-5, 9`. */
export function lineRanges(lines: readonly number[]): string {
  const ranges: string[] = [];
  let start: number | undefined;
  let previous: number | undefined;
  for (const line of lines) {
    if (start !== undefined && previous !== undefined && line === previous + 1) {
      previous = line;
      continue;
    }
    if (start !== undefined) ranges.push(start === previous ? `${start}` : `${start}-${previous}`);
    start = line;
    previous = line;
  }
  if (start !== undefined) ranges.push(start === previous ? `${start}` : `${start}-${previous}`);
  return ranges.join(", ");
}

/** Profile inputs are single decimal percentages, validated by the catalog. */
export function coverageLimits({ inputs, params }: FullCheckRequest) {
  const branch = inputs.branch_min?.[0] ?? "disabled";
  return {
    core: Number(inputs.core_min?.[0] ?? params.core_min ?? 100),
    other: Number(inputs.other_min?.[0] ?? params.changed_min ?? 80),
    branch: branch === "disabled" ? null : Number(branch),
  };
}

/**
 * The changed files that `pattern` (a regular expression over unit paths) calls sources, leaving
 * out a file whose change only deleted lines: no line of it is left to cover or mutate.
 */
export function changedSources(
  changed: ReadonlyMap<string, ChangedLines>,
  pattern: CheckParams[string] | undefined,
  exclude: readonly string[] = [],
): ReadonlyMap<string, ChangedLines> {
  const matcher = typeof pattern === "string" ? new RegExp(pattern, "u") : undefined;
  return new Map([...changed].filter(([file, lines]) =>
    (lines === "all" || lines.size > 0) && (matcher?.test(file) ?? true) &&
    !exclude.some((path) => path !== "none" && (file === path || file.startsWith(`${path}/`))),
  ));
}
