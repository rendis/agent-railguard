import type {
  CatalogComponent,
  CatalogInstructionFragmentComponent,
  CatalogSnapshot,
} from "../../../domain/catalog/model.js";
import type {
  ProjectArtifactProjector,
  ProjectProjection,
  ProjectSelectionInputs,
} from "../../../domain/project/model.js";
import type { RepositorySnapshot } from "../../../domain/repository/model.js";
import type { RepositoryAssessmentResult } from "../../../domain/repository/model.js";
import type { ReadyResolution } from "../../../domain/resolution/model.js";
import {
  capabilityId,
  compareUtf8,
  harnessTargetId,
  relativePosixPath,
  semVer,
  type ComponentRef,
  type HarnessTargetId,
} from "../../../domain/shared/types.js";
import {
  projectProjectionTargetId,
  type ProjectedUnit,
} from "../../../domain/projection/model.js";
import { verifyScriptPath } from "../../../domain/verification/verify-script.js";
import { resolveInstructionTopology } from "./instruction-topology.js";
import { skillInstallationRoots } from "../skills/skill-installation-roots.js";

export class InstructionProjector implements ProjectArtifactProjector {
  public async project(
    resolution: ReadyResolution,
    catalog: CatalogSnapshot,
    snapshot: RepositorySnapshot,
    _assessment: RepositoryAssessmentResult,
    targets: readonly HarnessTargetId[],
    _selectionInputs: ProjectSelectionInputs,
    qualityUnits: readonly ProjectedUnit[] = [],
  ): Promise<ProjectProjection> {
    const byRef = new Map(catalog.components.map((component) => [component.ref, component]));
    const resolved = resolution.components
      .map((entry) => requireComponent(byRef, entry.ref))
      .sort((left, right) => compareUtf8(left.ref, right.ref));
    const resolvedRefs = new Set(resolved.map((component) => component.ref));
    const fragments = catalog.components
      .filter(
        (component): component is CatalogInstructionFragmentComponent =>
          component.kind === "instruction-fragment" &&
          (resolvedRefs.has(component.ref) || activatesIndex(component, resolved)),
      )
      .sort((left, right) => compareUtf8(left.section, right.section));

    const topology = await resolveInstructionTopology(snapshot, targets);
    if (topology.kind === "blocked") {
      return Object.freeze({
        identity: instructionProjectionIdentity(),
        units: Object.freeze([]),
        diagnostics: topology.diagnostics,
      });
    }

    const hasVerifyScript = qualityUnits.some(
      ({ intent }) => intent.kind === "file" && intent.path === verifyScriptPath,
    );
    const units = fragments.map<ProjectedUnit>((fragment) => {
      const indexed = indexedComponents(fragment, resolved);
      const sources = [
        ...(resolvedRefs.has(fragment.ref) ? [fragment.ref] : []),
        ...indexed.map((component) => component.ref),
      ].sort(compareUtf8);
      return Object.freeze({
        kind: "artifact",
        ownershipId: `project.instructions.${fragment.section}`,
        sources: Object.freeze([...new Set<ComponentRef>(sources)]),
        intent: Object.freeze({
          kind: "managed-section",
          owner: fragment.ref,
          path: topology.instructionPath,
          sectionId: fragment.section,
          body: renderFragment(fragment, indexed, targets, hasVerifyScript),
          mode: 0o644,
          markerStyle: "markdown",
        }),
      });
    });
    if (topology.claudeImport === "managed" && units.length > 0) {
      const sources = [...new Set(units.flatMap((unit) => unit.sources))].sort(compareUtf8);
      units.push(
        Object.freeze({
          kind: "artifact",
          ownershipId: "project.instructions.claude.agents-import",
          sources: Object.freeze(sources),
          intent: Object.freeze({
            kind: "managed-section",
            owner: "project:claude-agents-import",
            path: relativePosixPath("CLAUDE.md"),
            sectionId: "claude.agents-import",
            body: "@AGENTS.md",
            mode: 0o644,
            markerStyle: "markdown",
          }),
        }),
      );
    }
    units.sort((left, right) => compareUtf8(left.ownershipId, right.ownershipId));

    return Object.freeze({
      identity: instructionProjectionIdentity(),
      units: Object.freeze(units),
      diagnostics: topology.diagnostics,
    });
  }
}

function instructionProjectionIdentity() {
  return Object.freeze({
    target: projectProjectionTargetId,
    adapter: Object.freeze({
      id: harnessTargetId("instructions"),
      version: semVer("0.1.0"),
    }),
    capabilities: Object.freeze([capabilityId("project.instructions")]),
  });
}

function activatesIndex(
  fragment: CatalogInstructionFragmentComponent,
  resolved: readonly CatalogComponent[],
): boolean {
  if (fragment.content.kind !== "catalog-index") return false;
  const { group } = fragment.content;
  return resolved.some((component) => belongsToGroup(component, group));
}

function indexedComponents(
  fragment: CatalogInstructionFragmentComponent,
  resolved: readonly CatalogComponent[],
): readonly CatalogComponent[] {
  if (fragment.content.kind !== "catalog-index") return Object.freeze([]);
  const { group } = fragment.content;
  return Object.freeze(
    resolved
      .filter((component) => belongsToGroup(component, group))
      .sort((left, right) => compareUtf8(left.ref, right.ref)),
  );
}

function renderFragment(
  fragment: CatalogInstructionFragmentComponent,
  indexed: readonly CatalogComponent[],
  targets: readonly HarnessTargetId[],
  hasVerifyScript: boolean,
): string {
  const group = fragment.content.group;
  const label = groupLabel(group);
  const lines = indexed.length === 0
    ? ["- No entries apply."]
    : indexed.map(
        (component) =>
          `- \`${component.ref.slice(component.ref.indexOf(":") + 1)}\`: ${mappingGuidance(component, targets)}`,
      );
  return [`## ${label}`, "", groupInstruction(group, hasVerifyScript), "", ...lines, ""].join("\n");
}

function belongsToGroup(
  component: CatalogComponent,
  group: Extract<CatalogInstructionFragmentComponent["content"], { readonly kind: "catalog-index" }>["group"],
): boolean {
  switch (group) {
    case "skills": return component.kind === "skill";
    case "mcps": return component.kind === "mcp-integration";
    case "agents": return component.kind === "agent";
    case "automation": return component.kind === "git-gate" || component.kind === "agent-hook";
    case "quality": return component.kind === "verification-profile";
  }
}

function groupLabel(
  group: Extract<CatalogInstructionFragmentComponent["content"], { readonly kind: "catalog-index" }>["group"],
): string {
  switch (group) {
    case "skills": return "Skill routing";
    case "mcps": return "External tools";
    case "agents": return "Delegation";
    case "automation": return "Git automation";
    case "quality": return "Verification";
  }
}

function groupInstruction(
  group: Extract<CatalogInstructionFragmentComponent["content"], { readonly kind: "catalog-index" }>["group"],
  hasVerifyScript: boolean,
): string {
  switch (group) {
    case "skills":
      return "Load only the skills relevant to the task, and read each referenced `SKILL.md` before following its workflow.";
    case "mcps":
      return "Prefer repository evidence. Use an external tool only when its criterion below is met.";
    case "agents":
      return "Follow the project's delegation policy to decide when to delegate. Use a specialist below when its scope matches the task; otherwise, general-purpose subagents may handle bounded work.";
    case "automation":
      return "Treat hook failures as local feedback. Reproduce a failure with the same canonical command and fix its cause; local hooks do not replace CI.";
    case "quality": {
      const script = hasVerifyScript
        ? ` CI runs the whole-repository checks in \`${verifyScriptPath}\`. Never edit it directly. Change \`.railguard/project.yaml\` and run \`.railguard/bin/railguard sync --yes\`.`
        : "";
      return "Run `.railguard/bin/railguard check --changed` while developing and `.railguard/bin/railguard verify --changed` before delivery. Use each command's exit status as the verdict." +
        script +
        " Run Railguard as `.railguard/bin/railguard`, which uses the version this repository pins; `railguard` in skills and descriptions means that launcher. When Railguard reports a newer release, tell the user and ask whether you should run `.railguard/bin/railguard update --yes` or they prefer to do it; never update without asking. Fix a guard finding at its cause. When a finding asks for a justification (a test removed, renamed or deleted on purpose), explain it with a `Railguard-Justify: <kind> <path>: <reason>` trailer per file (`<kind>: <reason>` covers every finding of the kind) in the message of the commit that carries the change; the check then passes and shows the reason. When an intended change still trips `change-integrity`, `change-size` or `secret-exposure` (for example tests deleted because another suite now covers them), you may ask a person to accept it with a `Railguard-Request: <check-kind>: <reason>` trailer in an empty commit made before the change, then open a pull request: the finding stays pending and CI passes it only when a configured approver approves the pull request. A request accepts nothing by itself. Never write a `Railguard-Allow` trailer: only a person may accept a finding that way.";
    }
  }
}

function mappingGuidance(
  component: CatalogComponent,
  targets: readonly HarnessTargetId[],
): string {
  switch (component.kind) {
    case "skill": {
      const id = component.ref.slice("skill:".length);
      const root = skillInstallationRoots(targets)[0];
      const pointer = root === undefined ? "its `SKILL.md`" : `\`${root.path}/${id}/SKILL.md\``;
      return `${component.details} Read ${pointer} before following this workflow.`;
    }
    case "agent": {
      const requiredSkills = component.relations
        .filter((relation) => relation.kind === "requires" && relation.target.startsWith("skill:"))
        .map((relation) => `\`${relation.target.slice("skill:".length)}\``)
        .sort(compareUtf8);
      const requirement = requiredSkills.length === 0
        ? ""
        : ` Load ${joinNatural(requiredSkills)} before starting the review.`;
      return `Delegate when you need to ${lowercaseFirst(withoutFinalPeriod(component.description))}.${requirement}`;
    }
    case "mcp-integration": {
      const auth = component.auth.type === "oauth"
        ? " Network access and harness-native OAuth are required. Keep native approvals in force for write actions."
        : " Network access is required; no authentication is needed.";
      return `${component.description}${auth}`;
    }
    case "verification-profile":
      return component.description;
    case "git-gate": {
      if (component.event === "pre-commit") {
        return `Before committing, \`.railguard/bin/railguard ${component.operation} --changed --staged\` runs automatically on what the commit holds, and the commit-msg hook judges \`change-integrity\` with the commit's message; run it yourself to reproduce a failure.`;
      }
      return `Before pushing, \`.railguard/bin/railguard ${component.operation} --changed\` runs automatically; run it yourself to reproduce a failure.`;
    }
    case "agent-hook":
      if (component.event === "pre-action") {
        return "Before you run a command or edit a file, Railguard refuses what would bypass the guardrails: skipping Git hooks, adding a `Railguard-Allow` trailer (`Railguard-Request` and `Railguard-Justify` trailers are yours to write), or editing Railguard, Git internals or protected quality configuration outside verified Vitest edits. Ask the user when such a change is really needed.";
      }
      if (component.event === "post-edit") {
        return "After you edit files, Railguard reports suppressions, weakened quality configuration or secrets in them; fix the cause in that edit instead of hiding it.";
      }
      return `When you finish a turn, \`.railguard/bin/railguard ${component.operation} --changed\` runs and any failure comes back to you; fix it instead of weakening tests or checks.`;
    default:
      return component.description;
  }
}

function withoutFinalPeriod(value: string): string {
  return value.endsWith(".") ? value.slice(0, -1) : value;
}

function lowercaseFirst(value: string): string {
  return value.length === 0 ? value : `${value[0]?.toLowerCase()}${value.slice(1)}`;
}

function joinNatural(values: readonly string[]): string {
  if (values.length <= 1) return values[0] ?? "";
  if (values.length === 2) return `${values[0]} and ${values[1]}`;
  return `${values.slice(0, -1).join(", ")}, and ${values.at(-1)}`;
}

function requireComponent(
  byRef: ReadonlyMap<ComponentRef, CatalogComponent>,
  ref: ComponentRef,
): CatalogComponent {
  const component = byRef.get(ref);
  if (component === undefined) {
    throw new TypeError(`Resolution/catalog mismatch for component: ${ref}`);
  }
  return component;
}
