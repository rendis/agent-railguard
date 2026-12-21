import type {
  ApplicationEvent,
  ComponentSelectionDraft,
  ScanResult,
} from "../application/model.js";
import { selectionRefs } from "../domain/project-state/desired-state.js";
import type { DurableApplyResult, DurableProjectPlan } from "../domain/transaction/model.js";
import type { RecommendationSet } from "../domain/recommendation/model.js";
import type { ResolutionResult } from "../domain/resolution/model.js";
import {
  compareUtf8,
  type ComponentRef,
  type Diagnostic,
  type HarnessTargetId,
} from "../domain/shared/types.js";
import type { VerificationResult } from "../domain/verification/model.js";
import { buildReviewModel } from "../domain/review/review-model.js";
import { exportPublicPlan, type PublicPlan } from "../application/serialization/public-plan.js";
import type {
  DiagnosticView,
  CatalogItemView,
  DraftView,
  PlanView,
  ReceiptView,
  RecommendationView,
  RepositoryView,
} from "./model.js";
import { componentImpact } from "./component-impact.js";

export function repositoryView(
  scan: Extract<ScanResult, { readonly kind: "ready" }>,
): RepositoryView {
  return Object.freeze({
    root: scan.snapshot.realRoot,
    fingerprint: scan.snapshot.fingerprint,
    languages: Object.freeze(
      [...new Set(scan.assessment.projectUnits.flatMap((unit) => unit.languages))].sort(
        compareUtf8,
      ),
    ),
    management: scan.reconciliation.management,
    integrity: scan.reconciliation.integrity,
    readiness: scan.reconciliation.readiness,
    updates:
      scan.reconciliation.updates.kind === "none"
        ? "none"
        : scan.reconciliation.updates.kind === "components"
          ? "available"
          : "unknown",
    installedDirectSelections: Object.freeze(
      selectionRefs(scan.desired?.state.selections ?? []).direct,
    ),
    installedComponents: Object.freeze(
      scan.lock?.state.components.map((component) => component.ref) ?? [],
    ),
    installedTargets: Object.freeze(scan.desired?.state.targets ?? []),
    harnesses: Object.freeze(
      scan.harnesses.map((inspection) =>
        Object.freeze({
          id: inspection.target,
          detected: inspection.detected,
          version: inspection.version,
          ready:
            inspection.capabilities.length > 0 &&
            inspection.diagnostics.every(
              (diagnostic) => diagnostic.severity !== "blocked" && diagnostic.severity !== "failed",
            ),
        }),
      ),
    ),
  });
}

export function harnessSummary(
  harnesses: RepositoryView["harnesses"],
  targets: readonly HarnessTargetId[],
  managed: boolean,
): string[] {
  const configured = new Set(managed ? targets : []);
  const harnessGroups = [
    { label: "configured", ids: harnesses.filter((harness) => configured.has(harness.id)) },
    {
      label: managed ? "detected, not configured" : "detected",
      ids: harnesses.filter((harness) => harness.detected && !configured.has(harness.id)),
    },
    { label: "not detected", ids: harnesses.filter((harness) => !harness.detected && !configured.has(harness.id)) },
  ]
    .filter((group) => group.ids.length > 0)
    .map((group) => `${group.ids.map((harness) => harness.id).join(", ")} (${group.label})`);
  return harnessGroups.length === 0 ? ["none"] : harnessGroups;
}

export function blockedRepositoryView(
  scan: Extract<ScanResult, { readonly kind: "blocked" }>,
): RepositoryView {
  return Object.freeze({
    root: scan.snapshot.realRoot,
    fingerprint: scan.snapshot.fingerprint,
    languages: Object.freeze([]),
    management: "uninitialized",
    integrity: "unknown",
    readiness: "blocked",
    updates: "unknown",
    installedDirectSelections: Object.freeze([]),
    installedComponents: Object.freeze([]),
    installedTargets: Object.freeze([]),
    harnesses: Object.freeze([]),
  });
}

export function recommendationViews(
  recommendations: RecommendationSet,
): readonly RecommendationView[] {
  return Object.freeze(
    recommendations.candidates.map((candidate) =>
      Object.freeze({
        ref: candidate.ref,
        version: candidate.version,
        reasons: Object.freeze(
          candidate.reasons.map((reason) =>
            reason.kind === "language-match"
              ? `language:${reason.language}`
              : `${reason.kind}:${reason.from}`,
          ),
        ),
      }),
    ),
  );
}

export function catalogItemViews(
  scan: Extract<ScanResult, { readonly kind: "ready" }>,
  recommendations: RecommendationSet | null,
): readonly CatalogItemView[] {
  const recommended = new Set(
    recommendations?.candidates.map((candidate) => candidate.ref) ?? [],
  );
  return Object.freeze(
    scan.catalog.components.map((component) => {
      const provider = component.kind === "git-gate"
        ? component.relations.find((relation) => relation.kind === "requires")?.target
        : undefined;
      return Object.freeze({
        ref: component.ref,
        kind: component.kind,
        version: component.version,
        description: component.description,
        details: component.details,
        impact: componentImpact(component),
        trust: component.trust,
        recommended: recommended.has(component.ref),
        ...(component.kind === "git-gate" && provider !== undefined
          ? {
              gitGate: Object.freeze({
                event: component.event,
                operation: component.operation,
                provider,
              }),
            }
          : {}),
      });
    }),
  );
}

export function draftView(
  resolution: ResolutionResult,
  selections: readonly ComponentSelectionDraft[],
  targets: readonly HarnessTargetId[],
): DraftView {
  return Object.freeze({
    directSelections: Object.freeze(selectionRefs(selections).direct),
    selectionInputs: selections,
    targets: Object.freeze([...targets]),
    components: Object.freeze(
      resolution.components.map((component) =>
        Object.freeze({
          ref: component.ref,
          version: component.version,
          origin: component.direct ? ("direct" as const) : ("required" as const),
          causes: Object.freeze(
            component.includedBy.map(
              (cause) => `${cause.kind} by ${cause.from}: ${cause.reason}`,
            ),
          ),
          applicability: component.applicability.kind,
        }),
      ),
    ),
    blocked: resolution.kind === "blocked",
  });
}

export function planView(
  plan: DurableProjectPlan | null,
  mode: "reconcile" | "repair" | "remove",
  catalog: Extract<ScanResult, { readonly kind: "ready" }>["catalog"],
  resolution: ResolutionResult,
): PlanView {
  if (plan === null || plan.kind === "blocked") {
    return Object.freeze({
      kind: "blocked",
      id: null,
      mode,
      changes: Object.freeze([]),
      approvable: false,
      review: null,
      publicPlan: null,
    });
  }
  return Object.freeze({
    kind: "ready",
    id: plan.id,
    mode,
    changes: Object.freeze(
      plan.operations.map((operation) =>
        Object.freeze({
          action:
            operation.kind === "write-file" || operation.kind === "write-symlink"
              ? operation.before.kind === "absent"
                ? ("create" as const)
                : ("replace" as const)
              : operation.kind === "create-directory"
                ? ("create" as const)
                : operation.kind === "remove-file" || operation.kind === "remove-symlink" || operation.kind === "remove-directory"
                  ? ("remove" as const)
                  : operation.kind === "configure-git" && operation.value === null
                    ? ("remove" as const)
                  : ("replace" as const),
          path: operation.path,
          owner: operation.unitId,
        }),
      ),
    ),
    approvable: true,
    review:
      resolution.kind === "ready"
        ? buildReviewModel({ catalog, resolution, plan })
        : null,
    publicPlan:
      resolution.kind === "ready"
        ? exportPublicPlan({ catalog, resolution, plan })
        : null,
  });
}

export function importedBlockedPlanView(plan: PublicPlan): PlanView {
  return Object.freeze({
    kind: "blocked",
    id: plan.plan_id,
    mode: plan.mode,
    changes: plan.review.changes,
    approvable: false,
    review: null,
    publicPlan: plan,
  });
}

export function receiptFromApply(
  operationId: string,
  apply: DurableApplyResult,
  verification: VerificationResult | null,
  extraDiagnostics: readonly DiagnosticView[] = [],
): ReceiptView {
  const diagnostics = Object.freeze([
    ...diagnosticViews(apply.diagnostics),
    ...(verification === null ? [] : diagnosticViews(verification.diagnostics)),
    ...extraDiagnostics,
  ]);
  if (apply.kind === "rejected") {
    return Object.freeze({
      operationId,
      planId: apply.planId,
      result: "rejected",
      materialization: "unchanged",
      certification: "not-run",
      changedPaths: Object.freeze([]),
      diagnostics,
    });
  }
  if (apply.kind === "cancelled") {
    return Object.freeze({
      operationId,
      planId: apply.planId,
      result: "cancelled",
      materialization: "unchanged",
      certification: "not-run",
      changedPaths: Object.freeze([]),
      diagnostics,
    });
  }
  if (apply.kind === "failed") {
    return Object.freeze({
      operationId,
      planId: apply.planId,
      result: "failed",
      materialization: "unknown",
      certification: "not-run",
      changedPaths: Object.freeze([]),
      diagnostics,
    });
  }
  if (apply.kind === "rolled-back" || apply.kind === "recovery-required") {
    return Object.freeze({
      operationId,
      planId: apply.planId,
      result: apply.kind,
      materialization: apply.kind === "rolled-back" ? "rolled-back" : "unknown",
      certification: "not-run",
      changedPaths: Object.freeze([...apply.changedPaths]),
      diagnostics,
    });
  }
  const verified = verification?.materialization === "verified";
  return Object.freeze({
    operationId,
    planId: apply.planId,
    result:
      apply.kind === "no-changes"
        ? "no-changes"
        : verified
          ? "succeeded"
          : "verification-failed",
    materialization:
      apply.kind === "no-changes" ? "unchanged" : verified ? "committed" : "unknown",
    certification:
      verification?.hostDiscovery === "not-observable" ? "unknown" : "not-run",
    changedPaths: Object.freeze([...apply.changedPaths]),
    diagnostics,
  });
}

export function diagnosticViews(diagnostics: readonly Diagnostic[]): readonly DiagnosticView[] {
  return Object.freeze(
    diagnostics.map((diagnostic) =>
      Object.freeze({
        code: diagnostic.code,
        severity: diagnostic.severity,
        location: diagnostic.location,
        message: diagnostic.message,
        evidence: diagnostic.evidence,
        impact: diagnostic.impact,
        action: diagnostic.action,
      }),
    ),
  );
}

export function interactionDiagnostic(
  code: string,
  severity: DiagnosticView["severity"],
  message: string,
  impact: string,
  action: string | null,
): DiagnosticView {
  return Object.freeze({
    code,
    severity,
    location: null,
    message,
    evidence: Object.freeze([]),
    impact,
    action,
  });
}

export function taskLabel(event: ApplicationEvent): string {
  return `${title(event.operation)} · ${event.phase.replaceAll(":", " / ")}`;
}

function title(value: string): string {
  return `${value.slice(0, 1).toUpperCase()}${value.slice(1)}`;
}

export function canonical<T extends string>(values: readonly T[]): readonly T[] {
  return Object.freeze([...new Set(values)].sort(compareUtf8));
}

export function canonicalSelections(
  selections: readonly ComponentSelectionDraft[],
): readonly ComponentSelectionDraft[] {
  const refs = new Set<ComponentRef>();
  const canonicalized = selections.map((selection) => {
    if (refs.has(selection.ref)) {
      throw new TypeError(`Component ${selection.ref} is selected more than once`);
    }
    refs.add(selection.ref);
    const inputs = Object.freeze(
      Object.fromEntries(
        Object.entries(selection.inputs ?? {})
          .sort(([left], [right]) => compareUtf8(left, right))
          .map(([id, values]) => [id, Object.freeze([...values])]),
      ),
    );
    return Object.freeze(selection.disabled === true && Object.keys(inputs).length === 0
      ? { ref: selection.ref, inputs, disabled: true }
      : { ref: selection.ref, inputs });
  });
  canonicalized.sort((left, right) => compareUtf8(left.ref, right.ref));
  return Object.freeze(canonicalized);
}
