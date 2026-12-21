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
    if (current.override !== undefined && (current.kind === "value" || current.override !== newEffect?.expected_value)) {
      diagnostics.push(planningDiagnostic(
        "planning.git-config.override",
        relativePosixPath(".git/config"),
        [current.override],
        "Git resolves core.hooksPath outside the repository-local setting.",
        "Inspect git config --show-origin --get core.hooksPath before activating hooks.",
      ));
      continue;
    }
    const expected = oldEffect?.expected_value ?? newEffect?.expected_value;
    if (current.ownedPath !== undefined && expected !== undefined && current.ownedPath !== expected) {
      diagnostics.push(gitConfigDriftDiagnostic(current.ownedPath, expected));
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
        (request.mode !== "repair" || current.ownedPath === undefined)
      ) {
        diagnostics.push(
          gitConfigDriftDiagnostic(current.value, oldEffect.expected_value),
        );
        continue;
      }
      if (current.kind === "value" && current.value === newEffect.expected_value) continue;
      if ((current.scope === "shared" || current.ownedPath === undefined) && hooksPathHolds(current, newEffect.expected_value)) continue;
      if (current.scope === "shared") {
        diagnostics.push(planningDiagnostic(
          "planning.git-config.shared",
          relativePosixPath(".git/config"),
          [newEffect.expected_value],
          "Changing core.hooksPath would affect other worktrees.",
          "Git could activate unreviewed scripts outside this checkout.",
          "Review extensions.worktreeConfig in git help worktree and enable it before retrying, or use a separate clone.",
        ));
        continue;
      }
      const managed = new Set(lockAfter?.state.artifacts.map((artifact) => artifact.path));
      const removed = new Set(operations.filter((op) => op.kind === "remove-file" || op.kind === "remove-symlink").map((op) => op.path));
      const prefix = newEffect.expected_value + "/";
      const foreign = request.snapshot.entries.filter((entry) =>
        entry.path.startsWith(prefix) && !entry.path.slice(prefix.length).includes("/") &&
        !managed.has(entry.path) && !removed.has(entry.path) &&
        (entry.kind === "symlink" || (entry.kind === "file" && (!request.snapshot.posixModes || (entry.mode & 0o111) !== 0))),
      );
      if (foreign.length > 0) {
        diagnostics.push(planningDiagnostic(
          "planning.git-hooks.foreign",
          relativePosixPath(newEffect.expected_value),
          foreign.map((entry) => entry.path),
          "The proposed Git hooks directory contains unmanaged executables.",
          "Changing core.hooksPath could activate scripts outside this plan.",
        ));
        continue;
      }
      operations.push(
        Object.freeze({
          kind: "configure-git",
          unitId: id,
          path: relativePosixPath(current.scope === "worktree" ? ".git/config.worktree" : ".git/config"),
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
    } else if (oldEffect !== undefined && current.ownedPath === oldEffect.expected_value && current.scope !== "shared") {
      operations.push(
        Object.freeze({
          kind: "configure-git",
          unitId: id,
          path: relativePosixPath(current.scope === "worktree" ? ".git/config.worktree" : ".git/config"),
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
