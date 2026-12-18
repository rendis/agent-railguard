import type { LineCoverage } from "../../../domain/verification/coverage.js";

export interface CoverBlock {
  /** Unit-relative POSIX path of the source file. */
  readonly file: string;
  readonly startLine: number;
  readonly startColumn: number;
  readonly endLine: number;
  readonly statements: number;
  readonly count: number;
}

/**
 * Parses a `go test -coverprofile` file. Blocks repeated by several test binaries are merged so a
 * block counts as covered when any run executed it.
 */
export function parseCoverProfile(profile: string, modulePath: string): readonly CoverBlock[] {
  const blocks = new Map<string, CoverBlock>();
  for (const line of profile.split("\n")) {
    const match = /^(.+):(\d+)\.(\d+),(\d+)\.\d+ (\d+) (\d+)$/.exec(line.trim());
    if (match === null) continue;
    const [, importFile, start, startColumn, end, statements, count] = match;
    const file = unitRelative(importFile!, modulePath);
    const key = `${file}:${start}.${startColumn}:${end}:${statements}`;
    const previous = blocks.get(key);
    blocks.set(key, {
      file,
      startLine: Number(start),
      startColumn: Number(startColumn),
      endLine: Number(end),
      statements: Number(statements),
      count: Math.max(previous?.count ?? 0, Number(count)),
    });
  }
  return [...blocks.values()];
}

/**
 * The executable lines of the blocks and how many times they ran: a line spanned by several blocks
 * counts as run when any of them ran. Blocks without statements hold no executable line.
 */
export function coverProfileLines(blocks: readonly CoverBlock[]): LineCoverage {
  const files = new Map<string, Map<number, number>>();
  for (const block of blocks) {
    if (block.statements === 0) continue;
    const lines = files.get(block.file) ?? new Map<number, number>();
    files.set(block.file, lines);
    for (let line = block.startLine; line <= block.endLine; line += 1) {
      lines.set(line, Math.max(lines.get(line) ?? 0, block.count));
    }
  }
  return files;
}

const generatedMarker = /^\/\/ Code generated .* DO NOT EDIT\.$/;

/**
 * Whether a Go source carries the standard generated-code marker (https://go.dev/s/generatedcode):
 * a line `// Code generated … DO NOT EDIT.` among the comments before the package clause.
 */
export function isGeneratedGoSource(source: string): boolean {
  let inBlockComment = false;
  for (const raw of source.split("\n")) {
    const line = raw.replace(/\r$/, "");
    const trimmed = line.trim();
    // Like go/ast.IsGenerated, a marker line inside a block comment counts too.
    if (generatedMarker.test(line)) return true;
    if (inBlockComment) {
      inBlockComment = !trimmed.includes("*/");
      continue;
    }
    if (trimmed === "" || trimmed.startsWith("//")) continue;
    if (trimmed.startsWith("/*")) {
      inBlockComment = !trimmed.slice(2).includes("*/");
      continue;
    }
    return false;
  }
  return false;
}

function unitRelative(importFile: string, modulePath: string): string {
  return importFile.startsWith(`${modulePath}/`) ? importFile.slice(modulePath.length + 1) : importFile;
}
