import { join } from "node:path";
import type { CatalogSnapshot, CatalogVerificationProfileComponent } from "../domain/catalog/model.js";
import { changeScope } from "../domain/verification/change-scope.js";
import { changedSources } from "../domain/verification/coverage.js";
import { checksForStage, matchingRoots, planVerification, type CheckIdentity, type PlannedCheck } from "../domain/verification/plan.js";
import { DefaultResolver } from "../domain/resolution/resolver.js";
import { compareUtf8, componentRef, relativePosixPath, type ComponentRef, type Diagnostic } from "../domain/shared/types.js";
import { DesiredStateModule, selectionRefs, type DesiredSelection, type ProjectOverrides } from "../domain/project-state/desired-state.js";
import {
  changedFilesInUnit,
  processDetails,
  type FullCheck,
  type ChangeSet,
  type ChangeSetReader,
  type CheckOutcome,
  type CheckProvider,
  type CheckStage,
  type MissingTool,
  type ProcessResult,
} from "../domain/verification/checks.js";
import {
  fullSteps,
  renderVerifyScript,
  scriptExit,
  skippedStep,
  verifyScriptPath,
  type VerifyScript,
} from "../domain/verification/verify-script.js";
import type { UnreadableProject } from "../domain/repository/model.js";
import type { MissingRequirement, VerificationScan } from "./model.js";

const guardProfiles = [componentRef("verification-profile:change-guard"), componentRef("verification-profile:secret-guard")];

export interface VerificationRequest {
  readonly root: string;
  readonly stage: CheckStage;
  /** Judge only what changed relative to the base instead of every project unit completely. */
  readonly changed: boolean;
  /** With `changed`, judge only what is staged for the next commit, as a pre-commit hook does. */
  readonly staged?: boolean;
  readonly base?: string;
  readonly gitHook?: GitHook;
  /** Pass without judging anything when the policy turns `gitHook` off. */
  readonly ifEnabled?: boolean;
  readonly signal?: AbortSignal;
}
export type GitHook = "pre-commit" | "pre-push";

export interface CheckResult {
  readonly profile: ComponentRef;
  readonly check: string;
  readonly kind: string;
  readonly unit: string;
  readonly outcome: CheckOutcome;
}

export type VerificationVerdict = "passed" | "failed" | "blocked";

export interface VerificationReport {
  readonly stage: CheckStage;
  readonly mode: "changed" | "staged" | "full";
  readonly base: string | null;
  readonly baseRef: string | null;
  readonly verdict: VerificationVerdict;
  readonly results: readonly CheckResult[];
  readonly diagnostics: readonly Diagnostic[];
}

export type VerificationProgress = (
  event:
    | { readonly type: "started"; readonly profile: ComponentRef; readonly check: string; readonly unit: string }
    | { readonly type: "completed"; readonly result: CheckResult },
) => void;

export interface VerificationDependencies {
  readonly scan: (root: string, staged: boolean) => Promise<VerificationScan>;
  readonly changeSets: ChangeSetReader;
  readonly providers: readonly CheckProvider[];
  readonly script: VerifyScript;
  readonly withStagedCheckout: (root: string, run: (directory: string) => Promise<void>) => Promise<void>;
  readonly unstaged: (root: string) => Promise<readonly string[]>;
  readonly hasExecutable: (name: string) => Promise<boolean>;
  /** How many checks of a `changed` run may run at once; 1 by default. */
  readonly concurrency?: number;
}

/**
 * Runs the checks of every selected verification profile. `check` runs the fast stage; `verify`
 * runs both stages. With `changed`, each check judges only what the change touched; without it,
 * every step of the repository's verify script runs, the same steps CI runs.
 */
export class VerificationService {
  readonly #dependencies: VerificationDependencies;
  readonly #providers: ReadonlyMap<string, CheckProvider>;

  public constructor(dependencies: VerificationDependencies) {
    this.#dependencies = dependencies;
    this.#providers = new Map(
      dependencies.providers.flatMap((provider) => provider.kinds.map((kind) => [kind, provider] as const)),
    );
  }

  /** The tools the selected checks need and cannot find, without running a check. */
  public async missingTools(root: string): Promise<readonly MissingRequirement[]> {
    const scan = await this.#dependencies.scan(root, false);
    if (scan.kind === "blocked" || scan.desired === null) return [];
    const active = new Set(scan.resolution?.components.map(component => component.ref) ?? selectionRefs(scan.desired.state.selections).direct);
    const { profiles, plan } = applicable(scan, active, new Map(scan.desired.state.selections.map(({ ref, inputs }) => [ref, inputs])));
    // An unusable selection is reported as such: what it needs is not known yet.
    if (plan.diagnostics.length > 0) return [];
    const found = new Map<string, { readonly action: string; readonly users: string[] }>();
    const report = ({ tool, action }: MissingTool, user: string) => {
      const entry = found.get(tool) ?? { action, users: [] };
      entry.users.push(user);
      found.set(tool, entry);
    };
    const blockedProfiles = new Set<ComponentRef>();
    const matched = profiles.filter(({ ref }) => plan.checks.some(({ profile }) => profile === ref));
    for (const tool of [...new Set(matched.flatMap(({ executables }) => executables))].sort(compareUtf8)) {
      if (await this.#dependencies.hasExecutable(tool)) continue;
      for (const { ref } of matched.filter(({ executables }) => executables.includes(tool))) {
        blockedProfiles.add(ref);
        report({ tool, action: `Install ${tool}.` }, profileName(ref));
      }
    }
    const checks = plan.checks.filter(({ profile }) => !blockedProfiles.has(profile));
    const limit = Math.max(1, this.#dependencies.concurrency ?? 1);
    const { shared } = scan;
    for (let start = 0; start < checks.length; start += limit) {
      const batch = checks.slice(start, start + limit);
      const missing = await Promise.all(batch.map(({ kind, unit, params, inputs }) => this.#providers.get(kind)?.missing?.(kind, {
        repositoryRoot: scan.snapshot.realRoot, unitRoot: unit, params, inputs,
        changes: { base: null, baseRef: null, files: new Map(), deleted: [], staged: false },
        ...(shared === undefined ? {} : { sharedConfiguration: shared.directory }),
      })));
      batch.forEach(({ profile, check, unit }, index) => {
        const lacking = missing[index];
        if (lacking) report(lacking, `${profileName(profile)}/${check} [${unit}]`);
      });
    }
    return [...found].map(([tool, { action, users }]) => ({ tool, action, users }));
  }

  public async run(
    request: VerificationRequest,
    progress: VerificationProgress = () => undefined,
  ): Promise<VerificationReport> {
    const mode = !request.changed ? "full" : request.staged === true ? "staged" : "changed";
    let scan: VerificationScan;
    try {
      scan = await this.#dependencies.scan(request.root, request.staged === true);
    } catch (error) {
      return blocked(request.stage, mode, [changeSetDiagnostic(error)]);
    }
    if (scan.kind === "blocked") return blocked(request.stage, mode, scan.diagnostics);
    if (scan.desired === null) {
      return blocked(request.stage, mode, [notInitializedDiagnostic()]);
    }
    const blockers = scan.diagnostics.filter(d => d.severity === "blocked" || d.severity === "failed");
    if (blockers.length) return blocked(request.stage, mode, blockers);
    const root = scan.snapshot.realRoot;
    const { selections } = scan.desired.state;
    const selected = new Map(selections.map(selection => [selection.ref, selection.inputs]));
    const active = new Set(scan.resolution?.components.map(component => component.ref) ?? selectionRefs(selections).direct);
    const units = scan.assessment.projectUnits;
    if (request.ifEnabled === true && request.gitHook !== undefined && !await this.#enabled(request.gitHook, active, scan)) {
      return {
        stage: request.stage, mode, base: null, baseRef: null, verdict: "passed", results: [],
        diagnostics: [hookOffDiagnostic(request.gitHook, scan.shared?.file ?? join(root, ".railguard/project.yaml"))],
      };
    }
    let changes: ChangeSet;
    let dirty: readonly string[] = [];
    try {
      const comparison = request.base ?? (request.gitHook === "pre-commit" && request.staged ? "HEAD" : undefined);
      changes = await this.#dependencies.changeSets.read(root, comparison, {
        staged: request.staged === true, push: request.gitHook === "pre-push",
      });
      if (request.staged) dirty = await this.#dependencies.unstaged(root);
      if (dirty.includes(".railguard/project.yaml")) throw new Error("The project configuration differs from the index.");
      // A change cannot weaken the guard that judges it, even by dropping its pack.
      const base = await this.#baseSelections(root, changes.base, scan.catalog);
      const prior = resolved(base, scan);
      for (const ref of guardProfiles) {
        if (!prior.has(ref)) continue;
        active.add(ref);
        selected.set(ref, base.find(s => s.ref === ref)?.inputs ?? {});
      }
    } catch (error) {
      return blocked(request.stage, mode, [changeSetDiagnostic(error)]);
    }

    const { shared } = scan;
    const { judged, profiles, unmatched, plan } = applicable(scan, active, selected);
    // Without its manifest a project looks like one that is not there.
    const unreadable = scan.assessment.unreadable.filter(({ language }) => judged.some(({ applies }) => applies?.languages?.includes(language)));
    if (unreadable.length > 0) return blocked(request.stage, mode, unreadable.map(unreadableProjectDiagnostic));
    if (plan.diagnostics.length) {
      return blocked(request.stage, mode, shared === undefined ? plan.diagnostics
        : plan.diagnostics.map(d => ({ ...d, action: `Set it in ${shared.file}${
          shared.exceptionFile === undefined ? "" : `, or for this repository alone in ${shared.exceptionFile}`}.` })));
    }
    const notes = shared === undefined ? [] : [sharedPolicyDiagnostic(shared, judged.filter(profile => !profiles.includes(profile)), unmatched)];
    if (shared !== undefined && judged.length > 0 && profiles.length === 0) {
      return {
        stage: request.stage, mode, base: changes.base, baseRef: changes.baseRef, verdict: "passed", diagnostics: notes,
        results: judged.map(({ ref: profile }) => ({
          profile, check: "scope", kind: "scope", unit: ".",
          outcome: { status: "skipped", summary: "No matching project in this repository", details: [] },
        })),
      };
    }
    if (!profiles.length) return blocked(request.stage, mode, [{
      code: "readiness.scope", severity: "blocked", phase: "verification", subjects: [], location: null,
      message: "No verification profile is selected.", evidence: [], impact: "No check can run.",
      action: "Run railguard status and use railguard init to select a verification profile.",
    }]);

    let body: string | undefined;
    let candidates: readonly (PlannedCheck & { full?: FullCheck })[] = plan.checks;
    if (!request.changed) {
      const steps = fullSteps(plan, this.#dependencies.providers, shared?.directory);
      if (shared !== undefined) body = renderVerifyScript(steps, plan.diagnostics, undefined, true) ?? undefined;
      const expected = shared !== undefined ? null : renderVerifyScript(steps, plan.diagnostics, scan.desired.bytes);
      if (expected !== null) {
        const actual = await this.#dependencies.script.read(root);
        if (actual !== expected) return blocked(request.stage, mode, [staleScriptDiagnostic(actual === null)]);
      }
      candidates = steps;
    }

    const scope = changeScope(changes, units);
    const unstaged = dirty.length ? changeScope({
      ...changes, files: new Map(dirty.map(path => [path, "all" as const])), deleted: [],
    }, units) : null;
    const excluded = (check: PlannedCheck) => request.gitHook && check.inputs.git_hooks &&
      !check.inputs.git_hooks.includes(request.gitHook);
    const checks = checksForStage(candidates, request.stage, check => {
      if (excluded(check)) return false;
      if (check.full) return check.full.kind === "script";
      // Changed Go coverage may run fewer packages than the ordinary test step.
      return check.kind === "command-coverage" && changedSources(changedFilesInUnit(scope(check).changes, check.unit),
        check.params.sources, check.inputs.coverage_exclude).size > 0;
    });
    const jobs: Job[] = [];
    let isolate = false;
    for (const check of checks) {
      const { profile, unit, kind, params, inputs, full } = check;
      const guard = isGuard(kind);
      const history = kind === "secret-exposure" && changes.head && changes.head !== changes.base;
      const executes = full?.kind === "script" || history || scope(check).touched;
      const skip = excluded(check) ? "Not selected for " + request.gitHook
        : !executes ? full?.reason ?? "No change in this project unit" : null;
      if (!skip && !guard && dirty.length) {
        // Extra consumers still run in the isolated checkout. Only directly edited
        // units need the partial-staging check against their own inputs.
        if (!scope(check).inherited && unstaged?.(check).touched) {
          return blocked(request.stage, mode, [changeSetDiagnostic(new Error(
            `The working tree differs from the index for ${profile} at ${unit} or one of its dependencies.`,
          ))]);
        }
        isolate = true;
      }
      jobs.push({
        check,
        phase: guard ? "guard" : !request.changed || params.exclusive === true ? "serial" : "parallel",
        run: async directory => {
          if (skip) return { status: "skipped", summary: skip, details: [] };
          if (full?.kind === "script") {
            return stepOutcome(check, await this.#dependencies.script.step(root, check.id, request.signal, body));
          }
          const impact = scope(check);
          return this.#run(kind, {
            repositoryRoot: directory, unitRoot: unit, nestedUnits: check.nestedUnits, roots: check.roots, inputs, params, changes: impact.changes,
            ...(impact.inherited ? { inheritedChange: true } : {}),
            ...(shared === undefined ? {} : { sharedConfiguration: shared.directory }),
            ...(shared?.directory === join(root, ".railguard", "repositories") ? { governsRepositories: true } : {}),
            ...(request.signal === undefined ? {} : { signal: request.signal }),
          });
        },
      });
      if (!request.changed && request.stage === "verify" && !excluded(check) &&
          (kind === "go-e2e" || kind === "command-e2e") &&
          inputs.ecosystem_command?.length && inputs.ecosystem_command[0] !== "disabled") {
        jobs.push({
          phase: "serial",
          check: { ...check, check: "ecosystem", kind: "command-e2e" },
          run: () => this.#run("command-e2e", {
            repositoryRoot: root, unitRoot: unit, inputs, changes, inheritedChange: true,
            params: { ...params, input: "ecosystem_command", report: "{reports}/junit.xml" },
            ...(request.signal === undefined ? {} : { signal: request.signal }),
          }),
        });
      }
    }

    // A tool may write to the workspace. Judge Git inputs first, before running project code.
    let results: CheckResult[];
    try {
      results = await runJobs(jobs, progress, this.#dependencies.concurrency ?? 1, root,
        isolate ? this.#dependencies.withStagedCheckout : undefined);
    } catch (error) {
      return blocked(request.stage, mode, [changeSetDiagnostic(error)]);
    }
    return { stage: request.stage, mode, base: changes.base, baseRef: changes.baseRef, verdict: verdict(results), results,
      diagnostics: shared === undefined ? notes : notes.map(note => ({ ...note, action: shared.exceptionFile === undefined ? null : ownCommands(checks, results, shared.exceptionFile) })) };
  }

  /** A commit cannot turn off the hook that judges it: the last one decides too. */
  async #enabled(event: GitHook, active: ReadonlySet<ComponentRef>, scan: VerificationScan & { kind: "ready" }): Promise<boolean> {
    const selects = (refs: ReadonlySet<ComponentRef>) =>
      scan.catalog.components.some(component => component.kind === "git-gate" && component.event === event && refs.has(component.ref));
    if (selects(active) || scan.shared !== undefined && scan.shared.file !== join(scan.snapshot.realRoot, ".railguard/project.yaml")) return selects(active);
    try {
      return selects(resolved(await this.#baseSelections(scan.snapshot.realRoot, "HEAD", scan.catalog), scan));
    } catch {
      return true; // Whatever is wrong with it, the checks report it.
    }
  }

  async #baseSelections(
    root: string,
    revision: string | null,
    catalog: CatalogSnapshot,
  ): Promise<readonly DesiredSelection[]> {
    if (revision === null) return [];
    const source = await this.#dependencies.changeSets.show(root, revision, ".railguard/project.yaml");
    if (source === null) return [];
    const desired = new DesiredStateModule().evaluate({ kind: "base", source, guards: guardProfiles }, catalog);
    if (desired.kind !== "ready") throw new Error("Invalid base policy in .railguard/project.yaml");
    return desired.state.selections;
  }

  async #run(kind: string, request: Parameters<CheckProvider["run"]>[1]): Promise<CheckOutcome> {
    const provider = this.#providers.get(kind);
    if (provider === undefined) {
      return { status: "unavailable", summary: `This railguard version has no provider for ${kind}`, details: [] };
    }
    try {
      return await provider.run(kind, request);
    } catch (error) {
      return {
        status: "unavailable",
        summary: `The ${kind} check could not run`,
        details: [error instanceof Error ? error.message : String(error)],
      };
    }
  }
}

/** The profiles that judge this repository, and what each of them checks. */
function applicable(
  scan: VerificationScan & { kind: "ready" }, active: ReadonlySet<ComponentRef>, selected: Parameters<typeof planVerification>[2],
) {
  const units = scan.assessment.projectUnits;
  const projects = scan.desired?.state.projects;
  const judged = scan.catalog.components.filter(
    (c): c is CatalogVerificationProfileComponent => c.kind === "verification-profile" && active.has(c.ref),
  );
  // One shared policy serves repositories of several stacks. Each runs the profiles it has code for.
  const profiles = scan.shared === undefined ? judged : judged.filter(profile => matchingRoots(profile, units).length > 0);
  const { applied, unmatched } = scan.shared === undefined ? { applied: projects, unmatched: [] } : matchingOverrides(projects, profiles, units);
  return { judged, profiles, unmatched, plan: planVerification(profiles, units, selected, applied) };
}

function profileName(ref: ComponentRef): string {
  return ref.slice("verification-profile:".length);
}

function resolved(selections: readonly DesiredSelection[], scan: VerificationScan & { kind: "ready" }): ReadonlySet<ComponentRef> {
  const { direct, disabled } = selectionRefs(selections);
  if (direct.length === 0) return new Set();
  const resolution = new DefaultResolver().resolve({
    catalog: scan.catalog, directSelections: direct, disabled, projectUnits: scan.assessment.projectUnits, targets: [],
    // The defaults are those of the installation.
    repositories: scan.shared !== undefined,
  });
  if (resolution.kind !== "ready") throw new Error("Cannot resolve the base policy in .railguard/project.yaml");
  return new Set(resolution.components.map(({ ref }) => ref));
}

function hookOffDiagnostic(event: GitHook, file: string): Diagnostic {
  return Object.freeze({
    code: "verification.hook.off", severity: "info", phase: "verification", subjects: Object.freeze([]), location: null,
    message: `The ${event} hook is turned off in ${file}.`, evidence: Object.freeze([event, file]), impact: "Nothing was checked.", action: null,
  });
}

function unreadableProjectDiagnostic({ path, reason }: UnreadableProject): Diagnostic {
  return Object.freeze({
    code: "readiness.manifest", severity: "blocked", phase: "verification", subjects: Object.freeze([]), location: Object.freeze({ path }),
    message: `${path} cannot be read, so its project would not be checked: ${reason}.`, evidence: Object.freeze([path]),
    impact: "Its checks cannot run.", action: `Correct ${path}.`,
  });
}

function stepOutcome(step: CheckIdentity, result: ProcessResult): CheckOutcome {
  switch (result.exitCode) {
    case scriptExit.passed: {
      const printed = (result.stdout ?? "").trimEnd().split("\n");
      if (printed.at(-1) === skippedStep) {
        return Object.freeze({ status: "skipped", summary: printed.at(-2) ?? "Nothing to check", details: Object.freeze([]) });
      }
      return Object.freeze({ status: "passed", summary: `${step.id} passed`, details: Object.freeze([]) });
    }
    case scriptExit.unavailable:
      return Object.freeze({ status: "unavailable", summary: `${step.id} could not run`, details: processDetails(result) });
    case scriptExit.usage:
      return Object.freeze({
        status: "unavailable",
        summary: `${verifyScriptPath} has no step ${step.id}`,
        details: Object.freeze(["Run railguard sync --yes to regenerate it."]),
      });
    default:
      return Object.freeze({ status: "failed", summary: `${step.id} failed`, details: processDetails(result) });
  }
}

function verdict(results: readonly CheckResult[]): VerificationVerdict {
  if (results.some((result) => result.outcome.status === "failed")) return "failed";
  if (results.some((result) => result.outcome.status === "unavailable")) return "blocked";
  return "passed";
}

function blocked(
  stage: CheckStage,
  mode: VerificationReport["mode"],
  diagnostics: readonly Diagnostic[],
): VerificationReport {
  return Object.freeze({
    stage,
    mode,
    base: null,
    baseRef: null,
    verdict: "blocked",
    results: Object.freeze([]),
    diagnostics: Object.freeze([...diagnostics]),
  });
}

function notInitializedDiagnostic(): Diagnostic {
  return Object.freeze({
    code: "verification.project.uninitialized",
    severity: "blocked",
    phase: "verification",
    subjects: Object.freeze([]),
    location: null,
    message: "This repository has no Railguard selection, so no verification profile is configured.",
    evidence: Object.freeze([".railguard/project.yaml"]),
    impact: "No check can run.",
    action: "Run railguard init with a verification profile, for example pack:go-service-foundation.",
  });
}

/** The project inputs of a shared policy that this repository has a project for, and the roots left out. */
function matchingOverrides(
  projects: ProjectOverrides | undefined, profiles: readonly CatalogVerificationProfileComponent[], units: Parameters<typeof matchingRoots>[1],
): { readonly applied: ProjectOverrides; readonly unmatched: readonly string[] } {
  const applied = Object.entries(projects ?? {}).map(([root, { inputs }]) => [root, {
    inputs: Object.fromEntries(Object.entries(inputs).filter(([ref]) => profiles.some(profile => profile.ref === ref && matchingRoots(profile, units).includes(root)))),
  }] as const);
  return { applied: Object.fromEntries(applied), unmatched: applied.filter(([, { inputs }]) => Object.keys(inputs).length === 0).map(([root]) => root) };
}

/** One command cannot suit every repository below a folder: where this one names those it uses instead. */
function ownCommands(checks: readonly PlannedCheck[], results: readonly CheckResult[], file: string): string | null {
  const inputs = new Set(checks.filter(({ kind, params, profile, check, unit }) =>
    kind.startsWith("command") && typeof params.input === "string" && results.some(result =>
      result.profile === profile && result.check === check && result.unit === unit && ["failed", "unavailable"].includes(result.outcome.status)),
  ).map(({ profile, params }) => `${profile}.${String(params.input)}`));
  return inputs.size === 0 ? null
    : `If this repository uses other commands, set ${[...inputs].join(", ")} for it alone in ${file}, and commit that file.`;
}

function sharedPolicyDiagnostic(
  { file, exception }: { readonly file: string; readonly exception?: string },
  inapplicable: readonly CatalogVerificationProfileComponent[],
  unmatched: readonly string[],
): Diagnostic {
  const names = [...inapplicable.map(profile => profileName(profile.ref)), ...unmatched.map(root => `project ${root}`)].join(", ");
  return Object.freeze({
    code: "verification.policy.shared",
    severity: "info",
    phase: "verification",
    subjects: Object.freeze([]),
    location: null,
    message: `Judged by ${file}${exception === undefined ? "" : `, with the exceptions of ${exception}`}.${names === "" ? "" : ` Nothing to check here for ${names}.`}`,
    evidence: Object.freeze(exception === undefined ? [file] : [file, exception]),
    impact: "One policy serves several repositories.",
    action: null,
  });
}

function staleScriptDiagnostic(missing: boolean): Diagnostic {
  return Object.freeze({
    code: "verification.script.stale",
    severity: "blocked",
    phase: "verification",
    subjects: Object.freeze([]),
    location: Object.freeze({ path: relativePosixPath(verifyScriptPath) }),
    message: missing
      ? `${verifyScriptPath} is missing, so the complete checks cannot run.`
      : `${verifyScriptPath} does not match the selected profiles and inputs.`,
    evidence: Object.freeze([verifyScriptPath, ".railguard/project.yaml"]),
    impact: "A full run and CI would judge different rules than the repository selected.",
    action: "Run railguard sync --yes and commit the regenerated script.",
  });
}

function changeSetDiagnostic(error: unknown): Diagnostic {
  return Object.freeze({
    code: "verification.change-set.unavailable",
    severity: "blocked",
    phase: "verification",
    subjects: Object.freeze([]),
    location: null,
    message: error instanceof Error ? error.message : "The change to judge could not be computed from Git.",
    evidence: Object.freeze([error instanceof Error ? error.message : String(error)]),
    impact: "No check ran.",
    action: "Resolve the Git or policy error above. For staged workspace checks, stage or stash remaining edits.",
  });
}

function isGuard(kind: string): boolean {
  return kind === "change-size" || kind === "change-integrity" || kind === "secret-exposure";
}

interface Job {
  readonly phase: "guard" | "parallel" | "serial";
  readonly check: CheckIdentity;
  readonly run: (directory: string) => Promise<CheckOutcome>;
}

/** Report in plan order even when checks finish out of order. */
async function runJobs(
  jobs: readonly Job[], progress: VerificationProgress, limit: number, root: string,
  checkout?: VerificationDependencies["withStagedCheckout"],
): Promise<CheckResult[]> {
  const results: CheckResult[] = [];
  const execute = async (phase: Job["phase"], directory: string) => {
    const slots = jobs.flatMap((job, index) => job.phase === phase ? [index] : []);
    let next = 0;
    const worker = async () => {
      while (next < slots.length) {
        const slot = slots[next++]!;
        const job = jobs[slot]!;
        const { profile, check, kind, unit } = job.check;
        progress({ type: "started", profile, check, unit });
        const checked = await job.run(directory);
        const outcome = directory !== root && (checked.status === "failed" || checked.status === "unavailable")
          ? { ...checked, details: [...checked.details,
              "Ran on the Git index without local ignored files. If dependencies are missing, stage or stash pending edits and retry."] }
          : checked;
        const result = { profile, check, kind, unit, outcome };
        results[slot] = result;
        progress({ type: "completed", result });
      }
    };
    const count = phase === "serial" ? 1 : Math.max(1, limit);
    await Promise.all(Array.from({ length: Math.min(slots.length, count) }, worker));
  };
  await execute("guard", root);
  if (verdict(results) !== "passed") return results.filter(Boolean);
  const verify = async (directory: string) => {
    await execute("parallel", directory);
    await execute("serial", directory);
  };
  if (checkout) await checkout(root, verify);
  else await verify(root);
  return results;
}
