import type {
  CatalogItemView,
  InteractionAction,
  InteractionSession,
  InteractionSnapshot,
} from "../interaction/model.js";
import type { ComponentRef, HarnessTargetId, LanguageId } from "../domain/shared/types.js";
import type { Surroundings } from "../interaction/surroundings.js";
import { compareUtf8 } from "../shared/compare-utf8.js";
import {
  engineRows,
  formatBytes,
  totalBytes,
  type EngineVersions,
} from "../interaction/engine-versions.js";
import {
  componentDetails,
  componentHint,
  componentLabel,
  diagnosticLine,
  draftSummary,
  exitSummary,
  families,
  familyTitle,
  nextSteps,
  planReview,
  receiptSummary,
  scanDetails,
  scanSummary,
} from "./render.js";

export interface Choice<Value> {
  readonly value: Value;
  readonly label: string;
  readonly hint?: string;
}

export interface Progress {
  update(message: string): void;
  stop(message: string): void;
}

/**
 * The prompts the wizard needs. Every prompt resolves to `null` when the user cancels it
 * (Esc or Ctrl+C), which the wizard treats as "go back".
 */
export interface WizardUi {
  intro(title: string): void;
  outro(message: string): void;
  note(message: string, title?: string): void;
  warn(message: string): void;
  error(message: string): void;
  /** With `quitKey`, pressing `q` cancels the prompt. */
  select<Value>(
    message: string,
    options: readonly Choice<Value>[],
    settings?: { readonly quitKey?: boolean },
  ): Promise<Value | null>;
  multiselect<Value>(
    message: string,
    options: readonly Choice<Value>[],
    initial: readonly Value[],
  ): Promise<Value[] | null>;
  groupMultiselect<Value>(
    message: string,
    groups: Readonly<Record<string, readonly Choice<Value>[]>>,
    initial: readonly Value[],
  ): Promise<Value[] | null>;
  searchMultiselect<Value>(
    message: string,
    options: readonly Choice<Value>[],
    initial: readonly Value[],
  ): Promise<Value[] | null>;
  confirm(message: string): Promise<boolean | null>;
  progress(message: string): Progress;
  /** Registers a handler for Ctrl+C while a mutation runs; returns the unregister function. */
  onInterrupt(handler: () => void): () => void;
}

type MenuAction =
  | "configure"
  | "configure-below"
  | "configure-own"
  | "details"
  | "remove-all"
  | "rescan"
  | "versions"
  | "quit";

export interface WizardOptions {
  readonly engines?: EngineVersions;
  /** What is around the folder. Without it the wizard offers every configuration. */
  readonly surroundings?: () => Promise<Surroundings>;
  /** Goes straight to configuring the repositories below the folder, and ends when that is done. */
  readonly repositories?: boolean;
  /** Makes the hooks follow what was applied, also below a folder that governs or did until now, and says what checks each. */
  readonly connect?: (governs: boolean) => Promise<{ readonly lines: readonly string[]; readonly failed: readonly string[] }>;
}

/**
 * Linear interactive flow over the same interaction session the CLI uses: scan, choose
 * components and harnesses, review the exact plan, apply it, and see the receipt.
 */
export async function runWizard(
  session: InteractionSession,
  root: string,
  ui: WizardUi,
  version: string,
  options: WizardOptions = {},
): Promise<InteractionSnapshot> {
  ui.intro(`Railguard ${version}`);
  let around = null as Surroundings | null;
  const scan = async (below?: readonly LanguageId[] | null) => {
    const snapshot = await withProgress(ui, session, "Scanning the repository", {
      type: "scan", root, ...(below === undefined ? {} : { below }),
    });
    if (snapshot.phase === "blocked") {
      ui.error(snapshot.diagnostics.map(diagnosticLine).join("\n") || "The scan is blocked.");
    } else {
      ui.note(scanSummary(snapshot), "Repository");
    }
    return snapshot;
  };
  const look = async () => {
    around = await options.surroundings?.() ?? null;
    return await scan();
  };
  let snapshot = await look();
  let lastReceipt: InteractionSnapshot["receipt"] = null;
  const connect = async (governs: boolean) => {
    const { lines, failed } = await options.connect?.(governs) ?? { lines: [], failed: [] };
    const others = lines.filter((line) => !failed.includes(line));
    if (others.length > 0) ui.note(others.join("\n"), governs ? "Repositories below" : "Git hooks");
    if (failed.length > 0) ui.error(`The configuration was applied, but these are NOT checked. Fix each one, then run railguard connect.\n${failed.join("\n")}`);
  };
  for (;;) {
    const obstacle = snapshot.phase === "blocked" ? "The repository cannot be configured yet." : around?.obstacle ?? null;
    // Asked for the repositories below, nothing else is offered until they are configured.
    const guided = options.repositories === true && obstacle === null && snapshot.repository?.scope !== "repositories";
    const action = guided ? "configure-below"
      : obstacle !== null
        ? await ui.select(obstacle, [
            { value: "rescan", label: "Scan again" },
            { value: "quit", label: "Quit" },
          ] as const, { quitKey: true })
        : await ui.select("What do you want to do?", menu(snapshot, around, options.engines !== undefined), { quitKey: true });
    if (action === null || action === "quit") break;
    if (action === "details") {
      ui.note(scanDetails(snapshot), "Scan details");
    } else if (action === "rescan") {
      snapshot = await look();
    } else if (action === "versions") {
      if (options.engines !== undefined) await manageVersions(ui, options.engines);
    } else if (action === "remove-all") {
      const removed = await removeEverything(session, ui, snapshot);
      if (removed?.receipt) {
        lastReceipt = removed.receipt;
        const governed = snapshot.repository?.scope === "repositories";
        snapshot = await look();
        if (removed.receipt.result === "succeeded") await connect(governed);
      }
    } else {
      const switched = action !== "configure";
      const governed = snapshot.repository?.scope === "repositories";
      if (action === "configure-below") {
        const languages = await pickLanguages(ui, snapshot, around);
        if (languages === null) {
          if (guided) break;
          continue;
        }
        snapshot = await scan(languages);
      } else if (action === "configure-own") {
        snapshot = await scan(null);
      }
      if (snapshot.phase === "blocked") continue;
      const applied = await configure(session, ui, snapshot, switched);
      if (applied?.receipt) lastReceipt = applied.receipt;
      const succeeded = applied?.receipt?.result === "succeeded";
      const ready = succeeded && snapshot.repository?.scope === "repositories";
      const done = guided && applied?.receipt != null;
      // A choice that was not applied leaves the configuration, and what the menu offers, as it was.
      if (!done && (switched || applied?.receipt)) snapshot = await look();
      if (succeeded) await connect(governed || ready);
      if (ready) ui.note(nextSteps(around), "Next steps");
      if (done) break;
    }
  }
  ui.outro(exitSummary(lastReceipt));
  return snapshot;
}

/** Offers what fits the folder: its own code, the repositories below it, or both when it can hold either. */
function menu(snapshot: InteractionSnapshot, around: Surroundings | null, versions: boolean): Choice<MenuAction>[] {
  const code = (snapshot.repository?.languages.length ?? 0) > 0;
  const below = around?.below ?? [];
  const fits = { own: code || below.length === 0, below: around === null || !code || below.length > 0 };
  const names = below.map(({ path }) => path);
  const found = names.length === 0 ? "one configuration checks them all"
    : names.slice(0, 3).join(", ") + (names.length > 3 ? ` and ${names.length - 3} more` : "");
  const choices: Choice<MenuAction>[] = [];
  if (snapshot.repository?.management !== "uninitialized") {
    choices.push({ value: "configure", label: "Change components or harnesses" });
    if (snapshot.repository?.scope === "repositories") {
      if (code) choices.push({ value: "configure-own", label: "Configure this repository instead of the ones below" });
    } else if (around !== null && fits.below) {
      choices.push({ value: "configure-below", label: "Configure the repositories below instead of this folder", hint: found });
    }
    choices.push({ value: "remove-all", label: "Remove everything Railguard manages" });
  } else {
    if (fits.own) {
      choices.push({
        value: "configure", label: "Configure this repository",
        hint: around?.above ? `replaces here the configuration of ${around.above}` : "choose components, then harnesses, then review",
      });
    }
    // A folder without code of its own is more likely to hold other repositories.
    if (fits.below) choices.splice(code ? 1 : 0, 0, { value: "configure-below", label: "Configure the repositories below this folder", hint: found });
  }
  choices.push(
    { value: "details", label: "Show scan details" },
    { value: "rescan", label: "Scan again" },
    ...(versions ? [{ value: "versions" as const, label: "Manage cached Railguard versions" }] : []),
    { value: "quit", label: "Quit", hint: "or press q" },
  );
  return choices;
}

async function pickLanguages(
  ui: WizardUi,
  snapshot: InteractionSnapshot,
  around: Surroundings | null,
): Promise<LanguageId[] | null> {
  const languages = [...new Set(snapshot.catalog.flatMap((item) => item.languages))].sort(compareUtf8);
  const using = (language: LanguageId) =>
    (around?.below ?? []).filter((repository) => repository.languages.includes(language)).map(({ path }) => path);
  return await ui.multiselect(
    "Which languages do the repositories below use? (Space toggles, Enter confirms)",
    languages.map((language) => {
      const found = using(language);
      return { value: language, label: language, ...(found.length === 0 ? {} : { hint: `found in ${found.slice(0, 3).join(", ")}` }) };
    }),
    languages.filter((language) => using(language).length > 0),
  );
}

async function configure(
  session: InteractionSession,
  ui: WizardUi,
  scanned: InteractionSnapshot,
  switched: boolean,
): Promise<InteractionSnapshot | null> {
  const managed = scanned.repository?.management !== "uninitialized";
  const picked = await pickComponents(ui, scanned, "family", switched);
  if (picked === null) return null;
  let snapshot = await replaceSelections(session, scanned, picked);
  for (;;) {
    ui.note(draftSummary(snapshot), "Selection");
    showBlockers(ui, snapshot);
    const step = await ui.select("Next step", [
      ...(snapshot.draft?.blocked === true || (snapshot.draft?.directSelections.length ?? 0) === 0 && !managed
        ? []
        : [{ value: "targets" as const, label: "Choose harnesses and review the plan" }]),
      { value: "family" as const, label: "Change components by family" },
      { value: "search" as const, label: "Change components by search" },
      { value: "info" as const, label: "Read a component's details" },
      { value: "back" as const, label: "Back to the main menu" },
    ]);
    if (step === null || step === "back") return null;
    if (step === "info") {
      await showComponentInformation(ui, snapshot);
      continue;
    }
    if (step === "family" || step === "search") {
      const picked = await pickComponents(ui, snapshot, step);
      if (picked !== null) snapshot = await replaceSelections(session, snapshot, picked);
      continue;
    }
    const targets = await pickTargets(ui, snapshot);
    if (targets === null) continue;
    snapshot = await session.dispatch({
      type: "replace-draft",
      selections: snapshot.draft?.selectionInputs ?? [],
      targets,
    });
    if (snapshot.draft?.blocked === true) continue;
    const reviewed = await reviewAndApply(session, ui, { type: "request-plan", mode: "reconcile" });
    if (reviewed === "edit") continue;
    return reviewed;
  }
}

async function removeEverything(
  session: InteractionSession,
  ui: WizardUi,
  scanned: InteractionSnapshot,
): Promise<InteractionSnapshot | null> {
  const drafted = await session.dispatch({
    type: "replace-draft",
    selections: [],
    targets: scanned.repository?.installedTargets ?? [],
  });
  if (drafted.draft?.blocked === true) {
    showBlockers(ui, drafted);
    return null;
  }
  const reviewed = await reviewAndApply(session, ui, { type: "request-plan", mode: "remove" });
  return reviewed === "edit" ? null : reviewed;
}

/** Shows the exact plan and applies it only after an explicit confirmation. */
async function reviewAndApply(
  session: InteractionSession,
  ui: WizardUi,
  request: Extract<InteractionAction, { readonly type: "request-plan" }>,
): Promise<InteractionSnapshot | "edit" | null> {
  const planned = await withProgress(ui, session, "Preparing the exact plan", request);
  ui.note(planReview(planned), planned.plan?.mode === "remove" ? "Removal plan" : "Plan");
  if (planned.plan?.approvable !== true || planned.plan.id === null) {
    showBlockers(ui, planned);
    const next = await ui.select("The plan cannot be applied.", [
      { value: "edit" as const, label: "Change the selection" },
      { value: "back" as const, label: "Back to the main menu" },
    ]);
    return next === "edit" ? "edit" : null;
  }
  const decision = await ui.select("Apply this exact plan?", [
    { value: "apply" as const, label: "Apply", hint: `${planned.plan.changes.length} change(s)` },
    { value: "edit" as const, label: "Change the selection" },
    { value: "cancel" as const, label: "Cancel" },
  ]);
  if (decision === "edit") return "edit";
  if (decision !== "apply") return null;
  const unregister = ui.onInterrupt(() => {
    void session.dispatch({ type: "cancel-operation" });
  });
  try {
    const applied = await withProgress(ui, session, "Applying", { type: "approve-plan", planId: planned.plan.id });
    if (applied.receipt !== null) ui.note(receiptSummary(applied.receipt), "Receipt");
    return applied;
  } finally {
    unregister();
  }
}

async function pickComponents(
  ui: WizardUi,
  snapshot: InteractionSnapshot,
  mode: "family" | "search",
  switched = false,
): Promise<ComponentRef[] | null> {
  const recommend = switched || snapshot.repository?.management === "uninitialized";
  // A repository runs its own checks on its own code. A folder can keep what it had for other languages.
  const code = snapshot.repository?.scope === "repository" && switched ? snapshot.repository.languages : null;
  const fits = (ref: ComponentRef) => {
    const languages = snapshot.catalog.find((item) => item.ref === ref)?.languages ?? [];
    return code === null || languages.length === 0 || languages.some((language) => code.includes(language));
  };
  const initial = [
    ...(snapshot.repository?.installedDirectSelections ?? []).filter(fits),
    ...(recommend ? snapshot.recommendations.map(({ ref }) => ref) : []),
  ];
  const selected = snapshot.draft?.directSelections ?? initial;
  const catalog = snapshot.catalog;
  const choice = (item: CatalogItemView): Choice<ComponentRef> => ({
    value: item.ref,
    label: componentLabel(item),
    hint: componentHint(item),
  });
  if (mode === "search") {
    return await ui.searchMultiselect(
      "Type to filter; Space selects, Enter confirms",
      catalog.map((item) => ({ ...choice(item), label: item.ref })),
      selected,
    );
  }
  const groups: Record<string, Choice<ComponentRef>[]> = {};
  for (const family of families) {
    const items = catalog.filter((item) => item.kind === family.id);
    if (items.length > 0) groups[familyTitle(family)] = items.map(choice);
  }
  return await ui.groupMultiselect("Select components (Space toggles, Enter confirms)", groups, selected);
}

async function pickTargets(ui: WizardUi, snapshot: InteractionSnapshot): Promise<HarnessTargetId[] | null> {
  const harnesses = [...(snapshot.repository?.harnesses ?? [])].sort(
    (left, right) => Number(right.detected) - Number(left.detected) || left.id.localeCompare(right.id),
  );
  const skills = snapshot.draft?.components.some(({ ref }) => ref.startsWith("skill:")) ?? false;
  for (;;) {
    const targets = await ui.multiselect(
      "Configure these harnesses (Space toggles, Enter confirms)",
      harnesses.map((harness) => ({
        value: harness.id,
        label: harness.id,
        hint: harness.detected ? `detected ${firstLine(harness.version)}`.trim() : "not detected",
      })),
      snapshot.draft?.targets ?? [],
    );
    if (targets === null || targets.length > 0 || !skills) return targets;
    ui.warn("Select at least one harness with Space: without one, the selected skills are not installed.");
  }
}

async function showComponentInformation(ui: WizardUi, snapshot: InteractionSnapshot): Promise<void> {
  const ref = await ui.select(
    "Which component?",
    snapshot.catalog.map((item) => ({ value: item.ref, label: item.ref, hint: componentHint(item) })),
  );
  const item = snapshot.catalog.find((entry) => entry.ref === ref);
  if (item !== undefined) ui.note(componentDetails(item), componentLabel(item));
}

async function replaceSelections(
  session: InteractionSession,
  snapshot: InteractionSnapshot,
  refs: readonly ComponentRef[],
): Promise<InteractionSnapshot> {
  // Rebuild from the installed state so unchecking a re-enabled member restores its exclusion.
  return await session.dispatch({
    type: "compose-draft",
    base: "installed",
    recommended: false,
    add: refs.map((ref) => ({ ref })),
    remove: (snapshot.repository?.installedDirectSelections ?? []).filter((ref) => !refs.includes(ref)),
    setInputs: [],
    targets: snapshot.draft?.targets ?? null,
  });
}

function showBlockers(ui: WizardUi, snapshot: InteractionSnapshot): void {
  const blockers = snapshot.diagnostics.filter(
    (diagnostic) => diagnostic.severity === "blocked" || diagnostic.severity === "failed",
  );
  if (blockers.length > 0) ui.warn(blockers.map(diagnosticLine).join("\n"));
}

/** Dispatches an action while a spinner mirrors the session's running task. */
async function withProgress(
  ui: WizardUi,
  session: InteractionSession,
  message: string,
  action: InteractionAction,
): Promise<InteractionSnapshot> {
  const progress = ui.progress(message);
  const unsubscribe = session.subscribe(({ event }) => {
    if (event.type === "task" && event.task.state === "running") {
      const count = event.task.current !== undefined && event.task.total !== undefined
        ? ` (${event.task.current}/${event.task.total})`
        : "";
      progress.update(`${message}: ${event.task.label}${count}`);
    }
  });
  try {
    const snapshot = await session.dispatch(action);
    progress.stop(`${message}: done`);
    return snapshot;
  } catch (error) {
    progress.stop(`${message}: failed`);
    throw error;
  } finally {
    unsubscribe();
  }
}

function firstLine(value: string | null): string {
  return (value ?? "").split("\n")[0] ?? "";
}

/** Lets the user pick cached engine versions to delete; a launcher downloads them again if needed. */
async function manageVersions(ui: WizardUi, engines: EngineVersions): Promise<void> {
  const view = await engines.view();
  if (view.engines.length === 0) {
    ui.note(`No Railguard engines are cached in ${view.cacheRoot}.`, "Cached versions");
    return;
  }
  // Sizes and marks go in the label: clack shows a hint only on the focused option.
  const rows = engineRows(view);
  const choices = view.engines.map((engine, index) => ({ value: engine.version, label: rows[index] ?? engine.version }));
  const selected = await ui.multiselect("Select the cached versions to remove (Space marks, Enter confirms)", choices, []);
  if (selected === null || selected.length === 0) return;
  const size = formatBytes(totalBytes(view.engines, selected));
  const confirmed = await ui.confirm(`Remove ${selected.join(", ")} (${size})?`);
  if (confirmed !== true) return;
  await engines.remove(selected);
  const note = view.pinned !== null && selected.includes(view.pinned)
    ? `\nThis repository pins ${view.pinned}; its launcher downloads it again on the next command.`
    : "";
  ui.note(`Removed ${selected.join(", ")} (${size}).${note}`, "Cached versions");
}
