import type { ErrorObject } from "ajv/dist/2020.js";
import planSchema from "../../../schemas/plan.v1.schema.json" with { type: "json" };
import type { CatalogSnapshot } from "../../domain/catalog/model.js";
import { buildReviewModel, type ReviewModel } from "../../domain/review/review-model.js";
import type { ReadyResolution } from "../../domain/resolution/model.js";
import {
  compareUtf8,
  type ComponentRef,
  type HarnessTargetId,
  type Sha256Digest,
} from "../../domain/shared/types.js";
import type {
  DurableProjectPlan,
  ReadyDesiredState,
} from "../../domain/transaction/model.js";
import { lazyValidator } from "../../shared/schema-validator.js";

const publicPlanValidator = lazyValidator<PublicPlan>(planSchema);

export interface PublicPlanBasis {
  readonly repository_fingerprint: Sha256Digest;
  readonly catalog_digest: Sha256Digest;
  readonly desired_before_digest: Sha256Digest | null;
  readonly desired_after_digest: Sha256Digest | null;
  readonly lock_before_digest: Sha256Digest | null;
  readonly lock_after_digest: Sha256Digest | null;
}

export interface PublicDesiredState {
  readonly scope?: ReadyDesiredState["state"]["scope"];
  readonly projects?: ReadyDesiredState["state"]["projects"];
  readonly schema: "railguard/project/v1";
  readonly targets: readonly HarnessTargetId[];
  readonly selections: readonly {
    readonly ref: ComponentRef;
    readonly inputs: Readonly<Record<string, readonly string[]>>;
    readonly disabled?: true;
  }[];
}

export interface PublicReviewModel {
  readonly plan_id: Sha256Digest;
  readonly mode: ReviewModel["mode"];
  readonly direct: ReviewModel["direct"];
  readonly required: ReviewModel["required"];
  readonly changes: ReviewModel["changes"];
  readonly git_config: ReviewModel["gitConfig"];
  readonly hooks: ReviewModel["hooks"];
  readonly prerequisites: ReviewModel["prerequisites"];
  readonly apply_executes: ReviewModel["applyExecutes"];
}

export interface PublicPlan {
  readonly schema: "railguard/plan/v1";
  readonly plan_id: Sha256Digest;
  readonly mode: "reconcile" | "repair" | "remove";
  readonly basis: PublicPlanBasis;
  readonly desired_after: PublicDesiredState | null;
  readonly review: PublicReviewModel;
}

class PublicPlanValidationError extends TypeError {
  public constructor(readonly issues: readonly string[]) {
    super(`Public plan failed schema validation: ${issues.join("; ")}`);
    this.name = "PublicPlanValidationError";
  }
}

export function exportPublicPlan(input: {
  readonly catalog: CatalogSnapshot;
  readonly resolution: ReadyResolution;
  readonly plan: Extract<DurableProjectPlan, { readonly kind: "ready" }>;
}): PublicPlan {
  const review = buildReviewModel(input);
  const value: PublicPlan = {
    schema: "railguard/plan/v1",
    plan_id: input.plan.id,
    mode: input.plan.mode,
    basis: {
      repository_fingerprint: input.plan.snapshotFingerprint,
      catalog_digest: input.catalog.digest,
      desired_before_digest: input.plan.desiredBefore?.digest ?? null,
      desired_after_digest: input.plan.desiredAfter?.digest ?? null,
      lock_before_digest: input.plan.lockBefore?.digest ?? null,
      lock_after_digest: input.plan.lockAfter?.digest ?? null,
    },
    desired_after:
      input.plan.desiredAfter === null
        ? null
        : publicDesiredState(input.plan.desiredAfter),
    review: {
      plan_id: review.planId,
      mode: review.mode,
      direct: review.direct,
      required: review.required,
      changes: review.changes,
      git_config: review.gitConfig,
      hooks: review.hooks,
      prerequisites: review.prerequisites,
      apply_executes: review.applyExecutes,
    },
  };
  assertValidPublicPlan(value);
  return deepFreeze(value);
}

function publicDesiredState(desired: ReadyDesiredState): PublicDesiredState {
  return {
    schema: desired.state.schema,
    ...(desired.state.scope ? { scope: desired.state.scope } : {}),
    ...(desired.state.projects ? { projects: desired.state.projects } : {}),
    targets: desired.state.targets,
    selections: desired.state.selections.map((selection) => ({
      ref: selection.ref,
      inputs: selection.inputs,
      ...(selection.disabled === true ? { disabled: true as const } : {}),
    })),
  };
}

function assertValidPublicPlan(value: unknown): asserts value is PublicPlan {
  const validatePublicPlan = publicPlanValidator();
  if (!validatePublicPlan(value)) {
    throw new PublicPlanValidationError(validationIssues(validatePublicPlan.errors));
  }
}

function validationIssues(
  errors: readonly ErrorObject[] | null | undefined,
): readonly string[] {
  return Object.freeze(
    (errors ?? [])
      .map((error) => `${error.instancePath || "/"} ${error.message ?? error.keyword}`)
      .sort(compareUtf8),
  );
}

function deepFreeze<Value>(value: Value): Value {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value as Record<string, unknown>)) {
      deepFreeze(child);
    }
    Object.freeze(value);
  }
  return value;
}
