import type { TestCase, TestRun } from "../../../domain/verification/test-run.js";
import { UnreadableReportError } from "./report-paths.js";
import { children, parseXmlReport, text, type XmlNode } from "./xml-report.js";

/**
 * Reads a JUnit XML report, the de facto test-result format that pytest, Vitest, Playwright, Maven
 * Surefire and cargo-nextest write. Every `testcase` is a test of its own; one with `failure` or
 * `error` failed, one with `skipped` skipped.
 */
export function readJunitReport(xml: string): TestRun {
  const root = parseXmlReport("JUnit", xml, ["testsuite", "testcase", "failure", "error", "skipped"]);
  const suites = root.testsuites === undefined ? root : root.testsuites;
  if (root.testsuites === undefined && root.testsuite === undefined) {
    throw new UnreadableReportError("JUnit", "no testsuites or testsuite element");
  }
  const cases: TestCase[] = [];
  const visit = (suite: XmlNode) => {
    for (const test of children(suite, "testcase")) cases.push(testCase(test));
    for (const nested of children(suite, "testsuite")) visit(nested);
  };
  for (const suite of children(suites, "testsuite")) visit(suite);
  return { cases, silentSuites: 0 };
}

function testCase(test: XmlNode): TestCase {
  const name = text(test, "name") ?? "";
  const suite = text(test, "classname");
  const id = suite === undefined || suite === "" ? name : `${suite} ${name}`;
  const problem = [...children(test, "failure"), ...children(test, "error")][0];
  if (problem !== undefined) return withReason({ id, status: "failed" }, problem);
  const skip = children(test, "skipped")[0];
  if (skip !== undefined) return withReason({ id, status: "skipped" }, skip);
  return { id, status: "passed" };
}

function withReason(test: TestCase, node: XmlNode): TestCase {
  const reason = (text(node, "message") ?? text(node, "#text") ?? "").split("\n")[0]?.trim() ?? "";
  return reason === "" ? test : { ...test, reason };
}
