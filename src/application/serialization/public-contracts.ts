import type { ErrorObject } from "ajv/dist/2020.js";
import planSchema from "../../../schemas/plan.v1.schema.json" with { type: "json" };
import resultSchema from "../../../schemas/result.v1.schema.json" with { type: "json" };
import { compareUtf8 } from "../../domain/shared/types.js";
import { lazyValidator } from "../../shared/schema-validator.js";

const resultValidator = lazyValidator(resultSchema, [planSchema]);

export function encodePublicResult(value: unknown): string {
  const validateResult = resultValidator();
  if (!validateResult(value)) {
    throw new TypeError(`Public result failed schema validation: ${validationIssues(validateResult.errors).join("; ")}`);
  }
  return `${JSON.stringify(value)}\n`;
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
