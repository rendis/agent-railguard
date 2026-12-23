import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { findRepositoriesBelow } from "../adapters/platform/git/repositories-below.js";
import { NodeProcessRunner, withoutGitRepository } from "../adapters/platform/process/node-process-runner.js";
import { NodeRepositoryInventory } from "../adapters/platform/repository-inventory/node-repository-inventory.js";
import { sharingDirectory } from "../adapters/platform/state/project-state-store.js";
import { registeredStackAdapters } from "../adapters/stack/registry.js";
import { DefaultRepositoryAssessment } from "../domain/repository/assessment.js";
import type { LanguageId } from "../domain/shared/types.js";
import type { Surroundings } from "../interaction/surroundings.js";
import { compareUtf8 } from "../shared/compare-utf8.js";

export async function surroundingsOf(root: string): Promise<Surroundings> {
  const [found, above] = await Promise.all([
    findRepositoriesBelow(new NodeProcessRunner(() => withoutGitRepository(process.env)), root),
    sharingDirectory(root),
  ]);
  const below = [];
  for (const path of found.paths) {
    below.push({ path, ignored: found.ignored.has(path), languages: await languagesOf(join(root, path)) });
  }
  const obstacle = found.worktree === null ? "This folder is not a Git repository. Run git init in it, then scan again."
    : await realpath(found.worktree) === await realpath(root) ? null
      : `This folder is inside another repository. Run railguard in ${found.worktree}`;
  return { obstacle, above: above?.path ?? null, below };
}

/** The languages of a repository, or none when it cannot be read: they are only a suggestion. */
async function languagesOf(root: string): Promise<readonly LanguageId[]> {
  try {
    const { projectUnits } = await new DefaultRepositoryAssessment(registeredStackAdapters())
      .detect(await new NodeRepositoryInventory().stackSnapshot(root, false));
    return usedLanguages(projectUnits);
  } catch {
    return [];
  }
}

export function usedLanguages(units: readonly { readonly languages: readonly LanguageId[] }[]): readonly LanguageId[] {
  return [...new Set(units.flatMap((unit) => unit.languages))].sort(compareUtf8);
}
