import { parse } from "@babel/parser";
import type { ObjectExpression, ObjectProperty, Program } from "@babel/types";
import { suppressionFindings } from "./change-guard.js";

export const maxConfigBytes = 256 * 1024;

export function isVitestConfig(path: string): boolean {
  return /(?:^|\/)vitest\.config\.[cm]?[jt]s$/u.test(path);
}

/**
 * Compare syntax without evaluating the repository's code. A non-null result lists the
 * sibling imports whose resolution the caller must still verify in both snapshots.
 */
export function vitestEdit(path: string, before: string, after: string): readonly string[] | null {
  if (!isVitestConfig(path) || [before, after].some((text) => Buffer.byteLength(text) > maxConfigBytes || /[\0\uFFFD]/u.test(text))) return null;
  try {
    // Moving a next-line suppression can activate it without changing the comment text.
    if (suppressionFindings(path, after, "all").length > 0) return null;
    const read = (text: string) => parse(text, {
      sourceType: "module", plugins: path.endsWith("ts") ? ["typescript"] : [], createParenthesizedExpressions: true,
    });
    const left = read(before);
    const right = read(after);
    const imports = new Set<string>();
    for (const [index, next] of right.program.body.entries()) {
      const prior = left.program.body[index];
      if (prior?.type !== "ImportDeclaration" || next.type !== "ImportDeclaration") continue;
      const specifier = prior.source.value;
      if (specifier === next.source.value) continue;
      if (!/^\.\/[\w-]+(?:\.[\w-]+)*$/u.test(specifier)
        || /\.(?:[cm]?[jt]sx?|json|node)$/iu.test(specifier) || !next.source.value.startsWith(specifier)
        || !/^\.[cm]?[jt]s$/u.test(next.source.value.slice(specifier.length))) return null;
      imports.add(next.source.value.slice(2));
      next.source.value = specifier;
    }
    const thresholds = coverageThresholds(left.program);
    const updated = coverageThresholds(right.program);
    for (const key of ["lines", "branches", "statements", "functions"]) {
      const old = thresholds?.get(key);
      const next = updated?.get(key);
      if (old?.type === "NumericLiteral" && next?.type === "NumericLiteral"
        && old.value >= 0 && next.value > old.value && next.value <= 100) {
        next.value = old.value;
        next.extra = old.extra ?? {};
      }
    }
    // Keep comments, directives, property order and literals. Parsing first preserves the
    // semantics of line breaks (including automatic semicolon insertion).
    const syntax = (tree: typeof left) => JSON.stringify(tree, function (key, value: unknown) {
      if (key === "loc" || key === "start" || key === "end") return undefined;
      if (key === "extra" && (this.type === "StringLiteral" || this.extra.trailingComma !== undefined)) return undefined;
      return value;
    });
    return syntax(left) === syntax(right) ? [...imports] : null;
  } catch {
    return null;
  }
}

function coverageThresholds(program: Program) {
  const statement = program.body.find((node) => node.type === "ExportDefaultDeclaration");
  if (!statement) return null;
  const config = statement.declaration;
  let object = config.type === "ObjectExpression" ? config : undefined;
  if (config.type === "CallExpression" && config.callee.type === "Identifier" && config.callee.name === "defineConfig"
    && config.arguments.length === 1 && config.arguments[0]?.type === "ObjectExpression"
    && program.body.some((node) => node.type === "ImportDeclaration" && node.source.value === "vitest/config"
      && node.importKind !== "type" && node.specifiers.some((item) => item.type === "ImportSpecifier"
        && item.importKind !== "type" && item.imported.type === "Identifier" && item.imported.name === "defineConfig"
        && item.local.name === "defineConfig"))) {
    object = config.arguments[0];
  }
  let fields = literalFields(object);
  for (const key of ["test", "coverage", "thresholds"]) {
    const child = fields?.get(key);
    fields = literalFields(child?.type === "ObjectExpression" ? child : undefined);
  }
  return fields;
}

function literalFields(object: ObjectExpression | undefined) {
  if (!object) return null;
  const fields = new Map<string, ObjectProperty["value"]>();
  for (const field of object.properties) {
    if (field.type !== "ObjectProperty" || field.computed) return null;
    const name = field.key.type === "Identifier" ? field.key.name : field.key.type === "StringLiteral" ? field.key.value : null;
    if (!name || fields.has(name)) return null;
    fields.set(name, field.value);
  }
  return fields;
}

/** Also check the stem itself: an exact file or a directory can take precedence. */
export function importCandidates(target: string): string[] {
  const stem = target.slice(0, target.lastIndexOf("."));
  const suffixes = ["", ".js", ".mjs", ".cjs", ".ts", ".mts", ".cts", ".jsx", ".tsx", ".json", ".node"];
  return suffixes.map((suffix) => stem + suffix);
}

/** Require the exact spelling and a regular file, with no alternatives even on case-insensitive hosts. */
export function uniqueImports(targets: readonly string[], entries: ReadonlyMap<string, boolean>): boolean {
  const names = new Map<string, number>();
  for (const name of entries.keys()) {
    const lower = name.toLowerCase();
    names.set(lower, (names.get(lower) ?? 0) + 1);
  }
  return targets.every((target) => entries.get(target) && importCandidates(target).every((candidate) =>
    (names.get(candidate.toLowerCase()) ?? 0) === (candidate === target ? 1 : 0)));
}
