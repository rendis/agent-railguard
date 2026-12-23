import type { ErrorObject } from "ajv/dist/2020.js";
import projectStateSchema from "../../../schemas/project-state.v1.schema.json" with {
  type: "json",
};
import type {
  CatalogInputDefinition,
  CatalogSnapshot,
} from "../catalog/model.js";
import {
  ReadonlyBytes,
  canonicalJson,
  compareDiagnostics,
  compareUtf8,
  componentRef,
  harnessTargetId,
  relativePosixPath,
  sha256,
  type ComponentRef,
  type Diagnostic,
  type HarnessTargetId,
  type Sha256Digest,
} from "../shared/types.js";
import { parseSafeYaml } from "../../shared/safe-yaml.js";
import { lazyValidator } from "../../shared/schema-validator.js";

export interface DesiredSelectionDraft {
  readonly ref: string;
  readonly inputs?: Readonly<Record<string, unknown>>;
  readonly disabled?: boolean;
}

export type ProjectOverrides = Readonly<Record<string, {
  readonly inputs: Readonly<Record<string, DesiredSelection["inputs"]>>;
}>>;

export type DesiredStateInput =
  /** With an `exception`, what it names replaces the same thing in the source, and the rest is inherited. */
  | { readonly kind: "yaml"; readonly source: string; readonly exception?: string }
  /** A committed policy, valid for the version that wrote it: whatever this version no longer defines is ignored. */
  | { readonly kind: "base"; readonly source: string; readonly guards: readonly ComponentRef[] }
  | {
      readonly kind: "draft";
      readonly scope?: DesiredState["scope"];
      readonly projects?: ProjectOverrides;
      readonly targets: readonly string[];
      readonly selections: readonly DesiredSelectionDraft[];
    };

export interface DesiredSelection {
  readonly ref: ComponentRef;
  readonly inputs: Readonly<Record<string, readonly string[]>>;
  /**
   * The project turns this component off: a pack that includes it no longer brings it in. It is
   * not installed, and it has no inputs.
   */
  readonly disabled?: true;
}

/** The refs a project selects directly and the ones it disables, for the resolver. */
export function selectionRefs(selections: readonly { readonly ref: string; readonly disabled?: boolean }[]): {
  readonly direct: readonly ComponentRef[];
  readonly disabled: readonly ComponentRef[];
} {
  return {
    direct: selections.filter((selection) => selection.disabled !== true).map((selection) => selection.ref as ComponentRef),
    disabled: selections.filter((selection) => selection.disabled === true).map((selection) => selection.ref as ComponentRef),
  };
}

export interface DesiredState {
  readonly schema: "railguard/project/v1";
  /** The checks are for the repositories checked out below this one, each with the profiles it has code for. */
  readonly scope?: "repositories";
  readonly projects?: ProjectOverrides;
  readonly targets: readonly HarnessTargetId[];
  readonly selections: readonly DesiredSelection[];
}

export type DesiredStateResult =
  | {
      readonly kind: "ready";
      readonly state: DesiredState;
      readonly bytes: ReadonlyBytes;
      readonly digest: Sha256Digest;
      readonly diagnostics: readonly [];
    }
  | {
      readonly kind: "invalid";
      readonly diagnostics: readonly [Diagnostic, ...Diagnostic[]];
    };

interface ProjectEnvelope {
  readonly schema: "railguard/project/v1";
  readonly scope?: DesiredState["scope"];
  readonly projects?: ProjectOverrides;
  readonly targets: readonly string[];
  readonly selections: readonly DesiredSelectionDraft[];
}

const envelopeValidator = lazyValidator<ProjectEnvelope>(projectStateSchema);
const projectPath = relativePosixPath(".railguard/project.yaml");

export class DesiredStateModule {
  public evaluate(input: DesiredStateInput, catalog: CatalogSnapshot): DesiredStateResult {
    const decoded = decodeInput(input);
    if (decoded.kind === "invalid") return decoded;

    const validateEnvelope = envelopeValidator();
    if (!validateEnvelope(decoded.value) || decoded.value.schema !== "railguard/project/v1") {
      return invalid([schemaDiagnostic(validateEnvelope.errors)]);
    }
    let envelope = decoded.value;
    if (input.kind === "yaml" && input.exception !== undefined) {
      const exception = decodeException(input.exception);
      if (exception.kind === "invalid") return exception;
      envelope = withException(envelope, exception.value);
    }

    const diagnostics: Diagnostic[] = [];
    const targets = normalizeTargets(envelope.targets, diagnostics);
    const components = new Map(catalog.components.map((entry) => [entry.ref, entry]));
    const seenRefs = new Set<string>();
    const selections: DesiredSelection[] = [];

    for (const candidate of envelope.selections) {
      let ref: ComponentRef;
      try {
        ref = componentRef(candidate.ref);
      } catch {
        if (input.kind === "base") continue;
        diagnostics.push(projectDiagnostic("project-state.ref-invalid", `Invalid component reference: ${candidate.ref}`, [candidate.ref]));
        continue;
      }
      if (seenRefs.has(ref)) {
        diagnostics.push(projectDiagnostic("project-state.selection-duplicate", `Component ${ref} is selected more than once.`, [ref], [ref]));
        continue;
      }
      seenRefs.add(ref);
      const component = components.get(ref);
      if (component === undefined) {
        if (input.kind === "base") continue;
        diagnostics.push(projectDiagnostic("project-state.component-unknown", `Component ${ref} is not present in this catalog.`, [ref], [ref]));
        continue;
      }
      if (candidate.disabled === true) {
        if (candidate.inputs !== undefined && Object.keys(candidate.inputs).length > 0) {
          diagnostics.push(projectDiagnostic("project-state.disabled-inputs", `Component ${ref} is disabled, so it takes no inputs.`, [ref], [ref]));
          continue;
        }
        selections.push(Object.freeze({ ref, inputs: Object.freeze({}), disabled: true as const }));
        continue;
      }
      const definitions = component.kind === "verification-profile" ? component.inputs : [];
      // Recover the prior guards even when the proposed change fixes another profile's inputs.
      const inputs = input.kind !== "base" ? candidate.inputs ?? {}
        : Object.fromEntries(Object.entries(candidate.inputs ?? {}).filter(([id]) =>
          input.guards.includes(ref) && definitions.some((definition) => definition.id === id)));
      const normalizedInputs = normalizeInputs(ref, inputs, definitions, diagnostics);
      selections.push(Object.freeze({ ref, inputs: normalizedInputs }));
    }

    const projects: [string, ProjectOverrides[string]][] = [];
    const overrides = input.kind === "base" ? undefined : envelope.projects;
    for (const [root, project] of Object.entries(overrides ?? {}).sort(([a], [b]) => compareUtf8(a, b))) {
      const inputs: [string, DesiredSelection["inputs"]][] = [];
      for (const [key, values] of Object.entries(project.inputs).sort(([a], [b]) => compareUtf8(a, b))) {
        const ref = componentRef(key);
        const profile = components.get(ref);
        if (profile?.kind !== "verification-profile") {
          diagnostics.push(projectDiagnostic("project-state.component-unknown", `Unknown profile ${ref} for project ${root}.`, [root, ref], [ref]));
          continue;
        }
        if (selections.some((selection) => selection.ref === ref && selection.disabled)) {
          diagnostics.push(projectDiagnostic("project-state.disabled-inputs", `Disabled profile ${ref} takes no inputs for ${root}.`, [root, ref], [ref]));
          continue;
        }
        inputs.push([ref, normalizeInputs(ref, values, profile.inputs, diagnostics)]);
      }
      projects.push([root, Object.freeze({ inputs: Object.freeze(Object.fromEntries(inputs)) })]);
    }

    if (diagnostics.length > 0) return invalid(diagnostics);
    selections.sort((left, right) => compareUtf8(left.ref, right.ref));
    const state: DesiredState = Object.freeze({
      schema: "railguard/project/v1",
      ...(envelope.scope === undefined ? {} : { scope: envelope.scope }),
      targets: Object.freeze(targets),
      ...(projects.length === 0 ? {} : { projects: Object.freeze(Object.fromEntries(projects)) }),
      selections: Object.freeze(selections),
    });
    const bytes = new ReadonlyBytes(Buffer.from(render(state), "utf8"));
    return Object.freeze({
      kind: "ready",
      state,
      bytes,
      digest: sha256(canonicalJson(state)),
      diagnostics: Object.freeze([]) as readonly [],
    });
  }
}

function decodeInput(input: DesiredStateInput):
  | { readonly kind: "ready"; readonly value: unknown }
  | { readonly kind: "invalid"; readonly diagnostics: readonly [Diagnostic, ...Diagnostic[]] } {
  if (input.kind === "draft") {
    return {
      kind: "ready",
      value: {
        schema: "railguard/project/v1", scope: input.scope,
        targets: input.targets, selections: input.selections, projects: input.projects,
      },
    };
  }
  const parsed = parseSafeYaml(input.source);
  return parsed.kind === "ready"
    ? { kind: "ready", value: parsed.value }
    : invalid([projectDiagnostic("project-state.yaml-invalid", "Desired state YAML is unsafe or malformed.", parsed.errors)]);
}

/** One repository can change how its code is checked. Agents, skills and hooks belong to the whole folder. */
function decodeException(source: string):
  | { readonly kind: "ready"; readonly value: ProjectEnvelope }
  | Extract<DesiredStateResult, { readonly kind: "invalid" }> {
  const decoded = decodeInput({ kind: "yaml", source });
  if (decoded.kind === "invalid") return decoded;
  const value = decoded.value as Readonly<Record<string, unknown>>;
  const foreign = ["scope", "targets"].filter((key) => Object.hasOwn(value, key));
  if (foreign.length > 0) {
    return invalid([projectDiagnostic("project-state.exception-scope", `An exception cannot set ${foreign.join(" or ")}: that belongs to the folder's project.yaml.`, foreign)]);
  }
  const envelope: unknown = { selections: [], ...value, targets: [] };
  const validateEnvelope = envelopeValidator();
  if (!validateEnvelope(envelope)) return invalid([schemaDiagnostic(validateEnvelope.errors)]);
  const inert = envelope.selections.map(({ ref }) => ref).filter((ref) => !/^(?:verification-profile|pack):/u.test(ref));
  if (inert.length > 0) {
    return invalid(inert.map((ref) => projectDiagnostic("project-state.exception-scope", `An exception cannot select ${ref}: it belongs to the folder's project.yaml.`, [ref])));
  }
  return { kind: "ready", value: envelope };
}

function withException(base: ProjectEnvelope, exception: ProjectEnvelope): ProjectEnvelope {
  const changes = new Map(exception.selections.map((selection) => [selection.ref, selection]));
  const inherited = new Map(base.selections.map((selection) => [selection.ref, selection]));
  const projects = new Map<string, Record<string, DesiredSelection["inputs"]>>();
  for (const [root, { inputs }] of Object.entries(base.projects ?? {})) {
    const kept = Object.entries(inputs).flatMap(([ref, values]) => {
      const change = changes.get(ref);
      // What the exception says for the whole repository is closer to it than the folder's value for a root.
      const left = change?.disabled === true ? []
        : Object.entries(values).filter(([id]) => !Object.hasOwn(change?.inputs ?? {}, id));
      return left.length === 0 ? [] : [[ref, Object.fromEntries(left)] as const];
    });
    if (kept.length > 0) projects.set(root, Object.fromEntries(kept));
  }
  for (const [root, { inputs }] of Object.entries(exception.projects ?? {})) {
    const merged = { ...projects.get(root) };
    for (const [ref, values] of Object.entries(inputs)) merged[ref] = { ...merged[ref], ...values };
    projects.set(root, merged);
  }
  return {
    ...base,
    selections: [
      ...base.selections.filter(({ ref }) => !changes.has(ref)),
      ...exception.selections.map((selection) => selection.disabled === true ? selection
        : { ...selection, inputs: { ...inherited.get(selection.ref)?.inputs, ...selection.inputs } }),
    ],
    projects: Object.fromEntries([...projects].map(([root, inputs]) => [root, { inputs }])),
  };
}

function normalizeTargets(values: readonly string[], diagnostics: Diagnostic[]): HarnessTargetId[] {
  const seen = new Set<string>();
  const targets: HarnessTargetId[] = [];
  for (const value of values) {
    if (seen.has(value)) {
      diagnostics.push(projectDiagnostic("project-state.target-duplicate", `Target ${value} is declared more than once.`, [value]));
      continue;
    }
    seen.add(value);
    try {
      targets.push(harnessTargetId(value));
    } catch {
      diagnostics.push(projectDiagnostic("project-state.target-invalid", `Invalid harness target: ${value}`, [value]));
    }
  }
  return targets.sort(compareUtf8);
}

function normalizeInputs(
  ref: ComponentRef,
  values: Readonly<Record<string, unknown>>,
  definitions: readonly CatalogInputDefinition[],
  diagnostics: Diagnostic[],
): Readonly<Record<string, readonly string[]>> {
  const known = new Map(definitions.map((definition) => [definition.id, definition]));
  const entries: [string, readonly string[]][] = [];
  for (const [id, value] of Object.entries(values).sort(([left], [right]) => compareUtf8(left, right))) {
    const definition = known.get(id);
    if (definition === undefined) {
      diagnostics.push(projectDiagnostic("project-state.input-unknown", `${ref} does not define input ${id}.`, [id], [ref]));
      continue;
    }
    if (!Array.isArray(value) || value.length === 0 || value.some((entry) => typeof entry !== "string")) {
      diagnostics.push(projectDiagnostic("project-state.input-type", `Input ${id} must be a non-empty list of strings.`, [id], [ref]));
      continue;
    }
    const strings = value as string[];
    if (definition.maxItems !== undefined && strings.length > definition.maxItems) {
      diagnostics.push(projectDiagnostic("project-state.input-count", `Input ${id} accepts at most ${definition.maxItems} item(s).`, [id], [ref]));
      continue;
    }
    if (new Set(strings).size !== strings.length) {
      diagnostics.push(projectDiagnostic("project-state.input-duplicate", `Input ${id} contains duplicate values.`, strings, [ref]));
      continue;
    }
    const pattern = new RegExp(definition.itemPattern, "u");
    const invalidValues = strings.filter((entry) => !pattern.test(entry));
    if (invalidValues.length > 0) {
      diagnostics.push(projectDiagnostic("project-state.input-value", `Input ${id} contains values rejected by its catalog contract.`, invalidValues, [ref]));
      continue;
    }
    entries.push([id, Object.freeze([...strings].sort(compareUtf8))]);
  }
  return Object.freeze(Object.fromEntries(entries));
}

function render(state: DesiredState): string {
  const lines = ["schema: railguard/project/v1"];
  if (state.scope !== undefined) lines.push(`scope: ${state.scope}`);
  lines.push(state.targets.length === 0 ? "targets: []" : "targets:");
  for (const target of state.targets) lines.push(`  - ${target}`);
  lines.push("selections:");
  for (const selection of state.selections) {
    lines.push(`  - ref: ${selection.ref}`);
    if (selection.disabled === true) lines.push("    disabled: true");
    if (Object.keys(selection.inputs).length > 0) {
      lines.push("    inputs:");
      renderInputs(lines, selection.inputs, "      ");
    }
  }
  if (state.selections.length === 0) lines[lines.length - 1] = "selections: []";
  if (state.projects) {
    lines.push("projects:");
    for (const [root, project] of Object.entries(state.projects)) {
      lines.push(`  ${JSON.stringify(root)}:`, "    inputs:");
      for (const [ref, inputs] of Object.entries(project.inputs)) {
        lines.push(`      ${ref}:`);
        renderInputs(lines, inputs, "        ");
      }
    }
  }
  return `${lines.join("\n")}\n`;
}

function renderInputs(lines: string[], inputs: DesiredSelection["inputs"], indent: string): void {
  for (const [id, values] of Object.entries(inputs)) {
    lines.push(`${indent}${id}:`);
    for (const value of values) lines.push(`${indent}  - ${JSON.stringify(value)}`);
  }
}

function schemaDiagnostic(errors: readonly ErrorObject[] | null | undefined): Diagnostic {
  const evidence = (errors ?? []).map((error) => `${error.instancePath || "/"}:${error.keyword}:${error.message ?? "invalid"}`);
  return projectDiagnostic("project-state.schema-invalid", "Desired state does not match railguard/project/v1.", evidence);
}

function projectDiagnostic(code: string, message: string, evidence: readonly string[], subjects: readonly ComponentRef[] = []): Diagnostic {
  return Object.freeze({
    code,
    severity: "failed",
    phase: "project-state",
    subjects: Object.freeze([...subjects]),
    location: Object.freeze({ path: projectPath }),
    message,
    evidence: Object.freeze([...evidence].sort(compareUtf8)),
    impact: "The desired project state cannot be reconciled.",
    action: "Correct the desired selection or input and review the plan again.",
  });
}

function invalid(diagnostics: readonly Diagnostic[]): DesiredStateResult & { readonly kind: "invalid" } {
  const sorted = [...diagnostics].sort(compareDiagnostics);
  const first = sorted[0];
  if (first === undefined) throw new Error("Invalid desired state requires a diagnostic");
  return Object.freeze({
    kind: "invalid",
    diagnostics: Object.freeze([first, ...sorted.slice(1)]) as readonly [Diagnostic, ...Diagnostic[]],
  });
}
