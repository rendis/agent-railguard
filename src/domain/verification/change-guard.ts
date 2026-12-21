/**
 * Converts a repository glob to an anchored expression: `*` and `?` stay inside one path segment,
 * `**` crosses segments, and a pattern without `/` matches a file name at any depth.
 */
export function globToRegExp(glob: string): RegExp {
  const pattern = glob.includes("/") ? glob : `**/${glob}`;
  let source = "";
  for (let index = 0; index < pattern.length; index += 1) {
    const character = pattern[index] as string;
    if (character === "*" && pattern[index + 1] === "*") {
      const slash = pattern[index + 2] === "/";
      source += slash ? "(?:.*/)?" : ".*";
      index += slash ? 2 : 1;
    } else if (character === "*") {
      source += "[^/]*";
    } else if (character === "?") {
      source += "[^/]";
    } else {
      source += character.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`^${source}$`, "su");
}

export function compileGlobs(globs: readonly string[]): (path: string) => boolean {
  const patterns = globs.map(globToRegExp);
  return path => patterns.some(pattern => pattern.test(path));
}

/** Count text lines in whole-file fallbacks without allocating one string per line. */
export function textLineCount(content: Uint8Array): number {
  // Git treats a NUL in the first 8000 bytes as binary.
  if (!content.length || content.subarray(0, 8000).includes(0)) return 0;
  let count = content.at(-1) === 10 ? 0 : 1;
  for (const byte of content) if (byte === 10) count++;
  return count;
}

type Level = "block" | "warn" | "off";
type Policy = Record<"protected-config" | "test-deleted" | "change-size", Level>;

export function findingPolicy(entries: readonly string[]): Policy | null {
  const policy: Policy = { "protected-config": "block", "test-deleted": "warn", "change-size": "warn" };
  const seen = new Set<string>();
  for (const entry of entries) {
    const [kind, level, extra] = entry.split("=");
    if (kind !== "protected-config" && kind !== "test-deleted" && kind !== "change-size") return null;
    if (level !== "block" && level !== "warn" && level !== "off") return null;
    if (extra !== undefined || seen.has(kind)) return null;
    seen.add(kind);
    policy[kind] = level;
  }
  return policy;
}
