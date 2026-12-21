import { posix } from "node:path";
import { XMLParser, XMLValidator } from "fast-xml-parser";
import { UnreadableReportError, type SurvivingMutant } from "./mutation-report.js";

// org.pitest.mutationtest.DetectionStatus.isDetected() determines the XML flag.
const detectedStatuses = new Set(["KILLED", "TIMED_OUT", "NON_VIABLE", "MEMORY_ERROR", "RUN_ERROR", "EQUIVALENT"]);
const undetectedStatuses = new Set(["SURVIVED", "NO_COVERAGE", "NOT_STARTED", "STARTED"]);

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@",
  parseTagValue: false,
  isArray: name => name === "mutation",
});

/** PIT reports the source file and its JVM class. Reconstruct the unit path before filtering changed lines. */
export function readPitReport(xml: string, sourceRoot: string): SurvivingMutant[] {
  const valid = XMLValidator.validate(xml);
  if (valid !== true) throw new UnreadableReportError("PIT", `${valid.err.msg} (line ${valid.err.line})`);
  let root: unknown;
  try {
    root = parser.parse(xml).mutations;
  } catch (error) {
    throw new UnreadableReportError("PIT", error instanceof Error ? error.message : String(error));
  }
  if (root === undefined) throw new UnreadableReportError("PIT", "no mutations element");
  // A genuinely empty report is valid. A wrapper around other reports would hide their mutants.
  if (root === "") return [];
  if (!root || typeof root !== "object" || Object.keys(root).some((key) => key !== "mutation" && !key.startsWith("@"))) {
    throw new UnreadableReportError("PIT", "expected only mutation elements directly inside mutations");
  }
  const survivors: SurvivingMutant[] = [];
  for (const mutation of "mutation" in root ? root.mutation as Record<string, unknown>[] : []) {
    const text = (key: string) => typeof mutation[key] === "string" ? mutation[key] : undefined;
    if (hasNestedMutation(mutation)) throw new UnreadableReportError("PIT", "a mutation cannot contain another mutation");
    const detected = text("@detected");
    const status = text("@status") ?? "";
    const expected = detectedStatuses.has(status);
    if (!expected && !undetectedStatuses.has(status)) {
      throw new UnreadableReportError("PIT", "missing or unknown mutation status");
    }
    if (detected !== String(expected)) {
      throw new UnreadableReportError("PIT", `expected detected='${expected}' for ${status}`);
    }
    if (detected === "true") continue;
    const file = text("sourceFile");
    const owner = text("mutatedClass");
    const line = Number(text("lineNumber"));
    if (!file || !owner || !Number.isSafeInteger(line) || line < 1) {
      throw new UnreadableReportError("PIT", "an undetected mutation needs sourceFile, mutatedClass and a positive lineNumber");
    }
    const pkg = owner.includes(".") ? owner.slice(0, owner.lastIndexOf(".")).replaceAll(".", "/") : "";
    const replacement = text("description");
    survivors.push({
      path: posix.join(sourceRoot, pkg, file),
      line,
      mutator: (text("mutator") ?? "unknown").split(".").at(-1) ?? "unknown",
      status: status === "NO_COVERAGE" ? "NoCoverage" : "Survived",
      ...(replacement === undefined ? {} : { replacement }),
    });
  }
  return survivors.sort((left, right) => left.path.localeCompare(right.path) || left.line - right.line);
}

function hasNestedMutation(node: unknown): boolean {
  return node !== null && typeof node === "object" &&
    Object.entries(node).some(([name, value]) => name === "mutation" || name === "mutations" || hasNestedMutation(value));
}
