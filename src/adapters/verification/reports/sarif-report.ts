import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { UnreadableReportError, unitRelativePath } from "./report-paths.js";

/** A finding a static-analysis tool reported, located in the unit when it names a file there. */
export interface ReportFinding {
  readonly tool: string;
  readonly rule: string;
  readonly level: "error" | "warning" | "note" | "none";
  readonly message: string;
  readonly path?: string;
  readonly line?: number;
}

interface SarifLocation {
  physicalLocation?: { artifactLocation?: { uri?: string; uriBaseId?: string }; region?: { startLine?: number } };
}

interface SarifRun {
  tool?: { driver?: { name?: string } };
  originalUriBaseIds?: Record<string, { uri?: string }>;
  results?: Array<{ ruleId?: string; level?: string; message?: { text?: string }; locations?: SarifLocation[] }>;
}

/**
 * Reads a SARIF 2.1.0 log, the OASIS standard for static-analysis results that golangci-lint,
 * ruff, oxlint, knip, Semgrep and the JVM analyzers write. A result without a level is a warning,
 * SARIF's default. Relative URIs resolve against their `uriBaseId` or the unit root.
 */
export function readSarifReport(json: string, unitDir: string): ReportFinding[] {
  let log: { version?: string; runs?: SarifRun[] };
  try {
    log = JSON.parse(json) as typeof log;
  } catch (error) {
    throw new UnreadableReportError("SARIF", error instanceof Error ? error.message : String(error));
  }
  if (log.version !== "2.1.0" || !Array.isArray(log.runs)) {
    throw new UnreadableReportError("SARIF", "not a SARIF 2.1.0 log");
  }
  const findings: ReportFinding[] = [];
  for (const run of log.runs) {
    const tool = run.tool?.driver?.name ?? "unknown";
    for (const result of run.results ?? []) {
      const location = result.locations?.[0]?.physicalLocation;
      const uri = location?.artifactLocation?.uri;
      const base = location?.artifactLocation?.uriBaseId;
      const baseUri = base === undefined ? undefined : run.originalUriBaseIds?.[base]?.uri;
      const name = uri === undefined
        ? undefined
        : baseUri === undefined || uri.startsWith("file:")
          ? uri
          : resolve(baseUri.startsWith("file:") ? fileURLToPath(baseUri) : baseUri, decodeURIComponent(uri));
      const path = name === undefined ? null : unitRelativePath(name.startsWith("file:") ? name : decodeURIComponent(name), unitDir);
      const line = location?.region?.startLine;
      findings.push({
        tool,
        rule: result.ruleId ?? "unknown",
        level: level(result.level),
        message: result.message?.text ?? "",
        ...(path === null ? {} : { path }),
        ...(typeof line === "number" ? { line } : {}),
      });
    }
  }
  return findings;
}

function level(value: string | undefined): ReportFinding["level"] {
  return value === "error" || value === "note" || value === "none" ? value : "warning";
}
