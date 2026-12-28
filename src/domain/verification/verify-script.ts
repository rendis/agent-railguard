import { sha256, type ReadonlyBytes } from "../shared/types.js";
import type { CheckProvider, FullCheck, ProcessResult } from "./checks.js";
import { checksForStage, type CheckIdentity, type PlannedCheck, type VerificationPlan } from "./plan.js";

/**
 * The repository's complete quality checks as one versioned script, generated from the selected
 * profiles and their inputs. CI runs it without Railguard; a full `railguard check|verify` runs the
 * same steps, so the rules live in one place.
 */
export const verifyScriptPath = ".railguard/verify.sh";

/** Exit status of the script and of each step. */
export const scriptExit = Object.freeze({ passed: 0, failed: 1, usage: 2, unavailable: 4 });

/** The last line of a step that found nothing of its own to check; the line before says why. */
export const skippedStep = "-- skipped";

/** The repository's generated verify script, which a full run executes step by step. */
export interface VerifyScript {
  read(root: string): Promise<string | null>;
  /** `body` runs instead of the committed script, for a repository judged by a shared policy. */
  step(root: string, id: string, signal?: AbortSignal, body?: string): Promise<ProcessResult>;
}

export interface FullStep extends CheckIdentity {
  readonly full: FullCheck;
}

/** Compile the plan only when writing or checking the shared script. */
export function fullSteps(
  plan: VerificationPlan, providers: readonly CheckProvider[], sharedConfiguration?: string,
): (PlannedCheck & FullStep)[] {
  const byKind = new Map(providers.flatMap(provider => provider.kinds.map(kind => [kind, provider] as const)));
  return plan.checks.map(check => {
    const provider = byKind.get(check.kind);
    const full: FullCheck = provider === undefined
      ? { kind: "script", body: `unavailable ${shellQuote(`This railguard version has no provider for ${check.kind}`)}` }
      : provider.full(check.kind, {
          params: check.params, inputs: check.inputs, unitRoot: check.unit, nestedUnits: check.nestedUnits, roots: check.roots,
          ...(sharedConfiguration === undefined ? {} : { sharedConfiguration }),
        });
    return { ...check, full };
  });
}

/** Never emit a partial green script when a selected requirement cannot run. */
export function renderVerifyScript(
  steps: readonly FullStep[],
  diagnostics: VerificationPlan["diagnostics"] = [],
  configuration?: ReadonlyBytes,
  /** A shared policy has no committed script: it runs from a temporary file in the repository root. */
  shared = false,
): string | null {
  if (diagnostics.length) {
    return [
      "#!/bin/sh",
      "# Managed by Railguard. Fix the project configuration and run railguard sync --yes.",
      ...diagnostics.map(d => `printf '%s\\n' ${shellQuote(d.message)} >&2`),
      `exit ${scriptExit.unavailable}`,
      "",
    ].join("\n");
  }
  const scripted = steps.filter((step): step is FullStep & { full: Extract<FullCheck, { kind: "script" }> } =>
    step.full.kind === "script");
  if (scripted.length === 0) return null;
  const run = (stage: CheckIdentity["stage"]) => checksForStage(scripted, stage)
    .map((step) => `    run ${shellQuote(step.id)}`);
  return [
    "#!/bin/sh",
    "# Managed by Railguard from .railguard/project.yaml; `railguard sync --yes` regenerates it.",
    "# The complete quality checks of this repository. CI runs this script directly, without",
    "# Railguard. Local `railguard verify` runs these steps plus any change and ecosystem checks.",
    "#",
    "#   .railguard/verify.sh [check|verify]   every check of the stage (default: verify)",
    "#   .railguard/verify.sh --step ID        one check",
    "#",
    "# COVERAGE_PROFILE=PATH keeps the Go coverage profile. Exit status: 0 passed, 1 a check",
    "# failed, 2 invalid usage, 4 a check could not run.",
    "set -u",
    'case "${COVERAGE_PROFILE:-}" in',
    "  '' | /*) ;;",
    '  *) COVERAGE_PROFILE="$PWD/$COVERAGE_PROFILE" ;;',
    "esac",
    ...(shared ? [] : ['cd "$(dirname "$0")/.." || exit 4']),
    "",
    `unavailable() { echo "$*" >&2; exit ${scriptExit.unavailable}; }`,
    ...new Set(scripted.flatMap((step) => step.full.helpers ?? [])),
    "",
    "step() {",
    '  case "$1" in',
    ...scripted.flatMap((step) => [
      `    ${shellQuote(step.id)}) (`,
      `      cd ${shellQuote(step.unit)} || exit ${scriptExit.unavailable}`,
      // A project's own command runs as it would in its own shell, where an unset variable is empty.
      "      set +u",
      ...step.full.body.split("\n").map((line) => (line.length === 0 ? "" : `      ${line}`)),
      "    ) ;;",
    ]),
    `    *) echo "Unknown step: $1" >&2; return ${scriptExit.usage} ;;`,
    "  esac",
    "}",
    "",
    "failed=0",
    "unavailable=0",
    "run() {",
    '  echo "== $1"',
    '  step "$1"',
    "  case $? in",
    `    ${scriptExit.passed}) echo "-- $1 passed" ;;`,
    `    ${scriptExit.unavailable}) unavailable=1; echo "-- $1 could not run" >&2 ;;`,
    '    *) failed=1; echo "-- $1 failed" >&2 ;;',
    "  esac",
    "}",
    "",
    'if [ "${1:-}" = --step ]; then',
    `  [ $# -eq 2 ] || { echo "usage: .railguard/verify.sh --step ID" >&2; exit ${scriptExit.usage}; }`,
    '  step "$2"',
    "  exit $?",
    "fi",
    // The CLI checks the complete script before dispatching individual steps.
    // Standalone CI has no engine, so compare the policy once before running the suite.
    ...(configuration ? [
      'policy=.railguard/project.yaml',
      '[ -f "$policy" ] || unavailable "Missing $policy. Run railguard sync --yes."',
      'if command -v sha256sum >/dev/null 2>&1; then hash=sha256sum',
      'elif command -v shasum >/dev/null 2>&1; then hash="shasum -a 256"',
      'else unavailable "Install sha256sum or shasum to validate $policy."',
      'fi',
      'digest=$(tr -d "\\r" < "$policy" | $hash) || unavailable "Cannot verify $policy."',
      `[ "\${digest%% *}" = "${sha256(configuration.toString().replaceAll("\r", "")).slice(7)}" ] || unavailable "Changed $policy. Run railguard sync --yes and commit the script."`,
    ] : []),
    'case "${1:-verify}" in',
    "  check)",
    ...run("check"),
    "    ;;",
    "  verify)",
    ...run("verify"),
    "    ;;",
    `  *) echo "usage: .railguard/verify.sh [check|verify] | --step ID" >&2; exit ${scriptExit.usage} ;;`,
    "esac",
    `[ "$failed" -eq 0 ] || exit ${scriptExit.failed}`,
    `[ "$unavailable" -eq 0 ] || exit ${scriptExit.unavailable}`,
    'echo "All checks passed."',
    "",
  ].join("\n");
}

/** A POSIX shell word that expands to exactly `value`. */
export function shellQuote(value: string): string {
  return /^[A-Za-z0-9_./@:=,+-]+$/u.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`;
}
