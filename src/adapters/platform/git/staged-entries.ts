import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execute = promisify(execFile);

export const stagedDiff = ["diff", "--cached", "--ita-invisible-in-index"] as const;

/**
 * Compare with the repository's empty tree without writing it or refreshing the index.
 * ls-files --stage cannot distinguish intent-to-add from a staged empty file.
 */
export async function stagedEntries(root: string, maxBuffer = Infinity) {
  const options = { cwd: root, timeout: 60_000, windowsHide: true };
  const hash = execute("git", ["hash-object", "-t", "tree", "--stdin"], options);
  hash.child.stdin?.end();
  const empty = (await hash).stdout.trim();
  const { stdout } = await execute("git", [
    ...stagedDiff, "--raw", "-z", "--no-abbrev", "--no-ext-diff", "--no-color",
    "--ignore-submodules=none", empty, "--",
  ], { ...options, maxBuffer, encoding: "buffer" });
  const records = new TextDecoder("utf8", { fatal: true, ignoreBOM: true }).decode(stdout).split("\0");
  const entries = [];
  for (let i = 0; i < records.length - 1; i += 2) {
    const [, mode, , oid, status] = records[i]!.split(" ");
    const path = records[i + 1];
    if (status !== "A" || !mode || !oid || !path) throw new Error("Unresolved Git index");
    entries.push({ path, mode, oid });
  }
  return entries;
}
