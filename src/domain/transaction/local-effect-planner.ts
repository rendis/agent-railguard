import {
  hooksPathHolds,
  type GitConfigPort,
  type GitConfigValue,
} from "../planning/model.js";
import {
  compareUtf8,
  relativePosixPath,
  type Diagnostic,
} from "../shared/types.js";
import type {
  DurableProjectPlanRequest,
  ReadyPortableLock,
  TransactionOperation,
} from "./model.js";
import { errorMessage } from "../../shared/error-message.js";
import { planningDiagnostic } from "./planning-context.js";

export async function planLocalEffects(
  request: DurableProjectPlanRequest,
  lockAfter: ReadyPortableLock | null,
  operations: TransactionOperation[],
  diagnostics: Diagnostic[],
  gitConfig: GitConfigPort,
): Promise<void> {
  const previous = request.lockBefore?.state.local_effects ?? [];
  const next = lockAfter?.state.local_effects ?? [];
  const ids = new Set([...previous, ...next].map((effect) => effect.effect_id));
  for (const id of [...ids].sort(compareUtf8)) {
    const oldEffect = previous.find((effect) => effect.effect_id === id);
    const newEffect = next.find((effect) => effect.effect_id === id);
    let current: GitConfigValue;
    try {
      current = await gitConfig.get(request.snapshot.realRoot, "core.hooksPath");
    } catch (error) {
      diagnostics.push(
        planningDiagnostic(
          "planning.git-config.unavailable",
          relativePosixPath(".git/config"),
          [errorMessage(error)],
          "Repository-local Git config could not be read.",
          "Railguard cannot establish a precondition for the local effect.",
        ),
      );
      continue;
    }
    if (newEffect !== undefined) {
      if (oldEffect === undefined && current.kind === "value" && !hooksPathHolds(current, newEffect.expected_value)) {
        diagnostics.push(
          planningDiagnostic(
            "planning.git-config.foreign",
            relativePosixPath(".git/config"),
            [current.value],
            "core.hooksPath already has a value without Railguard ownership.",
            "The existing local Git policy is preserved.",
          ),
        );
        continue;
      }
      if (
        oldEffect !== undefined &&
        current.kind === "value" &&
        !hooksPathHolds(current, oldEffect.expected_value) &&
        !hooksPathHolds(current, newEffect.expected_value) &&
        request.mode !== "repair"
      ) {
        diagnostics.push(
          gitConfigDriftDiagnostic(current.value, oldEffect.expected_value),
        );
        continue;
      }
      if (current.kind === "value" && current.value === newEffect.expected_value) continue;
      operations.push(
        Object.freeze({
          kind: "configure-git",
          unitId: id,
          path: relativePosixPath(".git/config"),
          key: "core.hooksPath",
          value: newEffect.expected_value,
          before: current,
        }),
      );
    } else if (
      oldEffect !== undefined &&
      current.kind === "value" &&
      !hooksPathHolds(current, oldEffect.expected_value)
    ) {
      diagnostics.push(gitConfigDriftDiagnostic(current.value, oldEffect.expected_value));
    } else if (oldEffect !== undefined && current.kind === "value") {
      operations.push(
        Object.freeze({
          kind: "configure-git",
          unitId: id,
          path: relativePosixPath(".git/config"),
          key: "core.hooksPath",
          value: null,
          before: current,
        }),
      );
    }
  }
}

export function gitConfigDriftDiagnostic(current: string, expected: string): Diagnostic {
  return planningDiagnostic(
    "planning.git-config.drift",
    relativePosixPath(".git/config"),
    [current, expected],
    "The managed core.hooksPath value was changed outside Railguard.",
    "Removal or ordinary reconciliation would overwrite local Git policy.",
  );
}
