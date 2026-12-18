import { isAbsolute, posix, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

/** A tool's report could not be read: it is missing, malformed or not the format it claims. */
export class UnreadableReportError extends Error {
  public constructor(format: string, reason: string) {
    super(`Unreadable ${format} report: ${reason}`);
    this.name = "UnreadableReportError";
  }
}

/**
 * The unit-relative POSIX path of a file a report names, or `null` when it lies outside the unit.
 * Reports name files as paths relative to where the tool ran (the unit root), absolute paths or
 * `file:` URIs.
 */
export function unitRelativePath(name: string, unitDir: string): string | null {
  const absolute = name.startsWith("file:") ? fileURLToPath(name) : isAbsolute(name) ? name : resolve(unitDir, name);
  const path = relative(unitDir, absolute);
  if (path === "" || path === ".." || path.startsWith(`..${sep}`) || isAbsolute(path)) return null;
  return path.split(sep).join(posix.sep);
}
