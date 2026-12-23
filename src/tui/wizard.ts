import type {
  CatalogItemView,
  InteractionAction,
  InteractionSession,
  InteractionSnapshot,
} from "../interaction/model.js";
import type { ComponentRef, HarnessTargetId, LanguageId } from "../domain/shared/types.js";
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
  | "details"
  | "remove-all"
  | "rescan"
  | "versions"
  | "quit";

/**
 * Linear interactive flow over the same interaction session the CLI uses: scan, choose
 * components and harnesses, review the exact plan, apply it, and see the receipt.
 */
export async function runWizard(
  session: InteractionSession,
  root: string,
  ui: WizardUi,
  version: string,
  engines?: EngineVersions,
): Promise<InteractionSnapshot> {
  ui.intro(`Railguard ${version}`);
  const scan = async (below?: readonly LanguageId[]) => {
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
  let snapshot = await scan();
  let lastReceipt: InteractionSnapshot["receipt"] = null;
  for (;;) {
    const action = snapshot.phase === "blocked"
      ? await ui.select("The repository cannot be configured yet.", [
          { value: "rescan", label: "Scan again" },
          { value: "quit", label: "Quit" },
        ] as const)
      : await ui.select("What do you want to do?", menu(snapshot, engines !== undefined), { quitKey: true });
    if (action === null || action === "quit") break;
    if (action === "details") {
      ui.note(scanDetails(snapshot), "Scan details");
    } else if (action === "rescan") {
      snapshot = await scan();
    } else if (action === "versions") {
      if (engines !== undefined) await manageVersions(ui, engines);
    } else {
      if (action === "configure-below") {
        const languages = await pickLanguages(ui, snapshot);
        if (languages === null) continue;
        snapshot = await scan(languages);
        if (snapshot.phase === "blocked") continue;
      } else if (action === "configure" && !isManaged(snapshot) && snapshot.repository?.scope === "repositories") {
        snapshot = await scan();
      }
      const applied = action === "remove-all"
        ? await removeEverything(session, ui, snapshot)
        : await configure(session, ui, snapshot);
      if (applied?.receipt) {
        lastReceipt = applied.receipt;
        snapshot = await scan();
      }
    }
  }
  ui.outro(exitSummary(lastReceipt));
  return snapshot;
}

function isManaged(snapshot: InteractionSnapshot): boolean {
  return snapshot.repository?.management !== "uninitialized";
}

function menu(snapshot: InteractionSnapshot, versions: boolean): Choice<MenuAction>[] {
  const own: Choice<MenuAction> = {
    value: "configure", label: "Configure this repository", hint: "choose components, then harnesses, then review",
  };
  const below: Choice<MenuAction> = {
    value: "configure-below", label: "Configure the repositories below this folder", hint: "one configuration checks them all",
  };
  const choices: Choice<MenuAction>[] = isManaged(snapshot)
    ? [
        { value: "configure", label: "Change components or harnesses" },
        { value: "remove-all", label: "Remove everything Railguard manages" },
      ]
    // A folder without code of its own is more likely to hold other repositories.
    : (snapshot.repository?.languages.length ?? 0) > 0 ? [own, below] : [below, own];
  choices.push(
    { value: "details", label: "Show scan details" },
    { value: "rescan", label: "Scan again" },
    ...(versions ? [{ value: "versions" as const, label: "Manage cached Railguard versions" }] : []),
    { value: "quit", label: "Quit", hint: "or press q" },
  );
  return choices;
}

async function pickLanguages(ui: WizardUi, snapshot: InteractionSnapshot): Promise<LanguageId[] | null> {
  const languages = [...new Set(snapshot.catalog.flatMap((item) => item.languages))].sort(compareUtf8);
  return await ui.multiselect(
    "Which languages do the repositories below use? (Space toggles, Enter confirms)",
    languages.map((language) => ({ value: language, label: language })),
    [],
  );
}

async function configure(
  session: InteractionSession,
  ui: WizardUi,
  scanned: InteractionSnapshot,
): Promise<InteractionSnapshot | null> {
  const managed = scanned.repository?.management !== "uninitialized";
  const picked = await pickComponents(ui, scanned, "family");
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
): Promise<ComponentRef[] | null> {
  const initial = snapshot.repository?.management === "uninitialized"
    ? snapshot.recommendations.map(({ ref }) => ref)
    : snapshot.repository?.installedDirectSelections ?? [];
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
  return await ui.multiselect(
    "Configure these harnesses (Space toggles, Enter confirms)",
    harnesses.map((harness) => ({
      value: harness.id,
      label: harness.id,
      hint: harness.detected ? `detected ${firstLine(harness.version)}`.trim() : "not detected",
    })),
    snapshot.draft?.targets ?? [],
  );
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
