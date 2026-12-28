/** The innermost of these directories that contains a file, or null when none does. */
export function innermostRoot<Root extends string>(file: string, roots: Iterable<Root>): Root | null {
  let owner: Root | null = null;
  for (const root of roots) {
    if ((root === "." || file.startsWith(`${root}/`)) && (owner === null || owner === "." || root.length > owner.length)) owner = root;
  }
  return owner;
}
