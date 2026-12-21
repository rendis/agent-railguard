import { findingPolicy, compileGlobs, textLineCount } from "../../domain/verification/change-guard.js";
import type { ChangeSetReader, CheckOutcome, CheckProvider, CheckRequest, FullCheck } from "../../domain/verification/checks.js";

const project = ".railguard/project.yaml";
const scripts = [".railguard/verify.sh", ".railguard/hooks/pre-commit", ".railguard/hooks/pre-push"];

export class ChangeCheckProvider implements CheckProvider {
  public readonly kinds = ["change-integrity", "change-size"] as const;

  public constructor(private readonly changeSets: ChangeSetReader) {}

  public full(): FullCheck {
    return { kind: "skipped", reason: "Judges a change; run with --changed" };
  }

  public async run(kind: string, request: CheckRequest): Promise<CheckOutcome> {
    const { changes, inputs } = request;
    const policy = findingPolicy(inputs.finding_policy ?? []);
    if (!policy) return { status: "unavailable", summary: "Invalid or duplicate finding_policy entry", details: [] };
    if (kind === "change-size") return this.#size(request, policy[kind]);
    if (kind !== "change-integrity") return { status: "unavailable", summary: `Unknown change check kind ${kind}`, details: [] };

    const blocking: string[] = [];
    const warnings: string[] = [];
    const report = (rule: "test-deleted" | "protected-config", message: string) => {
      if (policy[rule] === "block") blocking.push(`${message} (${rule})`);
      if (policy[rule] === "warn") warnings.push(`Warning: ${message} (${rule})`);
    };
    const protectedPath = compileGlobs(inputs.protected_paths ?? []);
    const isTestFile = compileGlobs(inputs.test_paths ?? []);
    const protectedChanges = [...new Set([...changes.files.keys(), ...changes.deleted])].filter(protectedPath);
    if (protectedChanges.length && policy["protected-config"] !== "off") {
      const installation = await this.#initialFiles(request);
      for (const path of protectedChanges) {
        if (!installation.has(path)) report("protected-config", `${path}: protected path changed`);
      }
    }
    for (const path of changes.deleted) {
      if (isTestFile(path)) report("test-deleted", `${path}: test file deleted`);
    }
    return {
      status: blocking.length ? "failed" : "passed",
      summary: `${blocking.length} blocking change(s), ${warnings.length} warning(s)`,
      details: [...blocking, ...warnings],
    };
  }

  /** Only new files of the initial installation may bootstrap their own protection. */
  async #initialFiles({ changes, repositoryRoot }: CheckRequest): Promise<Set<string>> {
    const files = new Set<string>();
    const added = async (path: string) => {
      const lines = changes.files.get(path);
      if (!lines || (lines !== "all" && !lines.size) || changes.deleted.includes(path) || changes.renamed?.has(path)) return false;
      return changes.base === null || await this.changeSets.show(repositoryRoot, changes.base, path) === null;
    };
    if (await added(project)) {
      files.add(project);
      for (const path of scripts) if (await added(path)) files.add(path);
    }
    return files;
  }

  async #size({ inputs, changes, repositoryRoot }: CheckRequest, level: "off" | "warn" | "block"): Promise<CheckOutcome> {
    if (level === "off") return { status: "skipped", summary: "change-size is off", details: [] };
    const limit = Number(inputs.max_changed_lines?.[0] ?? 400);
    const excluded = compileGlobs([
      ...(inputs.test_paths ?? []),
      ...(inputs.size_excluded_paths ?? []),
      ...(inputs.size_excluded_data ?? []).filter((glob) => glob !== "none"),
    ]);
    const counted: { path: string; lines: number }[] = [];
    for (const [path, lines] of changes.files) {
      if (changes.renamed?.has(path) || excluded(path)) continue;
      if (lines !== "all") {
        if (lines.size) counted.push({ path, lines: lines.size });
        continue;
      }
      const content = await this.changeSets.content(repositoryRoot, path, changes.staged).catch(() => null);
      if (content === null) return { status: "unavailable", summary: `Cannot read changed file ${path}`, details: [] };
      const count = textLineCount(content);
      if (count) counted.push({ path, lines: count });
    }
    const total = counted.reduce((sum, file) => sum + file.lines, 0);
    if (total <= limit) return { status: "passed", summary: `${total} changed line(s) outside tests, within ${limit}`, details: [] };
    return {
      status: level === "block" ? "failed" : "passed",
      summary: `${level === "warn" ? "Warning: " : ""}${total} changed line(s) outside tests exceed the reviewable limit of ${limit}`,
      details: [
        ...counted.sort((left, right) => right.lines - left.lines).slice(0, 10).map((file) => `${file.path}: ${file.lines}`),
        "Split the change into smaller deliveries.",
      ],
    };
  }
}
