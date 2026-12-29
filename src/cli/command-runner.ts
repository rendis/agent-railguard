import { surroundingsOf } from "./surroundings.js";
import { blockedRepositoryView, repositoryView } from "../interaction/session-views.js";
import type { InteractionRuntime } from "../interaction/interaction-session.js";
import type { InteractionSnapshot } from "../interaction/model.js";
import {
  publicDiagnostics,
  type CatalogComponentSummary,
  type CommandData,
  type CommandName,
  type CommandVerdict,
} from "../interaction/public-output.js";
import type { CatalogComponent } from "../domain/catalog/model.js";
import {
  compareUtf8,
  type ComponentRef,
  type HarnessTargetId,
  type LanguageId,
} from "../domain/shared/types.js";
import {
  buildCommandResult,
  type CommandResultEnvelope,
} from "./command-result.js";

export interface InputAssignment {
  readonly ref: ComponentRef;
  readonly input: string;
  readonly values: readonly string[];
}

export type ProductCommandRequest =
  | { readonly command: "status"; readonly root: string }
  | {
      readonly command: "init";
      readonly root: string;
      readonly recommended: boolean;
      /** Configure the repositories below, which use these languages, instead of this one. */
      readonly repositories?: readonly LanguageId[];
      readonly add: readonly ComponentRef[];
      readonly targets: readonly HarnessTargetId[];
      readonly setInputs: readonly InputAssignment[];
      readonly approve: boolean;
    }
  | {
      readonly command: "remove";
      readonly root: string;
      readonly all: boolean;
      readonly components: readonly ComponentRef[];
      readonly approve: boolean;
    }
  | {
      readonly command: "sync";
      readonly repair: boolean;
      readonly root: string;
      readonly action: "check" | "plan" | "apply";
    }
  | {
      readonly command: "catalog-list";
      readonly kind: CatalogComponent["kind"] | null;
    }
  | { readonly command: "catalog-show"; readonly ref: ComponentRef }
  | { readonly command: "doctor"; readonly root: string };

/**
 * A folder of repositories configured as one checks nothing, and looks installed. The command that
 * was meant is known from the repositories themselves.
 */
async function rejectWrongScope(
  snapshot: InteractionSnapshot,
  request: Extract<ProductCommandRequest, { readonly command: "init" }>,
): Promise<void> {
  if (snapshot.repository?.management !== "uninitialized" || snapshot.repository.languages.length > 0) return;
  const languageOf = (ref: ComponentRef) => snapshot.catalog.find((item) => item.ref === ref)?.languages ?? [];
  const empty = request.repositories !== undefined && !request.recommended && request.add.length === 0 && request.setInputs.length === 0;
  const own = request.repositories === undefined &&
    (request.recommended || [...request.add, ...request.setInputs.map(({ ref }) => ref)].some((ref) => languageOf(ref).length > 0));
  if (!empty && !own) return;
  const { below } = await surroundingsOf(request.root);
  if (own && below.length === 0) return;
  const languages = [...new Set(below.flatMap((repository) => repository.languages))].sort(compareUtf8);
  throw new CommandInputError(
    own ? `This folder has no code of its own, only repositories below it: ${below.map(({ path }) => path).join(", ")}.`
      : "--repositories needs the languages of the repositories below.",
    `Run railguard init --repositories ${languages.join(" ") || "<languages>"} --harness ${request.targets.join(" ") || "<harnesses>"} --yes.`,
  );
}

export async function runProductCommand(
  runtime: InteractionRuntime,
  request: ProductCommandRequest,
): Promise<CommandResultEnvelope> {
  switch (request.command) {
    case "status": {
      const snapshot = await runtime.session.dispatch({ type: "scan", root: request.root });
      return buildCommandResult("status", snapshot, {
        ...readinessVerdict(snapshot),
        data: { kind: "status", recommendations: snapshot.recommendations },
      });
    }
    case "init": {
      const below = request.repositories;
      let snapshot = await runtime.session.dispatch({
        type: "scan", root: request.root, ...(below === undefined ? {} : { below }),
      });
      if (snapshot.phase !== "browsing") return buildCommandResult("init", snapshot);
      const languages = new Set(snapshot.catalog.flatMap((item) => item.languages));
      const unknown = (below ?? []).filter((language) => !languages.has(language));
      if (unknown.length > 0) {
        throw new CommandInputError(`Unknown language: ${unknown.join(", ")}. Use ${[...languages].sort(compareUtf8).join(", ")}.`);
      }
      await rejectWrongScope(snapshot, request);
      if (snapshot.repository?.management === "uninitialized" && !request.targets.length) {
        throw new CommandInputError("Specify --harness for the first initialization.");
      }
      snapshot = await runtime.session.dispatch({
        type: "compose-draft",
        base: "installed",
        recommended: request.recommended,
        add: request.add.map((ref) => ({ ref })),
        remove: [],
        setInputs: request.setInputs,
        targets: [...(snapshot.repository?.installedTargets ?? []), ...request.targets],
      });
      snapshot = await requestPlan(runtime, snapshot, "reconcile", request.approve);
      return buildPlanResult("init", snapshot, request.approve ? null : "PLAN_READY");
    }
    case "remove": {
      let snapshot = await runtime.session.dispatch({ type: "scan", root: request.root });
      if (snapshot.phase !== "browsing") return buildCommandResult("remove", snapshot);
      snapshot = await runtime.session.dispatch({
        type: "compose-draft",
        base: request.all ? "empty" : "installed",
        recommended: false,
        add: [],
        remove: request.all ? [] : request.components,
        setInputs: [],
        targets: snapshot.repository?.installedTargets ?? [],
      });
      snapshot = await requestPlan(runtime, snapshot, "remove", request.approve);
      return buildPlanResult("remove", snapshot, request.approve ? null : "PLAN_READY");
    }
    case "sync": {
      let snapshot = await runtime.session.dispatch({ type: "scan", root: request.root });
      if (snapshot.phase !== "browsing") return buildCommandResult("sync", snapshot);
      snapshot = await runtime.session.dispatch({ type: "request-managed-plan", mode: request.repair ? "repair" : "sync" });
      if (request.action === "apply" && snapshot.plan?.id != null) {
        snapshot = await runtime.session.dispatch({
          type: "approve-plan",
          planId: snapshot.plan.id,
        });
      }
      if (request.action === "check" && snapshot.plan?.kind === "ready") {
        if (readinessVerdict(snapshot)) return buildCommandResult("sync", snapshot, readinessVerdict(snapshot));
        return buildCommandResult("sync", snapshot, {
          verdict: snapshot.plan.changes.length > 0 ? "CHANGES_AVAILABLE" : "NO_CHANGES",
        });
      }
      return buildPlanResult("sync", snapshot, request.action === "plan" ? "PLAN_READY" : null);
    }
    case "catalog-list":
      return await catalogList(runtime, request.kind);
    case "catalog-show":
      return await catalogShow(runtime, request.ref);
    case "doctor":
      return await doctor(runtime, request.root);
  }
}

function readinessVerdict(snapshot: InteractionSnapshot) {
  return snapshot.repository?.readiness === "blocked" && snapshot.phase !== "blocked"
    ? { verdict: "READINESS_BLOCKED" as const }
    : undefined;
}

async function requestPlan(
  runtime: InteractionRuntime,
  snapshot: InteractionSnapshot,
  mode: "reconcile" | "remove",
  approve: boolean,
): Promise<InteractionSnapshot> {
  if (snapshot.draft?.blocked === true) return snapshot;
  let next = await runtime.session.dispatch({ type: "request-plan", mode });
  if (approve && next.phase === "reviewing" && next.plan?.id !== null) {
    next = await runtime.session.dispatch({
      type: "approve-plan",
      planId: next.plan!.id!,
    });
  }
  return next;
}

function buildPlanResult(
  command: CommandName,
  snapshot: InteractionSnapshot,
  plannedVerdict: CommandVerdict | null,
): CommandResultEnvelope {
  if (snapshot.receipt?.result === "succeeded" || snapshot.receipt?.result === "no-changes") {
    return buildCommandResult(command, snapshot, readinessVerdict(snapshot));
  }
  if (
    plannedVerdict !== null &&
    (snapshot.phase !== "reviewing" || snapshot.plan?.kind !== "ready")
  ) {
    return buildCommandResult(command, snapshot);
  }
  if (
    plannedVerdict !== null &&
    snapshot.plan?.kind === "ready" &&
    snapshot.plan.changes.length === 0
  ) {
    return buildCommandResult(command, snapshot, { verdict: "NO_CHANGES" });
  }
  return buildCommandResult(command, snapshot, {
    ...(plannedVerdict === null ? {} : { verdict: plannedVerdict }),
  });
}

async function catalogList(
  runtime: InteractionRuntime,
  kind: CatalogComponent["kind"] | null,
): Promise<CommandResultEnvelope> {
  const loaded = await runtime.applicationRuntime.application.catalog();
  if (loaded.kind !== "ready") {
    return buildCommandResult("catalog-list", runtime.session.snapshot, {
      verdict: "BLOCKED",
      diagnostics: publicDiagnostics(loaded.diagnostics),
    });
  }
  const components = loaded.catalog.components
    .filter((component) => kind === null || component.kind === kind)
    .map(catalogSummary)
    .sort((left, right) => compareUtf8(left.ref, right.ref));
  const data: CommandData = Object.freeze({
    kind: "catalog-list",
    components: Object.freeze(components),
  });
  return buildCommandResult("catalog-list", runtime.session.snapshot, {
    verdict: "READY",
    data,
    diagnostics: publicDiagnostics(loaded.diagnostics),
  });
}

async function catalogShow(
  runtime: InteractionRuntime,
  ref: ComponentRef,
): Promise<CommandResultEnvelope> {
  const loaded = await runtime.applicationRuntime.application.catalog();
  if (loaded.kind !== "ready") {
    return buildCommandResult("catalog-show", runtime.session.snapshot, {
      verdict: "BLOCKED",
      diagnostics: publicDiagnostics(loaded.diagnostics),
    });
  }
  const component = loaded.catalog.components.find((candidate) => candidate.ref === ref);
  if (component === undefined) {
    throw new CommandInputError(`Catalog component not found: ${ref}`);
  }
  return buildCommandResult("catalog-show", runtime.session.snapshot, {
    verdict: "READY",
    data: Object.freeze({ kind: "catalog-show", component: catalogSummary(component) }),
    diagnostics: publicDiagnostics(loaded.diagnostics),
  });
}

async function doctor(
  runtime: InteractionRuntime,
  root: string,
): Promise<CommandResultEnvelope> {
  const result = await runtime.applicationRuntime.application.doctor(root);
  const repository = result.scan.kind === "ready" ? repositoryView(result.scan) : blockedRepositoryView(result.scan);
  return buildCommandResult("doctor", { ...runtime.session.snapshot, repository }, {
    verdict: result.kind === "ready" ? "READY"
      : result.scan.kind === "ready" && (repository.readiness === "blocked" || result.checks.every(({ id, status }) => id === "tools" || status !== "failed"))
        ? "READINESS_BLOCKED" : "BLOCKED",
    data: Object.freeze({ kind: "doctor", checks: result.checks }),
    diagnostics: publicDiagnostics(result.diagnostics),
  });
}

function catalogSummary(component: CatalogComponent): CatalogComponentSummary {
  return Object.freeze({
    ref: component.ref,
    kind: component.kind,
    version: component.version,
    description: component.description,
    details: component.details,
    trust: component.trust,
    applies_languages: component.applies?.languages ?? Object.freeze([]),
    relations: component.relations,
  });
}

/**
 * Input the command cannot act on. `nextStep` says what to do instead when it is not a matter of
 * correcting the arguments, and replaces the generic advice to read --help.
 */
export class CommandInputError extends TypeError {
  public constructor(message: string, public readonly nextStep?: string) {
    super(message);
    this.name = "CommandInputError";
  }
}
