import type { CheckOutcome } from "./checks.js";

/** One test that reports a result of its own: a parent whose subtests report is not one. */
export interface TestCase {
  /** Stable name of the test, such as its suite and name. */
  readonly id: string;
  readonly status: "passed" | "failed" | "skipped";
  /** Why a skipped or failed test did not pass, when the tool says. */
  readonly reason?: string;
}

/**
 * The tests a run reported, whatever tool ran them. `silentSuites` counts suites that ran and
 * reported no test at all, such as a Go package whose `TestMain` returned before its tests.
 */
export interface TestRun {
  readonly cases: readonly TestCase[];
  readonly silentSuites: number;
}

/**
 * The end-to-end rule: the suites pass only when at least one end-to-end test passed. A run whose
 * every test skipped, or that ran no test, proves nothing about the product, so it is never a pass.
 */
export function endToEndOutcome(input: {
  /** Whether the runner exited without failure. */
  readonly succeeded: boolean;
  readonly run: TestRun;
  /** Where the suites live, for messages: packages, projects or directories. */
  readonly where: string;
  /** In the stack's terms: what to do when the suites hold no test, and why a suite can stay silent. */
  readonly hints: { readonly noTest: string; readonly silent: string };
  /** The runner's output, shown when it failed. */
  readonly output: readonly string[];
}): CheckOutcome {
  const { run, where } = input;
  if (!input.succeeded) return outcome("failed", "End-to-end suites failed", input.output);
  const passed = run.cases.filter((test) => test.status === "passed").length;
  const skipped = run.cases
    .filter((test) => test.status === "skipped")
    .map((test) => `${test.id}: skipped${test.reason === undefined ? "" : `: ${test.reason}`}`);
  if (passed === 0 && skipped.length === 0 && run.silentSuites > 0) {
    return outcome("unavailable", `No end-to-end test ran in ${where}`, [input.hints.silent]);
  }
  if (passed === 0 && skipped.length === 0) {
    return outcome("failed", `No end-to-end test ran in ${where}`, [input.hints.noTest]);
  }
  if (passed === 0) return outcome("unavailable", `Every end-to-end test in ${where} was skipped`, skipped);
  return outcome(
    "passed",
    `End-to-end suites passed for ${where}: ${passed} test(s)` +
      (skipped.length === 0 ? "" : `, ${skipped.length} skipped`),
    skipped,
  );
}

function outcome(status: CheckOutcome["status"], summary: string, details: readonly string[]): CheckOutcome {
  return { status, summary, details };
}
