import { maxConfigBytes } from "./change-guard.js";
import { isMap, isScalar, isSeq } from "yaml";
import { safeYamlDocument } from "../../shared/safe-yaml.js";

export const projectPath = ".railguard/project.yaml";

export function isLimitConfig(path: string): boolean {
  return path === projectPath || /(?:^|\/)\.golangci\.ya?ml$/u.test(path);
}

interface Limit {
  readonly name: string;
  readonly value: number;
  readonly start: number;
  readonly end: number;
}

/** Keep the source ranges so a verified edit cannot also rewrite unrelated YAML. */
function limits(path: string, source: string): Limit[] | null {
  if (!isLimitConfig(path) || Buffer.byteLength(source) > maxConfigBytes || /[\0\uFFFD]/u.test(source)) return null;
  const { document, errors } = safeYamlDocument(source);
  if (errors.length || document.warnings.length || !isMap(document.contents)) return null;
  const found: Limit[] = [];
  function read(name: string, node: unknown): boolean {
    if (!isScalar(node) || !node.range) return false;
    const [start, end] = node.range;
    const literal = source.slice(start, end);
    if (path === projectPath ? !/^(["'])[1-9]\d{0,5}\1$/u.test(literal) : !/^[1-9]\d{0,8}$/u.test(literal)) return false;
    found.push({ name, value: Number(node.value), start, end });
    return true;
  }
  if (path === projectPath) {
    const selections = document.get("selections", true);
    if (document.get("schema") !== "railguard/project/v1" || !isSeq(selections)) return null;
    for (const item of selections.items) {
      if (!isMap(item) || item.get("ref") !== "verification-profile:change-guard") continue;
      const budget = item.getIn(["inputs", "max_changed_lines"], true);
      if (item.has("disabled") || !isSeq(budget) || budget.items.length !== 1 || !read("lines", budget.items[0])) return null;
    }
    return found.length === 1 ? found : null;
  }
  if (document.get("version") !== "2") return null;
  for (const [name, key] of [["cyclop", "max-complexity"], ["gocognit", "min-complexity"]] as const) {
    const node = document.getIn(["linters", "settings", name, key], true);
    if (node !== undefined && !read(name, node)) return null;
  }
  return found;
}

function inRange(name: string, value: number, ranges: readonly string[]): boolean {
  const rules = ranges.filter((rule) => rule.startsWith(name + "="));
  if (rules.length !== 1) return false;
  const match = /^(?:cyclop|gocognit)=([1-9]\d{0,2})\.\.([1-9]\d{0,2})$/u.exec(rules[0] ?? "");
  return !!match && Number(match[1]) <= value && value <= Number(match[2]);
}

/** Only a literal threshold can change. The provider supplies ranges from the trusted base. */
export function verifiedLimitEdit(path: string, before: string, after: string, ranges: readonly string[]): boolean {
  if (before === after) return false;
  const from = limits(path, before);
  const to = limits(path, after);
  if (!from || !to || from.length !== to.length) return false;
  let expected = before;
  for (const previous of from.sort((a, b) => b.start - a.start)) {
    const next = to.find((limit) => limit.name === previous.name);
    if (!next) return false;
    if (next.value > previous.value && (path === projectPath || !inRange(next.name, next.value, ranges))) return false;
    const literal = before.slice(previous.start, previous.end).replace(/\d+/u, String(next.value));
    expected = expected.slice(0, previous.start) + literal + expected.slice(previous.end);
  }
  return expected === after;
}

export function projectLineLimit(source: string): number | undefined {
  return limits(projectPath, source)?.[0]?.value;
}
