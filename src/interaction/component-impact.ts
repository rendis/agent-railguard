import type { CatalogComponent } from "../domain/catalog/model.js";
import { gitHookCommand } from "../domain/review/review-model.js";
import type { CatalogItemView } from "./model.js";

export function componentImpact(component: CatalogComponent): CatalogItemView["impact"] {
  switch (component.kind) {
    case "skill":
      return Object.freeze({
        changes: `Installs ${component.payload.files.length} managed skill file(s) in each selected harness project directory.`,
        workflow: "Makes procedural guidance available to agents on demand; it does not run checks or Git hooks by itself.",
      });
    case "verification-profile": {
      const stages = [...new Set(component.checks.map((check) => check.stage))]
        .map((stage) => `railguard ${stage}`)
        .join(" and ");
      return Object.freeze({
        changes: `Writes no file; records ${component.checks.length} check(s) in the project selection that ${stages} run.`,
        workflow: "Runs checks on changes with railguard check and includes whole-repository checks with railguard verify.",
      });
    }
    case "git-gate": {
      const provider = component.relations.find(
        (relation) => relation.kind === "requires",
      )?.target;
      return Object.freeze({
        changes: `Creates or updates the managed ${component.event} hook, activates the repository hooks path and runs ${gitHookCommand(component)}.`,
        workflow: `Blocks ${component.event === "pre-commit" ? "commits" : "pushes"} when the operation fails${provider === undefined ? "." : `; includes ${provider} as its provider.`}`,
      });
    }
    case "pack": {
      const included = component.relations.filter(
        (relation) => relation.kind === "includes" || relation.kind === "requires",
      ).length;
      return Object.freeze({
        changes: `Writes no pack file; expands this selection to ${included} declared component(s), whose exact effects appear in Review.`,
        workflow: "Selects a coordinated setup in one action while every included component remains independently traceable.",
      });
    }
  }
}
