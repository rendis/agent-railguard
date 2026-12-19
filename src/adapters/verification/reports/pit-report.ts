import { posix } from "node:path";
import type { SurvivingMutant } from "./mutation-report.js";
import { UnreadableReportError } from "./report-paths.js";
import { children, parseXmlReport, text } from "./xml-report.js";

/**
 * Reads PIT's XML report (`mutations.xml`), the mutation format of the JVM, and returns its
 * surviving mutants: those the tests did not kill (`SURVIVED`) or that no test ran
 * (`NO_COVERAGE`); PIT counts a timed-out mutant as detected. A mutant names its source by file
 * name and class, so `sourceRoot` (such as `src/main/java`) and the class's package place it in the
 * unit.
 */
export function readPitReport(xml: string, sourceRoot: string): SurvivingMutant[] {
  const root = parseXmlReport("PIT", xml, ["mutation"]).mutations;
  if (root === undefined) throw new UnreadableReportError("PIT", "no mutations element");
  const survivors: SurvivingMutant[] = [];
  for (const mutation of children(root, "mutation")) {
    const status = text(mutation, "status");
    if (status !== "SURVIVED" && status !== "NO_COVERAGE") continue;
    const file = text(mutation, "sourceFile");
    const owner = text(mutation, "mutatedClass") ?? "";
    if (file === undefined) continue;
    const pkg = owner.includes(".") ? owner.slice(0, owner.lastIndexOf(".")).replaceAll(".", "/") : "";
    survivors.push({
      path: posix.normalize(posix.join(sourceRoot, pkg, file)),
      line: Number(text(mutation, "lineNumber") ?? 0),
      mutator: (text(mutation, "mutator") ?? "unknown").split(".").at(-1) ?? "unknown",
      status: status === "SURVIVED" ? "Survived" : "NoCoverage",
      ...(text(mutation, "description") === undefined ? {} : { replacement: text(mutation, "description")! }),
    });
  }
  return survivors.sort((left, right) => left.path.localeCompare(right.path) || left.line - right.line);
}
