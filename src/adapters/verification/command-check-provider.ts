import { delimiter, dirname, join, relative, sep } from "node:path";
import {
  changedFilesInUnit,
  deletedFilesInUnit,
  type CheckOutcome,
  type CheckProvider,
  type CheckRequest,
  type FullCheck,
  type FullCheckRequest,
  type ProcessResult,
  type ProcessRunner,
} from "../../domain/verification/checks.js";
import { scriptExit, shellQuote } from "../../domain/verification/verify-script.js";

const minute = 60_000;
/** The status a POSIX shell returns when it cannot find the command. */
const commandNotFound = 127;

/**
 * Runs a tool's own command and judges it by its exit status, so a stack whose tools already decide
 * pass or fail (formatters, linters, type checkers, test runners) needs only catalog data.
 *
 * - `params.input` names the profile input that holds the command; `disabled` turns the check off.
 * - `params.tool_dir` (optional) is a directory of installed tools, such as `node_modules/.bin`.
 *   It is searched in the unit and in every directory above it up to the repository root, nearest
 *   first, as Node resolves packages in a workspace.
 *
 * A command the shell cannot find means the tool is not installed: the check could not run, which
 * is never a pass. With `--changed` the command runs when the change touches the unit.
 */
export class CommandCheckProvider implements CheckProvider {
  public readonly kinds = ["command"] as const;
  readonly #process: ProcessRunner;

  public constructor(process: ProcessRunner) {
    this.#process = process;
  }

  public async run(_kind: string, request: CheckRequest): Promise<CheckOutcome> {
    const command = commandOf(request);
    if (command === null) return outcome("skipped", "Disabled");
    if (changedFilesInUnit(request.changes, request.unitRoot).size === 0 &&
      deletedFilesInUnit(request.changes, request.unitRoot).length === 0) {
      return outcome("skipped", "Unit unchanged");
    }
    const cwd = join(request.repositoryRoot, request.unitRoot);
    const toolDir = request.params.tool_dir;
    const env = typeof toolDir === "string"
      ? { PATH: [...toolDirectories(request.repositoryRoot, cwd, toolDir), process.env.PATH ?? ""].join(delimiter) }
      : undefined;
    const result = await this.#process.run("sh", ["-c", command], {
      cwd,
      timeoutMs: 30 * minute,
      ...(env === undefined ? {} : { env }),
      ...(request.signal === undefined ? {} : { signal: request.signal }),
    });
    if (result.exitCode === 0) return outcome("passed", `${command} passed`);
    if (result.exitCode === commandNotFound) {
      return outcome("unavailable", `${command} could not run: the tool is not installed`, [
        missingHint(String(request.params.input)), ...tail(result),
      ]);
    }
    return outcome("failed", `${command} failed`, tail(result));
  }

  public full(_kind: string, request: FullCheckRequest): FullCheck {
    const command = commandOf(request);
    if (command === null) return { kind: "skipped", reason: "Disabled" };
    const toolDir = request.params.tool_dir;
    return {
      kind: "script",
      body: [
        ...(typeof toolDir === "string" ? toolPathScript(toolDir) : []),
        command,
        "status=$?",
        `[ "$status" -eq 0 ] && exit ${scriptExit.passed}`,
        `[ "$status" -eq ${commandNotFound} ] && unavailable ${shellQuote(`${command}: the tool is not installed. ${missingHint(String(request.params.input))}`)}`,
        `exit ${scriptExit.failed}`,
      ].join("\n"),
    };
  }
}

function commandOf(request: { readonly params: CheckRequest["params"]; readonly inputs: CheckRequest["inputs"] }): string | null {
  const input = request.params.input;
  const command = typeof input === "string" ? request.inputs[input]?.[0] : undefined;
  return command === undefined || command === "disabled" ? null : command;
}

function missingHint(input: string): string {
  return `Install the project's dependencies, or set ${input} to the project's own command, or to disabled.`;
}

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
    'here=$(pwd); tools=',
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
