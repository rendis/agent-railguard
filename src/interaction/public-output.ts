import type {
  ComponentRef,
  Diagnostic,
  HarnessTargetId,
  Sha256Digest,
} from "../domain/shared/types.js";
import type {
  DiagnosticView,
  InteractionSnapshot,
  RecommendationView,
  ReceiptVerdict,
} from "./model.js";

export type CommandName =
  | "status"
  | "init"
  | "remove"
  | "sync"
  | "catalog-list"
  | "catalog-show"
  | "doctor";

export type CommandVerdict =
  | "READY"
  | "PLAN_READY"
  | "SUCCEEDED"
  | "NO_CHANGES"
  | "INVALID_INPUT"
  | "INVALID_SCOPE"
  | "READINESS_BLOCKED"
  | "BLOCKED"
  | "REJECTED"
  | "CHANGES_AVAILABLE"
  | "ROLLED_BACK"
  | "RECOVERY_REQUIRED"
  | "FAILED"
  | "VERIFICATION_FAILED"
  | "CANCELLED"
  | "INTERNAL_ERROR";

export type CommandData =
  | {
      readonly kind: "status";
      readonly recommendations: readonly RecommendationView[];
    }
  | {
      readonly kind: "catalog-list";
      readonly components: readonly CatalogComponentSummary[];
    }
  | {
      readonly kind: "catalog-show";
      readonly component: CatalogComponentSummary;
    }
  | {
      readonly kind: "doctor";
      readonly checks: readonly {
        readonly id: "catalog" | "repository" | "materialization" | "tools";
        readonly status: "passed" | "warning" | "failed";
        readonly message: string;
      }[];
    };

export interface CatalogComponentSummary {
  readonly ref: ComponentRef;
  readonly kind:
    | "skill"
    | "verification-profile"
    | "git-gate"
    | "pack";
  readonly version: string;
  readonly description: string;
  readonly details: string;
  readonly trust:
    | "passive"
    | "project-write"
    | "local-git-execution";
  readonly applies_languages: readonly string[];
  readonly relations: readonly {
    readonly kind: "includes" | "requires" | "recommends" | "composes" | "conflicts";
    readonly target: ComponentRef;
    readonly reason: string;
  }[];
}

export interface PublicRepositoryView {
  readonly root: string;
  readonly fingerprint: Sha256Digest | string;
  readonly languages: readonly string[];
  /** Present when the configuration is for the repositories below this one. */
  readonly scope?: "repositories";
  readonly management: "uninitialized" | "managed" | "partial";
  readonly integrity: "clean" | "drifted" | "unknown";
  readonly readiness: "ready" | "blocked" | "unknown";
  readonly updates: "none" | "available" | "unknown";
  readonly installed_direct_selections: readonly ComponentRef[];
  readonly installed_components: readonly ComponentRef[];
  readonly installed_targets: readonly HarnessTargetId[];
  readonly harnesses: readonly {
    readonly id: HarnessTargetId;
    readonly detected: boolean;
    readonly version: string | null;
    readonly ready: boolean;
  }[];
}

export interface PublicReceiptView {
  readonly operation_id: string;
  readonly plan_id: string | null;
  readonly result: ReceiptVerdict;
  readonly materialization: "unchanged" | "committed" | "rolled-back" | "unknown";
  readonly certification: "verified" | "failed" | "unknown" | "not-run";
  readonly changed_paths: readonly string[];
  readonly diagnostics: readonly DiagnosticView[];
}

export function publicRepository(
  repository: NonNullable<InteractionSnapshot["repository"]>,
): PublicRepositoryView {
  return Object.freeze({
    root: repository.root,
    fingerprint: repository.fingerprint,
    languages: repository.languages,
    ...(repository.scope === "repositories" ? { scope: repository.scope } : {}),
    management: repository.management,
    integrity: repository.integrity,
    readiness: repository.readiness,
    updates: repository.updates,
    installed_direct_selections: repository.installedDirectSelections,
    installed_components: repository.installedComponents,
    installed_targets: repository.installedTargets,
    harnesses: repository.harnesses,
  });
}

export function publicReceipt(
  receipt: NonNullable<InteractionSnapshot["receipt"]>,
): PublicReceiptView {
  return Object.freeze({
    operation_id: receipt.operationId,
    plan_id: receipt.planId,
    result: receipt.result,
    materialization: receipt.materialization,
    certification: receipt.certification,
    changed_paths: receipt.changedPaths,
    diagnostics: receipt.diagnostics,
  });
}

export function publicDiagnostics(
  diagnostics: readonly Diagnostic[],
): readonly DiagnosticView[] {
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
