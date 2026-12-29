import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import {
  changedFilesInUnit,
  completeStdout,
  deletedFilesInUnit,
  isLineChanged,
  processDetails,
  type ChangedLines,
  type CheckOutcome,
  type CheckProvider,
  type CheckRequest,
  type FullCheck,
  type FullCheckRequest,
  type MissingTool,
  type ProcessResult,
  type ProcessRunner,
} from "../../domain/verification/checks.js";
import {
  changedSources,
  coverageLimits,
  lineRanges,
} from "../../domain/verification/coverage.js";
import { scriptExit, shellQuote, skippedStep } from "../../domain/verification/verify-script.js";
import { runShell } from "../platform/process/posix-shell.js";
import javaBuild from "../stack/java/build.sh";
import cargoBuild from "../stack/rust/build.sh";
import osvScript from "./osv-scan.sh";
import coverageScript from "./reports/coverage.sh";
import junitScript from "./reports/junit.sh";
import { readMutationReport, UnreadableReportError } from "./reports/mutation-report.js";
import { readPitReport } from "./reports/pit-report.js";

const minute = 60_000;
/** The status a POSIX shell returns when it cannot find the command. */
const commandNotFound = 127;

type Kind = "command" | "command-coverage" | "command-e2e" | "command-mutation";

/**
 * Runs a stack's own tools and judges them, so a stack needs catalog data instead of code
 * (D-044). Every kind takes the command from the profile input that `params.input` names
 * (`disabled` turns the check off) and searches `params.tool_dir`, such as `node_modules/.bin`,
 * from the unit up to the repository root, nearest first. A command the shell cannot find means
 * the tool is not installed: the check could not run, which is never a pass. The tools that
 * `params.project_tools` lists come only from `params.tool_dir`: one installed on the machine may be
 * another version than the project's, so finding it there is the same as not finding it. A tool that another
 * command dispatches to, such as a Cargo plugin, is probed first by the command in
 * `params.requires` (`cargo mutants --version`), which finds it where the dispatcher does, so its
 * absence reads the same way.
 *
 * - `command`: the tool's exit status decides.
 * - `command-coverage`: the command writes a coverage report (`params.format` `lcov`,
 *   `cobertura` or `jacoco`), judged by the same report reader as CI.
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
 * `{osv-lockfiles}` followed by file names scans the nearest of those lockfiles for vulnerable
 * dependencies, and `{osv-files}` passes its arguments to the same osv-scanner run.
 *
 * `params.when` limits a check on a change to one that touches a matching path, for a check that
 * judges only those files, such as lockfiles.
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
    const { when } = request.params;
    if (typeof when === "string" && ![...request.changes.files.keys(), ...request.changes.deleted].some((path) => new RegExp(when, "u").test(path))) {
      return outcome("skipped", "No file it judges changed");
    }
    const script = prepare(command, request);
    const template = [...script.helpers, script.body].join("\n");
    const usesSources = kind === "command-coverage" || kind === "command-mutation";
    const exclude = kind === "command-coverage" ? request.inputs.coverage_exclude : undefined;
    const sources = usesSources || template.includes("{changed_") ? changedSources(changed, request.params.sources, exclude) : changed;
    if (usesSources && sources.size === 0) {
      return outcome("skipped", "No changed source file");
    }
    const cwd = join(request.repositoryRoot, request.unitRoot);
    const classes = template.includes("{changed_classes}") ? changedClasses(sources, String(request.params.source_root ?? ".")) : undefined;
    if (classes === "") {
      return outcome("unavailable", `No changed source sits under ${String(request.params.source_root ?? ".")}, so no class can be named`);
    }
    const unlistable = kind === "command-mutation" ? [...sources.keys()].filter((path) => path.includes(",")) : [];
    if (unlistable.length > 0) {
      return outcome("unavailable", "A changed source's path holds a comma, which the mutation tool's file list cannot express", unlistable);
    }
    const reports = kind !== "command" || script.needsReports ? await mkdtemp(join(tmpdir(), "railguard-reports-")) : "";
    try {
      if (template.includes("{changed_diff}")) {
        const base = await this.#diffRoot(request, cwd);
        if (base === null) return outcome("unavailable", `${String(request.params.diff_root)} could not tell where the tool reads the diff's paths from`);
        await writeFile(join(reports, "changed.diff"), await changedDiff(cwd, sources, base), { flag: "wx" });
      }
      // Expand only requested arguments. A path may itself contain replacement syntax such as $&.
      const expanded = template.replace(/\{(?:reports|changed_ranges|changed_diff|changed_classes)\}/gu, token => {
        if (token === "{changed_ranges}") return shellQuote(changedRanges(sources));
        if (token === "{changed_diff}") return shellQuote(join(reports, "changed.diff"));
        if (token === "{changed_classes}") return shellQuote(classes!);
        return shellQuote(reports);
      });
      const result = await this.#execute(request, cwd, expanded);
      const label = commandLabel(command, String(request.params.input));
      if (result.exitCode === commandNotFound) {
        return outcome("unavailable", `${label} could not run: the tool is not installed`, [
          missingHint(String(request.params.input)), ...processDetails(result),
        ]);
      }
      const skipped = script.canSkip && result.exitCode === 0 ? await readFile(join(reports, skipFile), "utf8").catch(() => null) : null;
      if (skipped !== null) return outcome("skipped", skipped.trim() || "Nothing of this unit's own to check");
      const report = resolve(cwd, String(request.params.report ?? "").replaceAll("{reports}", () => reports));
      switch (kind as Kind) {
        case "command-e2e":
        case "command-coverage": {
          if (result.exitCode !== 0) return outcome("failed", `${label} failed`, processDetails(result));
          const quoted = shellQuote(report);
          let reader = junitScript;
          let invocation = `railguard_junit ${quoted}`;
          if (kind === "command-coverage") {
            // Bound argv independently of the diff size.
            const changedPath = join(reports, "changed.json");
            const entries = [...sources].map(([path, lines]) => [path, lines === "all" ? null : [...lines]]);
            await writeFile(changedPath, JSON.stringify(entries), { flag: "wx" });
            reader = coverageScript;
            invocation = `${coverageInvocation(request, quoted)} ${shellQuote(changedPath)}`;
          }
          const measured = await this.#execute(request, cwd, [
            'unavailable() { echo "$*" >&2; exit 4; }', reader, invocation,
          ].join("\n"));
          const [summary, ...details] = processDetails(measured);
          return outcome(measured.exitCode === 0 ? "passed" : measured.exitCode === 4 ? "unavailable" : "failed",
            summary ?? "Could not evaluate the report", details);
        }
        case "command-mutation":
          return request.params.report === undefined
            ? (result.exitCode === 0 ? outcome("passed", "Mutation command passed") : outcome("failed", `${label} failed`, processDetails(result)))
            : await mutation(request, cwd, report, sources, result, label);
        default:
          return result.exitCode === 0 ? outcome("passed", `${label} passed`) : outcome("failed", `${label} failed`, processDetails(result));
      }
    } finally {
      if (reports) await rm(reports, { recursive: true, force: true });
    }
  }

  public async missing(_kind: string, request: CheckRequest): Promise<MissingTool | null> {
    const command = commandOf(request);
    const probe = command === null ? null : toolProbe(command, request);
    if (probe === null) return null;
    const result = await this.#execute(request, join(request.repositoryRoot, request.unitRoot), probe);
    return result.exitCode === commandNotFound
      ? { tool: completeStdout(result, "The missing tool").trim(), action: missingHint(String(request.params.input)) }
      : null;
  }

  public full(kind: string, request: FullCheckRequest): FullCheck {
    const command = commandOf(request);
    if (command === null) return { kind: "skipped", reason: "Disabled" };
    if (kind === "command-mutation") {
      return { kind: "skipped", reason: "Mutation judges the lines a change touches: railguard verify --changed runs it" };
    }
    const script = prepare(command, request);
    const { helpers } = script;
    const notInstalled = `[ "$status" -eq ${commandNotFound} ] && unavailable ${shellQuote(`${commandLabel(command, String(request.params.input))}: the tool is not installed. ${missingHint(String(request.params.input))}`)}`;
    const body = [
      ...toolPath(request),
      ...(script.needsReports || kind !== "command" ? [
        'reports=$(mktemp -d) || exit 4',
        'trap \'rm -rf "$reports"\' EXIT',
      ] : []),
      "(",
      script.body.replaceAll("{reports}", '"$reports"'),
      ")",
      "status=$?",
      notInstalled,
      ...(script.canSkip ? [`[ "$status" -eq 0 ] && [ -f "$reports/${skipFile}" ] && { echo "${skippedStep}"; exit ${scriptExit.passed}; }`] : []),
    ];
    if (kind === "command-e2e" || kind === "command-coverage") {
      const report = String(request.params.report).split("{reports}").map(shellQuote).join('"$reports"');
      body.push(`[ "$status" -eq 0 ] || exit ${scriptExit.failed}`);
      if (kind === "command-e2e") {
        helpers.push(junitScript);
        body.push(`railguard_junit ${report}`);
      } else {
        helpers.push(coverageScript);
        body.push(coverageInvocation(request, report));
      }
    } else {
      body.push(`[ "$status" -eq 0 ] && exit ${scriptExit.passed}`, `exit ${scriptExit.failed}`);
    }
    return { kind: "script", body: body.join("\n"), helpers };
  }

  /** Where a diff's paths start: the unit, or the directory `params.diff_root` prints. */
  async #diffRoot(request: CheckRequest, cwd: string): Promise<string | null> {
    const probe = request.params.diff_root;
    if (typeof probe !== "string") return cwd;
    const result = await this.#execute(request, cwd, probe);
    const printed = completeStdout(result, "The diff root").trim().split("\n").at(-1)?.trim() ?? "";
    if (result.exitCode !== 0 || printed === "") return null;
    const path = resolve(cwd, printed);
    return existsSync(path) && (await stat(path)).isFile() ? dirname(path) : path;
  }

  async #execute(request: CheckRequest, cwd: string, command: string): Promise<ProcessResult> {
    // RAILGUARD_CHANGED tells a command it judges a change, where only the touched units run: it
    // then takes in the modules that depend on its own. The verify script runs every unit.
    const body = [...toolPath(request), command].join("\n");
    return runShell(this.#process, body, {
      cwd,
      timeoutMs: 30 * minute,
      env: { RAILGUARD_CHANGED: "1" },
      ...(request.signal === undefined ? {} : { signal: request.signal }),
    });
  }
}

function coverageInvocation(request: FullCheckRequest, report: string): string {
  const { format = "lcov", source_root = "." } = request.params;
  const scope = {
    format, source_root, sources: request.params.sources,
    exclude: [...(request.inputs.coverage_exclude ?? []).filter(path => path !== "none"), ...(request.nestedUnits ?? [])],
    core: (request.inputs.core_paths ?? []).filter(path => path !== "none"),
    prefix: !request.unitRoot || request.unitRoot === "." ? "" : `${request.unitRoot}/`,
    limits: coverageLimits(request),
  };
  return `railguard_coverage ${report} ${shellQuote(JSON.stringify(scope))}`;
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
    return outcome("failed", `${command} wrote no mutation report at ${String(request.params.report)}`, processDetails(result));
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
        ? outcome("passed", "No surviving mutants reported on changed lines")
        : outcome("failed", `${command} failed`, processDetails(result));
    }
    return outcome("failed", `${survivors.length} mutant(s) on changed lines survived`, survivors.map((mutant) =>
      `${mutant.path}:${mutant.line}: ${mutant.mutator}${mutant.replacement === undefined ? "" : ` (${mutant.replacement})`} ${mutant.status === "NoCoverage" ? "no test runs it" : "survived"}`));
  } catch (error) {
    if (error instanceof UnreadableReportError) return outcome("failed", error.message, processDetails(result));
    throw error;
  }
}

const skipFile = "skipped";

/** Incremental checks inline the helpers. The standalone script defines each one once. */
function prepare(command: string, { params, unitRoot }: FullCheckRequest) {
  const helpers: string[] = [];
  const root = "../".repeat(unitDepth(unitRoot)) || ".";
  let prelude = params.prelude;
  if (prelude === "{java-build}") {
    helpers.push(javaBuild);
    prelude = `railguard_java_build {nearest:mvnw|mvn} {nearest:gradlew|gradle} ${root}`;
  } else if (prelude === "{cargo-package}") {
    helpers.push(cargoBuild);
    prelude = "railguard_cargo_package";
  }
  let body = typeof prelude === "string" ? `${prelude}; ${command}` : command;
  if (body.includes("{nearest:")) {
    helpers.push(nearestScript);
    body = body.replace(nearestPattern, (_, wrapper: string, tool: string) => `"$(nearest ${shellQuote(wrapper)} ${shellQuote(tool)} ${root})"`);
  }
  if (body.includes("{osv-")) {
    helpers.push(osvScript);
    body = body.replaceAll("{osv-lockfiles}", `railguard_osv ${root}`).replaceAll("{osv-files}", "railguard_osv_files");
  }
  const canSkip = body.includes("railguard_osv ") || /(?:^|[\s;({&|])skip\s/u.test(body);
  if (canSkip) body = `skip() { echo "$*" | tee {reports}/${skipFile}; exit 0; }; ${body}`;
  body = guarded(body, params.requires);
  return { helpers, body, canSkip, needsReports: body.includes("{reports}") || body.includes("{changed_diff}") };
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
  return `Install the project's dependencies, or set ${input} to the project's own command.`;
}

// Resolve wrappers inside the shell. A path from the filesystem must never
// become another placeholder in the command template.
const nearestPattern = /\{nearest:([\w.-]+)\|([\w.-]+)\}/gu;
const nearestScript = [
  'nearest() {',
  '  here=$PWD up=$3',
  '  while :; do',
  '    [ -f "$here/$1" ] && [ -x "$here/$1" ] && { printf %s "$here/$1"; return; }',
  '    case "$up" in ../*) up=${up#../}; here=${here%/*} ;; *) break ;; esac',
  '  done',
  '  printf %s "$2"',
  '}',
].join("\n");

/** The plan already knows the repository boundary, including in an exported CI checkout. */
function unitDepth(unitRoot?: string): number {
  return !unitRoot || unitRoot === "." ? 0 : unitRoot.split("/").length;
}

function toolPath({ unitRoot, params }: FullCheckRequest): string[] {
  const dir = params.tool_dir;
  if (typeof dir !== "string") return [];
  const directories = Array.from({ length: unitDepth(unitRoot) + 1 }, (_, up) => `"$PWD/"${shellQuote("../".repeat(up) + dir)}`);
  const own = projectTools(params);
  return [
    `PATH=${directories.join(":")}:"$PATH"; export PATH`,
    ...(own.length === 0 ? [] : [
      `project_has() { ${directories.map((directory) => `[ -x ${directory}"/$1" ]`).join(" || ")}; }`,
      'project_lacks() { echo "$1 is not installed in this project. One installed on the machine may be another version, so it is not used." >&2; return 127; }',
      // The function takes the place of a tool the shell would otherwise find further along PATH.
      ...own.map((tool) => `project_has ${tool} || ${tool}() { project_lacks ${tool}; }`),
    ]),
  ];
}

function projectTools(params: CheckRequest["params"]): string[] {
  return typeof params.project_tools === "string" ? params.project_tools.split(" ") : [];
}

/**
 * Shell that names the tool `command` needs and exits like a shell that cannot find it, without
 * running the command. Of a project's own command only the first word is known; null when not even that.
 */
function toolProbe(command: string, { params, unitRoot }: CheckRequest): string | null {
  const root = "../".repeat(unitDepth(unitRoot)) || ".";
  const need = (found: string, tool: string) => `${found} || { echo ${shellQuote(tool)}; exit ${commandNotFound}; }`;
  const installed = (word: string) => `command -v ${word} >/dev/null 2>&1`;
  const steps: string[] = [];
  if (typeof params.requires === "string") steps.push(need(`${params.requires} >/dev/null 2>&1`, params.requires.replace(/ --version$/u, "")));
  const own = projectTools(params).filter((tool) => new RegExp(`(?<![\\w./-])${tool}(?![\\w./-])`, "u").test(command));
  const word = /^(?:[A-Za-z_]\w*=\S*\s+)*([\w./+-]+)(?=\s|$)/u.exec(command)?.[1];
  if (own.length > 0) steps.push(need(own.map((tool) => `project_has ${tool}`).join(" || "), own.join(" or ")));
  else if (word !== undefined) steps.push(need(installed(shellQuote(word)), word));
  if (params.prelude === "{java-build}" && /\$(?:mvn|gradle)\b|railguard_gradle/u.test(command)) {
    steps.push(nearestScript, "if [ -f pom.xml ]; then name=mvn; else name=gradle; fi", `tool=$(nearest "\${name}w" "$name" ${root})`,
      `command -v "$tool" >/dev/null 2>&1 || { echo "$name"; exit ${commandNotFound}; }`);
  }
  if (command.startsWith("{osv-lockfiles}")) {
    // A unit without a lockfile needs no scanner.
    steps.push(osvScript, "skip() { exit 0; }", `railguard_osv_files() { ${need(installed("osv-scanner"), "osv-scanner")}; }`,
      command.replace("{osv-lockfiles}", `railguard_osv ${root}`));
  } else if (command.includes("{osv-")) steps.push(need(installed("osv-scanner"), "osv-scanner"));
  return steps.length === 0 ? null : steps.join("\n");
}

function outcome(status: CheckOutcome["status"], summary: string, details: readonly string[] = []): CheckOutcome {
  return { status, summary, details };
}
