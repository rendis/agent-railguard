import type { CatalogVerificationProfileComponent } from "../catalog/model.js";
import type { DesiredSelection, ProjectOverrides } from "../project-state/desired-state.js";
import type { ProjectUnit } from "../repository/model.js";
import { compareUtf8, componentRef, type ComponentRef, type Diagnostic } from "../shared/types.js";
import type { CheckParams, CheckStage } from "./checks.js";

export interface CheckIdentity {
  readonly id: string;
  readonly profile: ComponentRef;
  readonly check: string;
  readonly kind: string;
  readonly stage: CheckStage;
  readonly unit: string;
  /** A default test command this check also runs, in this unit only. */
  readonly covers?: string;
}

export interface PlannedCheck extends CheckIdentity {
  readonly params: CheckParams;
  readonly inputs: DesiredSelection["inputs"];
  readonly roots: readonly string[];
  readonly languages: readonly string[];
  readonly nestedUnits: readonly string[];
}

export interface VerificationPlan {
  readonly checks: readonly PlannedCheck[];
  readonly diagnostics: readonly Diagnostic[];
}

/** The units a profile judges. A profile without languages judges the repository as a whole. */
export function matchingRoots(profile: CatalogVerificationProfileComponent, units: readonly ProjectUnit[]): readonly string[] {
  const languages = profile.applies?.languages ?? [];
  if (languages.length === 0) return ["."];
  return units
    .filter(unit => unit.languages.some(language => languages.includes(language)))
    .map(unit => unit.root)
    .sort(compareUtf8);
}

/** Resolve scope and prerequisites before choosing a runner. The same plan drives CI and local checks. */
export function planVerification(
  profiles: readonly CatalogVerificationProfileComponent[],
  projectUnits: readonly ProjectUnit[],
  selected: ReadonlyMap<ComponentRef, DesiredSelection["inputs"]>,
  projects?: ProjectOverrides,
): VerificationPlan {
  const checks: PlannedCheck[] = [];
  const diagnostics: Diagnostic[] = [];
  const rootsByProfile = new Map<ComponentRef, readonly string[]>();
  const overrides = new Map(Object.entries(projects ?? {}));
  const defaults = new Set<string>();
  const missing = (ref: ComponentRef, root: string, message: string, action: string) => {
    diagnostics.push({
      code: "readiness.project", severity: "blocked", phase: "verification", subjects: [ref], location: null,
      message, evidence: [root, ref], impact: "Verification cannot cover the configured project.", action,
    });
  };
  for (const profile of [...profiles].sort((a, b) => compareUtf8(a.ref, b.ref))) {
    const languages = profile.applies?.languages ?? [];
    const roots = languages.length === 0 ? [] : matchingRoots(profile, projectUnits);
    rootsByProfile.set(profile.ref, roots);
    if (languages.length && !roots.length) {
      diagnostics.push({
        code: "readiness.scope", severity: "blocked", phase: "verification", subjects: [profile.ref], location: null,
        message: `No matching project for ${profile.ref}.`, evidence: projectUnits.map(unit => unit.root),
        impact: "The selected checks have no target.",
        action: "Run railguard status. Add the missing project manifest or remove the unused profile.",
      });
    }
    const name = profile.ref.slice(profile.ref.indexOf(":") + 1);
    const baseline = Object.fromEntries(profile.inputs.map(input => [input.id, input.default]));
    for (const unit of languages.length ? roots : ["."]) {
      const prefix = unit === "." ? "" : unit + "/";
      const nestedUnits = roots.filter(other => other !== unit && other.startsWith(prefix)).map(other => other.slice(prefix.length));
      const inputs = { ...baseline, ...selected.get(profile.ref), ...overrides.get(unit)?.inputs[profile.ref] };
      for (const check of profile.checks) {
        const { kind, stage, params } = check;
        const id = `${name}/${check.id}@${unit}`;
        const input = kind === "go-e2e" ? "packages" : params.input;
        if (typeof input === "string") {
          const value = inputs[input]?.[0];
          if (!value?.trim() || value === "disabled") {
            if (kind === "go-e2e" || kind === "command-e2e" || params.required === true) {
              missing(profile.ref, unit, `Missing ${input} for ${profile.ref} at ${unit}.`,
                `Set ${input} in .railguard/project.yaml using the project's native runner, or remove the profile. Run railguard sync --yes.`);
            }
          } else if (value === baseline[input]?.[0]) {
            defaults.add(id);
          }
        }
        checks.push({ id, profile: profile.ref, check: check.id, kind, stage, unit, params, inputs, languages, roots, nestedUnits });
      }
    }
  }

  for (const [unit, project] of overrides) {
    for (const key of Object.keys(project.inputs)) {
      const ref = componentRef(key);
      if (!rootsByProfile.get(ref)?.includes(unit)) {
        missing(ref, unit, `No active ${key} matches project '${unit}'.`,
          "Select a matching stack profile and project root in .railguard/project.yaml, then run railguard sync --yes.");
      }
    }
  }

  // Only the catalog can partition a suite or declare that one check runs another.
  // Project commands keep their original arguments and always run independently.
  const byId = new Map(checks.map(check => [check.id, check]));
  const planned = checks.map(check => {
    const { separate_suite, exclude_args, input, includes_test } = check.params;
    if (typeof separate_suite === "string" && typeof exclude_args === "string" && typeof input === "string" &&
        defaults.has(check.id) && defaults.has(`${separate_suite}@${check.unit}`)) {
      check = { ...check, inputs: { ...check.inputs, [input]: [`${check.inputs[input]![0]} ${exclude_args}`] } };
    }
    if (typeof includes_test !== "string") return check;
    const covers = `${includes_test}@${check.unit}`;
    const test = byId.get(covers);
    if (check.kind === "command-coverage" && test?.kind === "command" &&
        defaults.has(check.id) && defaults.has(covers)) return { ...check, covers };
    if (check.kind === "go-coverage" && test?.kind === "go-test" && test.params.race !== true &&
        check.inputs.branch_min?.[0] === "disabled" &&
        check.inputs.test_packages?.join("\0") === test.inputs.test_packages?.join("\0")) {
      return { ...check, covers };
    }
    return check;
  });
  return { checks: planned, diagnostics };
}

/** Decide equivalence after scope selection. Coverage of zero changed sources runs no test. */
export function checksForStage<T extends CheckIdentity>(
  checks: readonly T[],
  stage: CheckStage,
  runs: (check: T) => boolean = () => true,
): T[] {
  const selected = checks.filter(check => stage === "verify" || check.stage === stage);
  const covered = new Set(selected.flatMap(check => check.covers && runs(check) ? [check.covers] : []));
  return selected.filter(check => !covered.has(check.id));
}
