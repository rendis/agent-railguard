import { relative, sep } from "node:path";

/** Whether `candidate` is `root` or lies under it. Both paths must be absolute and resolved. */
export function isWithin(root: string, candidate: string): boolean {
  const difference = relative(root, candidate);
  return difference === "" || (
    difference !== ".." &&
    !difference.startsWith(`..${sep}`) &&
    !difference.startsWith(sep)
  );
}
