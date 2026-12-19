import { accessSync, constants, existsSync, statSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, relative, resolve, sep } from "node:path";
import {
  changedFilesInUnit,
  deletedFilesInUnit,
  isLineChanged,
  type ChangedLines,
  type CheckOutcome,
  type CheckProvider,
  type CheckRequest,
  type FullCheck,
  type FullCheckRequest,
  type ProcessResult,
  type ProcessRunner,
} from "../../domain/verification/checks.js";
import {
  belowThreshold,
  changedLineCoverage,
  coveragePercent,
  lineRanges,
  type LineCoverage,
} from "../../domain/verification/coverage.js";
import { endToEndOutcome, type TestRun } from "../../domain/verification/test-run.js";
import { scriptExit, shellQuote } from "../../domain/verification/verify-script.js";
import { posixShell } from "../platform/process/posix-shell.js";
import { readCoberturaReport } from "./reports/cobertura-report.js";
import { readJacocoReport } from "./reports/jacoco-report.js";
import { readJunitReport } from "./reports/junit-report.js";
import { readLcovReport } from "./reports/lcov-report.js";
import { readMutationReport } from "./reports/mutation-report.js";
import { readPitReport } from "./reports/pit-report.js";
import { UnreadableReportError } from "./reports/report-paths.js";

const minute = 60_000;
/** The status a POSIX shell returns when it cannot find the command. */
const commandNotFound = 127;

type Kind = "command" | "command-coverage" | "command-e2e" | "command-mutation";

/**
 * Runs a stack's own tools and judges them, so a stack needs catalog data instead of code
 * (D-044). Every kind takes the command from the profile input that `params.input` names
 * (`disabled` turns the check off) and searches `params.tool_dir`, such as `node_modules/.bin`,
 * from the unit up to the repository root, nearest first. A command the shell cannot find means
 * the tool is not installed: the check could not run, which is never a pass. A tool that another
 * command dispatches to, such as a Cargo plugin, is probed first by the command in
 * `params.requires` (`cargo mutants --version`), which finds it where the dispatcher does, so its
 * absence reads the same way.
 *
 * - `command`: the tool's exit status decides.
 * - `command-coverage`: the command writes a coverage report (`params.format` `lcov`,
 *   `cobertura` or `jacoco`), judged by the common changed-line rule.
 * - `command-e2e`: the command writes JUnit XML, one file or a directory of them, judged by the
 *   common end-to-end rule: at least one test must pass.
 * - `command-mutation`: the command mutates the changed lines of the unit's sources. With
 *   `params.report` it writes a mutation report (`params.format` `pit` for PIT's XML, else
 *   mutation-testing-elements JSON), and every mutant that survives on a changed line fails;
 *   without one, a tool that limits itself to the change (such as cargo-mutants with `--in-diff`)
 *   decides by its exit status.
 *
 * `params.report` is the report's path in the unit. `{reports}`, in the command and in that path,
 * is a fresh directory for reports; `{changed_ranges}` lists the changed lines of the unit's
 * sources as `path:start-end`, comma separated; `{changed_diff}` is a file holding them as a
 * unified diff of added lines, against the files as the working tree has them, with paths from the
 * unit, or from the directory that the command in `params.diff_root` prints (or the directory of
 * the file it prints), such as a Cargo workspace's root, where cargo-mutants reads them.
 * `{changed_classes}` names the classes of the changed sources under `params.source_root` as
 * comma-separated globs (`com.acme.Order*`, which takes in its nested classes), for JVM tools.
 * `{nearest:WRAPPER|TOOL}` is the nearest executable WRAPPER from the unit up to the repository
 * root, else TOOL: a build's wrapper (`gradlew`, `mvnw`) sits at the root of a multi-project build.
 *
 * `params.prelude` is shell that runs before the command, in the same shell: it asks the build tool
 * where the unit sits in its build and leaves the answer in variables, for the catalog's command
 * and for one a project writes in its place. A command or prelude that finds nothing of the unit's
 * own to check (a workspace root that holds no package) says so with `skip <reason>`.
 */
export class CommandCheckProvider implements CheckProvider {
  public readonly kinds = ["command", "command-coverage", "command-e2e", "command-mutation"] as const;
  readonly #process: ProcessRunner;

  public constructor(process: ProcessRunner) {
    this.#process = process;
  }

  public async run(kind: string, request: CheckRequest): Promise<CheckOutcome> {
    const command = commandOf(request);
    if (command === null) return outcome("skipped", "Disabled");
    const changed = changedFilesInUnit(request.changes, request.unitRoot);
    if (changed.size === 0 && deletedFilesInUnit(request.changes, request.unitRoot).length === 0 && request.inheritedChange !== true) {
      return outcome("skipped", "Unit unchanged");
    }
    const sources = changedSources(changed, request.params.sources);
    if ((kind === "command-coverage" || kind === "command-mutation") && sources.size === 0) {
      return outcome("skipped", "No changed source file");
    }
    if (command.includes("{changed_classes}") && changedClasses(sources, String(request.params.source_root ?? ".")) === "") {
      return outcome("unavailable", `No changed source sits under ${String(request.params.source_root ?? ".")}, so no class can be named`);
    }
    const unlistable = kind === "command-mutation" ? [...sources.keys()].filter((path) => path.includes(",")) : [];
    if (unlistable.length > 0) {
      return outcome("unavailable", "A changed source's path holds a comma, which the mutation tool's file list cannot express", unlistable);
    }
    const reports = await mkdtemp(join(tmpdir(), "railguard-reports-"));
    try {
      const cwd = join(request.repositoryRoot, request.unitRoot);
      if (command.includes("{changed_diff}")) {
        const base = await this.#diffRoot(request, cwd);
        if (base === null) return outcome("unavailable", `${String(request.params.diff_root)} could not tell where the tool reads the diff's paths from`);
        await writeFile(join(reports, "changed.diff"), await changedDiff(cwd, sources, base));
      }
      const expanded = nearestTools(guarded(scripted(command, request.params.prelude), request.params.requires), request.repositoryRoot, cwd)
        .replaceAll("{reports}", shellQuote(reports))
        .replaceAll("{changed_ranges}", shellQuote(changedRanges(sources)))
        .replaceAll("{changed_diff}", shellQuote(join(reports, "changed.diff")))
        .replaceAll("{changed_classes}", shellQuote(changedClasses(sources, String(request.params.source_root ?? "."))));
      const result = await this.#execute(request, cwd, expanded);
      const label = commandLabel(command, String(request.params.input));
      if (result.exitCode === commandNotFound) {
        return outcome("unavailable", `${label} could not run: the tool is not installed`, [
          missingHint(String(request.params.input)), ...tail(result),
        ]);
      }
      const skipped = result.exitCode === 0 ? await readFile(join(reports, skipFile), "utf8").catch(() => null) : null;
      if (skipped !== null) return outcome("skipped", skipped.trim() || "Nothing of this unit's own to check");
      const report = resolve(cwd, String(request.params.report ?? "").replaceAll("{reports}", reports));
      switch (kind as Kind) {
        case "command-coverage":
          return await coverage(request, cwd, report, sources, result, label);
        case "command-e2e":
          return await endToEnd(report, result, label);
        case "command-mutation":
          return request.params.report === undefined
            ? (result.exitCode === 0 ? outcome("passed", "Every mutant on changed lines was killed") : outcome("failed", `${label} failed`, tail(result)))
            : await mutation(request, cwd, report, sources, result, label);
        default:
          return result.exitCode === 0 ? outcome("passed", `${label} passed`) : outcome("failed", `${label} failed`, tail(result));
      }
    } finally {
      await rm(reports, { recursive: true, force: true });
    }
  }

  public full(kind: string, request: FullCheckRequest): FullCheck {
    const command = commandOf(request);
    if (command === null) return { kind: "skipped", reason: "Disabled" };
    if (kind === "command-mutation") {
      return { kind: "skipped", reason: "Mutation judges the lines a change touches: railguard verify --changed runs it" };
    }
    const toolDir = request.params.tool_dir;
    const notInstalled = `[ "$status" -eq ${commandNotFound} ] && unavailable ${shellQuote(`${commandLabel(command, String(request.params.input))}: the tool is not installed. ${missingHint(String(request.params.input))}`)}`;
    const body = [
      ...(typeof toolDir === "string" ? toolPathScript(toolDir) : []),
      'reports=$(mktemp -d) || exit 4',
      'trap \'rm -rf "$reports"\' EXIT',
      ...(scripted(command, request.params.prelude).includes("{nearest:") ? nearestScript : []),
      guarded(scripted(command, request.params.prelude), request.params.requires).replace(nearestPattern, (_, wrapper: string, tool: string) => `"$(nearest ${shellQuote(wrapper)} ${shellQuote(tool)})"`)
        .replaceAll("{reports}", '"$reports"'),
      "status=$?",
      notInstalled,
      ...(skips(command, request.params.prelude) ? [`[ "$status" -eq 0 ] && [ -f "$reports/${skipFile}" ] && exit ${scriptExit.passed}`] : []),
    ];
    if (kind === "command-e2e") {
      const report = String(request.params.report).split("{reports}").map(shellQuote).join('"$reports"');
      body.push(
        `[ "$status" -eq 0 ] || exit ${scriptExit.failed}`,
        `report=${report}`,
        `if [ -d "$report" ]; then set -- "$report"/TEST-*.xml; else set -- "$report"; fi`,
        `[ -f "$1" ] || { echo "The end-to-end run wrote no JUnit report at ${String(request.params.report)}" >&2; exit ${scriptExit.failed}; }`,
        `tests=$(( $(cat "$@" | grep -o '<testcase' | wc -l) ))`,
        `skipped=$(( $(cat "$@" | grep -o '<skipped' | wc -l) ))`,
        `[ "$tests" -gt 0 ] || { echo "No end-to-end test ran" >&2; exit ${scriptExit.failed}; }`,
        `[ "$tests" -gt "$skipped" ] || unavailable "Every end-to-end test was skipped"`,
        `echo "End-to-end suites passed: $((tests - skipped)) test(s), $skipped skipped"`,
        `exit ${scriptExit.passed}`,
      );
    } else {
      body.push(`[ "$status" -eq 0 ] && exit ${scriptExit.passed}`, `exit ${scriptExit.failed}`);
    }
    return { kind: "script", body: body.join("\n") };
  }

  /** Where a diff's paths start: the unit, or the directory `params.diff_root` prints. */
  async #diffRoot(request: CheckRequest, cwd: string): Promise<string | null> {
    const probe = request.params.diff_root;
    if (typeof probe !== "string") return cwd;
    const result = await this.#execute(request, cwd, probe);
    const printed = result.stdout.trim().split("\n").at(-1)?.trim() ?? "";
    if (result.exitCode !== 0 || printed === "") return null;
    const path = resolve(cwd, printed);
    return existsSync(path) && (await stat(path)).isFile() ? dirname(path) : path;
  }

  async #execute(request: CheckRequest, cwd: string, command: string): Promise<ProcessResult> {
    const toolDir = request.params.tool_dir;
    // RAILGUARD_CHANGED tells a command it judges a change, where only the touched units run: it
    // then takes in the modules that depend on its own. The verify script runs every unit.
    // RAILGUARD_INHERITED adds that the unit's own files are untouched: it runs for a file it
    // inherits or a unit it depends on, as every unit that shares them does, so it runs alone.
    const env = {
      RAILGUARD_CHANGED: "1",
      ...(request.inheritedChange === true ? { RAILGUARD_INHERITED: "1" } : {}),
      ...(typeof toolDir === "string"
        ? { PATH: [...toolDirectories(request.repositoryRoot, cwd, toolDir), process.env.PATH ?? ""].join(delimiter) }
        : {}),
    };
    return await this.#process.run(posixShell(), ["-c", command], {
      cwd,
      timeoutMs: 30 * minute,
      env,
      ...(request.signal === undefined ? {} : { signal: request.signal }),
    });
  }
}

async function coverage(
  request: CheckRequest,
  cwd: string,
  reportPath: string,
  sources: ReadonlyMap<string, ChangedLines>,
  result: ProcessResult,
  command: string,
): Promise<CheckOutcome> {
  let report: string;
  try {
    report = await readFile(reportPath, "utf8");
  } catch {
    return outcome("failed", `${command} wrote no coverage report`, tail(result));
  }
  let lines: LineCoverage;
  try {
    lines = request.params.format === "cobertura" ? readCoberturaReport(report, cwd)
      : request.params.format === "jacoco" ? readJacocoReport(report, String(request.params.source_root ?? "."))
      : readLcovReport(report, cwd);
  } catch (error) {
    if (error instanceof UnreadableReportError) return outcome("failed", error.message, tail(result));
    throw error;
  }
  const unmeasured = [...sources.keys()].filter((file) => !lines.has(file)).sort();
  // Core paths are the unit's; one written from the repository root is read the same way, and one
  // that names nothing in the unit is an error rather than a silently weaker threshold.
  const unitPrefix = request.unitRoot === "." ? "" : `${request.unitRoot}/`;
  const core = (request.inputs.core_paths ?? []).filter((value) => value !== "none")
    .map((value) => (unitPrefix !== "" && value.startsWith(unitPrefix) ? value.slice(unitPrefix.length) : value));
  const missingCore = core.filter((prefix) => !existsSync(join(cwd, prefix)));
  if (missingCore.length > 0) {
    return outcome("failed", `core_paths names no path in the unit: ${missingCore.join(", ")}`, [
      "Write core paths relative to the unit, or from the repository root, and keep them in step with the code.",
    ]);
  }
  const isCore = (file: string) => core.some((prefix) => file === prefix || file.startsWith(prefix.endsWith("/") ? prefix : `${prefix}/`));
  const coreTally = changedLineCoverage(lines, sources, isCore);
  const otherTally = changedLineCoverage(lines, sources, (file) => !isCore(file));
  const problems = [
    ...belowThreshold("changed core lines", coreTally, numberParam(request.params.core_min, 100)),
    ...belowThreshold("changed lines", otherTally, numberParam(request.params.changed_min, 80)),
    ...unmeasured.map((file) => `${file}: not in the coverage report; no test loads it, or the tool's coverage include leaves it out`),
  ];
  const uncovered = [...coreTally.uncovered, ...otherTally.uncovered]
    .map(([file, missing]) => `${file}: uncovered lines ${lineRanges(missing)}`);
  // A run whose tests failed measured nothing trustworthy, as the verify script judges it too.
  const failedRun = result.exitCode === 0 ? [] : [`${command} failed; coverage only counts the tests that passed.`, ...tail(result)];
  const summary = `Changed-line coverage: core ${coveragePercent(coreTally)}, other ${coveragePercent(otherTally)}`;
  return problems.length === 0 && failedRun.length === 0
    ? outcome("passed", summary)
    : outcome("failed", summary, [...problems, ...uncovered, ...failedRun]);
}

async function endToEnd(reportPath: string, result: ProcessResult, command: string): Promise<CheckOutcome> {
  let reports: string[];
  try {
    reports = await readJunitFiles(reportPath);
    if (reports.length === 0) throw new Error("no report");
  } catch {
    return result.exitCode === 0
      ? outcome("failed", `${command} wrote no JUnit report`, tail(result))
      : outcome("failed", "End-to-end suites failed", tail(result));
  }
  try {
    return endToEndOutcome({
      succeeded: result.exitCode === 0,
      run: mergeRuns(reports.map((report) => readJunitReport(report))),
      where: "the unit",
      hints: {
        noTest: "The end-to-end command found no test. Add the suite, or set the command to disabled.",
        silent: "The suite started and ran no test.",
      },
      output: tail(result),
    });
  } catch (error) {
    if (error instanceof UnreadableReportError) return outcome("failed", error.message, tail(result));
    throw error;
  }
}

async function mutation(
  request: CheckRequest,
  cwd: string,
  reportPath: string,
  sources: ReadonlyMap<string, ChangedLines>,
  result: ProcessResult,
  command: string,
): Promise<CheckOutcome> {
  let report: string;
  try {
    report = await readFile(reportPath, "utf8");
  } catch {
    return outcome("failed", `${command} wrote no mutation report at ${String(request.params.report)}`, tail(result));
  }
  try {
    await rm(reportPath, { force: true });
    const mutants = request.params.format === "pit" ? readPitReport(report, String(request.params.source_root ?? ".")) : readMutationReport(report, cwd);
    const survivors = mutants.filter((mutant) => {
      const lines = sources.get(mutant.path);
      return lines !== undefined && isLineChanged(lines, mutant.line);
    });
    if (survivors.length === 0) {
      return result.exitCode === 0
        ? outcome("passed", "Every mutant on changed lines was killed")
        : outcome("failed", `${command} failed`, tail(result));
    }
    return outcome("failed", `${survivors.length} mutant(s) on changed lines survived`, survivors.map((mutant) =>
      `${mutant.path}:${mutant.line}: ${mutant.mutator}${mutant.replacement === undefined ? "" : ` (${mutant.replacement})`} ${mutant.status === "NoCoverage" ? "no test runs it" : "survived"}`));
  } catch (error) {
    if (error instanceof UnreadableReportError) return outcome("failed", error.message, tail(result));
    throw error;
  }
}

/**
 * A JUnit file, or the `TEST-*.xml` files of a directory as Maven's Surefire and Failsafe write
 * them; their `failsafe-summary.xml` is no JUnit report.
 */
async function readJunitFiles(path: string): Promise<string[]> {
  if (!(await stat(path)).isDirectory()) return [await readFile(path, "utf8")];
  const names = (await readdir(path)).filter((name) => /^TEST-.*\.xml$/u.test(name)).sort();
  return await Promise.all(names.map((name) => readFile(join(path, name), "utf8")));
}

function mergeRuns(runs: readonly TestRun[]): TestRun {
  return { cases: runs.flatMap((run) => run.cases), silentSuites: runs.reduce((total, run) => total + run.silentSuites, 0) };
}

const skipFile = "skipped";

function skips(command: string, prelude: CheckRequest["params"][string] | undefined): boolean {
  return /(?:^|[\s;({&|])skip\s/u.test(`${typeof prelude === "string" ? prelude : ""} ${command}`);
}

/**
 * The command after its prelude, with `skip <reason>` defined when either uses it: it records the
 * reason and ends the run, which then reads as skipped rather than as passed.
 */
function scripted(command: string, prelude: CheckRequest["params"][string] | undefined): string {
  const body = typeof prelude === "string" ? `${prelude}; ${command}` : command;
  return skips(command, prelude) ? `skip() { echo "$*" | tee {reports}/${skipFile}; exit 0; }; ${body}` : body;
}

/** The command, first probing that the tool it dispatches to is installed. */
function guarded(command: string, requires: CheckRequest["params"][string] | undefined): string {
  return typeof requires === "string"
    ? `(${requires} >/dev/null 2>&1 || { echo ${shellQuote(`${requires} failed: the tool is not installed`)} >&2; exit ${commandNotFound}; }; ${command})`
    : command;
}

/**
 * How a summary names the command: as written when it is one command, by its input when it is a
 * list or a conditional of several, which would not read as a name.
 */
function commandLabel(command: string, input: string): string {
  return /[;&|\n$]|^\s*(?:if|case|for|while|until|\{|\()\b/u.test(command) ? input : command;
}

function commandOf(request: { readonly params: CheckRequest["params"]; readonly inputs: CheckRequest["inputs"] }): string | null {
  const input = request.params.input;
  const command = typeof input === "string" ? request.inputs[input]?.[0] : undefined;
  return command === undefined || command === "disabled" ? null : command;
}

/**
 * The changed files that `pattern` (a regular expression over unit paths) calls sources, leaving
 * out a file whose change only deleted lines: no line of it is left to cover or mutate.
 */
function changedSources(changed: ReadonlyMap<string, ChangedLines>, pattern: CheckRequest["params"][string] | undefined): ReadonlyMap<string, ChangedLines> {
  const matcher = typeof pattern === "string" ? new RegExp(pattern, "u") : undefined;
  return new Map([...changed].filter(([file, lines]) => (lines === "all" || lines.size > 0) && (matcher?.test(file) ?? true)));
}

/**
 * The changed lines as `path:start-end` items, comma separated. Tools such as StrykerJS read each
 * path as a glob, so its glob characters are escaped (`app/[id]/page.tsx`); a path with a comma
 * cannot be listed at all.
 */
function changedRanges(sources: ReadonlyMap<string, ChangedLines>): string {
  return [...sources].sort(([left], [right]) => left.localeCompare(right)).flatMap(([path, lines]) => {
    const file = path.replace(/[[\]*?{}()!+@]/gu, (character) => `[${character}]`);
    if (lines === "all") return [file];
    return lineRanges([...lines].sort((left, right) => left - right)).split(", ")
      .map((range) => `${file}:${range.includes("-") ? range : `${range}-${range}`}`);
  }).join(",");
}

/** The classes of the changed sources under `sourceRoot`, as globs that take in nested classes. */
function changedClasses(sources: ReadonlyMap<string, ChangedLines>, sourceRoot: string): string {
  const prefix = sourceRoot === "." ? "" : `${sourceRoot.replace(/\/+$/u, "")}/`;
  return [...sources.keys()].filter((path) => path.startsWith(prefix)).sort()
    .map((path) => `${path.slice(prefix.length).replace(/\.[^./]+$/u, "").replaceAll("/", ".")}*`).join(",");
}

/**
 * The changed lines of each source as a unified diff that only adds them, read from the files as
 * the working tree has them, for tools that take a diff (`cargo mutants --in-diff`).
 */
async function changedDiff(cwd: string, sources: ReadonlyMap<string, ChangedLines>, base: string): Promise<string> {
  const parts: string[] = [];
  for (const [unitPath, changed] of [...sources].sort(([left], [right]) => left.localeCompare(right))) {
    const lines = (await readFile(join(cwd, unitPath), "utf8")).split("\n");
    const path = relative(base, join(cwd, unitPath)).split(sep).join("/");
    if (lines.at(-1) === "") lines.pop();
    const numbers = changed === "all" ? lines.map((_, index) => index + 1) : [...changed].filter((line) => line <= lines.length).sort((left, right) => left - right);
    if (numbers.length === 0) continue;
    parts.push(`--- a/${path}`, `+++ b/${path}`);
    for (let index = 0; index < numbers.length;) {
      let end = index;
      while (end + 1 < numbers.length && numbers[end + 1] === numbers[end]! + 1) end += 1;
      const first = numbers[index]!;
      parts.push(`@@ -${first - 1},0 +${first},${end - index + 1} @@`, ...numbers.slice(index, end + 1).map((line) => `+${lines[line - 1]}`));
      index = end + 1;
    }
  }
  return parts.length === 0 ? "" : `${parts.join("\n")}\n`;
}

function missingHint(input: string): string {
  return `Install the project's dependencies, or set ${input} to the project's own command, or to disabled.`;
}

function numberParam(value: CheckRequest["params"][string] | undefined, fallback: number): number {
  return typeof value === "number" ? value : fallback;
}

function isExecutable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

const nearestPattern = /\{nearest:([\w.-]+)\|([\w.-]+)\}/gu;

/** Each `{nearest:WRAPPER|TOOL}` of a command, resolved from the unit up to the repository root. */
function nearestTools(command: string, root: string, from: string): string {
  return command.replace(nearestPattern, (_, wrapper: string, tool: string) => {
    const found = toolDirectories(root, from, ".").map((dir) => join(dir, wrapper)).find(isExecutable);
    return shellQuote(found ?? tool);
  });
}

/** The same search in the verify script, as a shell function. */
const nearestScript = [
  'nearest() {',
  '  top=$(git rev-parse --show-toplevel 2>/dev/null || pwd); here=$(pwd -P)',
  '  while :; do',
  '    [ -x "$here/$1" ] && { printf %s "$here/$1"; return; }',
  '    { [ "$here" = "$top" ] || [ "$here" = / ]; } && break',
  '    here=$(dirname "$here")',
  '  done',
  '  printf %s "$2"',
  '}',
];

/** `dir` in `from` and each directory above it up to `root`, nearest first. */
function toolDirectories(root: string, from: string, dir: string): string[] {
  const found: string[] = [];
  let current = from;
  for (;;) {
    found.push(join(current, dir));
    const rest = relative(root, current);
    if (rest === "" || rest.startsWith(`..${sep}`) || rest === "..") break;
    current = dirname(current);
  }
  return found;
}

/** The same search in the verify script, which runs from the unit's directory. */
function toolPathScript(dir: string): string[] {
  return [
    'top=$(git rev-parse --show-toplevel 2>/dev/null || pwd)',
    'here=$(pwd -P); tools=',
    "while :; do",
    `  tools="$tools:$here/"${shellQuote(dir)}`,
    '  { [ "$here" = "$top" ] || [ "$here" = / ]; } && break',
    '  here=$(dirname "$here")',
    "done",
    'PATH="${tools#:}:$PATH"; export PATH',
  ];
}

function tail(result: ProcessResult): string[] {
  const text = `${result.stdout}\n${result.stderr}`.trim();
  const lines = text.length === 0 ? [] : text.split("\n");
  const last = lines.slice(-60);
  return [
    ...(result.timedOut ? ["The command timed out."] : []),
    ...(lines.length > last.length ? [`… ${lines.length - last.length} earlier line(s) omitted`] : []),
    ...last,
  ];
}

function outcome(status: CheckOutcome["status"], summary: string, details: readonly string[] = []): CheckOutcome {
  return { status, summary, details };
}
