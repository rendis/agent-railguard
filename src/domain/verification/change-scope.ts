import type { ProjectUnit } from "../repository/model.js";
import { changesForUnit, inheritsChange, type ChangeSet } from "./checks.js";
import type { PlannedCheck } from "./plan.js";

interface Impact {
  readonly changes: ChangeSet;
  readonly touched: boolean;
  readonly inherited: boolean;
}

/** One scope calculation for every unit and stack, shared by all its checks. */
export function changeScope(changes: ChangeSet, units: readonly ProjectUnit[]) {
  const byRoot = new Map(units.map(unit => [String(unit.root), unit]));
  const all = [...byRoot.keys()];
  const cache = new Map<string, Map<string, Impact>>();

  return ({ unit, roots, languages }: PlannedCheck): Impact => {
    if (!roots.length) return { changes, touched: touches(changes, unit), inherited: false };
    const key = languages.join("\0");
    const cached = cache.get(key);
    if (cached) return cached.get(unit)!;

    const impacts = new Map<string, Impact>();
    const surroundings = { above: roots, units: all, languages };
    const consumers = new Map<string, string[]>();
    const affected = new Set<string>();

    // Both sets grow during iteration. Visit each dependency once, even across stacks.
    const projects = new Set(roots);
    for (const root of projects) {
      for (const dependency of byRoot.get(root)?.dependsOn ?? []) {
        projects.add(dependency);
        const dependents = consumers.get(dependency) ?? [];
        dependents.push(root);
        consumers.set(dependency, dependents);
      }
      const local = changesForUnit(changes, root, roots);
      const direct = touches(local, root);
      const inherited = !direct && inheritsChange(changes, root, surroundings);
      if (direct || inherited) affected.add(root);
      impacts.set(root, { changes: local, touched: direct || inherited, inherited });
    }
    for (const root of affected) {
      for (const consumer of consumers.get(root) ?? []) {
        const impact = impacts.get(consumer)!;
        if (impact.touched) continue;
        affected.add(consumer);
        impacts.set(consumer, { changes: impact.changes, touched: true, inherited: true });
      }
    }
    cache.set(key, impacts);
    return impacts.get(unit)!;
  };
}

function touches(changes: ChangeSet, root: string): boolean {
  if (root === ".") return changes.files.size > 0 || changes.deleted.length > 0;
  const prefix = root + "/";
  for (const path of changes.files.keys()) if (path.startsWith(prefix)) return true;
  return changes.deleted.some(path => path.startsWith(prefix));
}
