import { execFile } from "node:child_process";
import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { runProductCommand } from "../../src/cli/command-runner.js";
import type { ExecutableProbe } from "../../src/domain/harness/model.js";
import { componentRef, harnessTargetId } from "../../src/domain/shared/types.js";
import type { EngineVersions } from "../../src/interaction/engine-versions.js";
import { createInteractionRuntime } from "../../src/interaction/interaction-session.js";
import { runWizard, type Choice, type WizardUi } from "../../src/tui/wizard.js";
import { surroundingsOf } from "../../src/cli/surroundings.js";
import { createTempRepository } from "../helpers/temp-repository.js";

const execute = promisify(execFile);
const probe: ExecutableProbe = {
  async probe(command) {
    return { detected: command === "codex", path: `/test/bin/${command}`, version: "test", diagnostics: [] };
  },
};

const installed: ExecutableProbe = {
  probe: async (command) => ({ detected: true, path: `/test/bin/${command}`, version: "test", diagnostics: [] }),
};

type Answer =
  | { readonly select: string | ((values: readonly unknown[]) => unknown) }
  | { readonly pick: readonly string[] }
  | { readonly confirm: boolean }
  | "cancel";

/** A UI that answers prompts from a script and records everything shown. */
function scriptedUi(answers: Answer[]) {
  const shown: string[] = [];
  const prompts: string[] = [];
  const next = (message: string): Answer => {
    prompts.push(message);
    const answer = answers.shift();
    if (answer === undefined) throw new Error(`No scripted answer for: ${message}`);
    return answer;
  };
  const choose = <Value>(message: string, options: readonly Choice<Value>[]): Value | null => {
    const answer = next(message);
    if (answer === "cancel") return null;
    if (!("select" in answer)) throw new Error(`Expected a select answer for: ${message}`);
    const values = options.map((option) => option.value);
    if (typeof answer.select === "function") return answer.select(values) as Value;
    const match = values.find((value) => value === answer.select);
    if (match === undefined) throw new Error(`"${answer.select}" is not offered by: ${message} (${JSON.stringify(values)})`);
    return match;
  };
  const pick = <Value>(message: string): Value[] | null => {
    const answer = next(message);
    if (answer === "cancel") return null;
    if (!("pick" in answer)) throw new Error(`Expected a pick answer for: ${message}`);
    return [...answer.pick] as Value[];
  };
  const ui: WizardUi = {
    intro: (title) => shown.push(title),
    outro: (message) => shown.push(message),
    note: (message, title) => shown.push(`${title ?? ""}\n${message}`),
    warn: (message) => shown.push(`WARN ${message}`),
    error: (message) => shown.push(`ERROR ${message}`),
    select: async (message, options) => choose(message, options),
    multiselect: async (message) => pick(message),
    groupMultiselect: async (message, groups) => {
      shown.push(`GROUPS ${Object.keys(groups).join(",")}`);
      return pick(message);
    },
    searchMultiselect: async (message) => pick(message),
    confirm: async (message) => {
      const answer = next(message);
      return answer === "cancel" ? null : "confirm" in answer ? answer.confirm : null;
    },
    progress: () => ({ update: () => undefined, stop: (message) => shown.push(message) }),
    onInterrupt: () => () => undefined,
  };
  return { ui, shown, prompts };
}

describe("interactive wizard", () => {
  it("configures, reviews, applies and removes through the shared interaction session", async () => {
    const repository = await createTempRepository({ "go.mod": "module example.com/wizard\n\ngo 1.24\n" });
    await execute("git", ["init", "--quiet", repository.root]);
    const runtime = await createInteractionRuntime({ executableProbe: probe });
    const script = scriptedUi([
      { select: "configure" },
      { pick: ["skill:build-e2e-test-suite"] },
      { select: "info" },
      { select: "skill:testing" },
      { select: "targets" },
      { pick: ["codex"] },
      { select: "apply" },
      { select: "remove-all" },
      { select: "apply" },
      { select: "quit" },
    ]);
    try {
      const final = await runWizard(runtime.session, repository.root, script.ui, "test");

      const text = script.shown.join("\n");
      expect(text).toContain("GROUPS 📦 Packs,🧠 Skills,🧪 Quality,🌿 Git hooks");
      expect(text).toContain("+ skill:testing");
      expect(text).toMatch(/File changes \(\d+\)/);
      expect(text).toContain("Result   succeeded");
      expect(text).toContain("Removal plan");
      expect(script.shown.at(-1)).toMatch(/succeeded: [1-9]\d* path\(s\) changed/);
      expect(final.repository?.management).toBe("uninitialized");
      await expect(stat(join(repository.root, ".agents/skills/testing/SKILL.md"))).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await Promise.all([runtime.dispose(), repository.cleanup()]);
    }
  }, 60_000);

  it("starts the first setup from what each detected language recommends and keeps later choices", async () => {
    const repository = await createTempRepository({
      "api/Cargo.toml": '[package]\nname = "api"\nversion = "0.1.0"\nedition = "2024"\n',
      "web/package.json": '{ "name": "web" }\n',
      "web/tsconfig.json": "{}\n",
    });
    await execute("git", ["init", "--quiet", repository.root]);
    const runtime = await createInteractionRuntime({ executableProbe: probe });
    const script = scriptedUi([
      { select: "configure" },
      { pick: ["verification-profile:rust-quality"] },
      { select: "family" },
      "cancel",
      { select: "back" },
      { select: "quit" },
    ]);
    const offered: (readonly unknown[])[] = [];
    const group = script.ui.groupMultiselect;
    script.ui.groupMultiselect = (message, groups, initial) => {
      offered.push(initial);
      return group(message, groups, initial);
    };
    try {
      await runWizard(runtime.session, repository.root, script.ui, "test");
      expect(offered).toEqual([
        ["verification-profile:rust-quality", "verification-profile:typescript-quality"],
        ["verification-profile:rust-quality"],
      ]);
    } finally {
      await Promise.all([runtime.dispose(), repository.cleanup()]);
    }
  }, 60_000);

  it("configures the repositories below a folder from the languages they use", async () => {
    const repository = await createTempRepository({ "README.md": "# Hub\n" });
    await execute("git", ["init", "--quiet", repository.root]);
    const runtime = await createInteractionRuntime({ executableProbe: probe });
    const script = scriptedUi([
      // Without code of its own, this is the first thing the menu offers.
      { select: (values) => values[0] },
      { pick: ["typescript"] },
      "cancel",
      // Going back leaves the choice open.
      { select: "configure" },
      "cancel",
      { select: "configure-below" },
      { pick: ["go", "rust"] },
      { pick: ["skill:testing", "verification-profile:rust-quality"] },
      { select: "targets" },
      { pick: ["codex"] },
      { select: "apply" },
      { select: "remove-all" },
      { select: "apply" },
      { select: "quit" },
    ]);
    const offered: (readonly unknown[])[] = [];
    const group = script.ui.groupMultiselect;
    script.ui.groupMultiselect = (message, groups, initial) => {
      offered.push(initial);
      return group(message, groups, initial);
    };
    const session = runtime.session;
    let configured = "";
    const dispatch = session.dispatch.bind(session);
    session.dispatch = async (action) => {
      if (action.type === "request-plan" && action.mode === "remove") {
        configured = await readFile(join(repository.root, ".railguard/project.yaml"), "utf8");
      }
      return await dispatch(action);
    };
    try {
      const final = await runWizard(session, repository.root, script.ui, "test");
      expect(offered).toEqual([
        ["verification-profile:secret-guard", "verification-profile:typescript-quality"],
        [],
        expect.arrayContaining(["verification-profile:go-quality", "verification-profile:rust-quality", "verification-profile:secret-guard", "skill:develop-go-hexagonal-service"]),
      ]);
      expect(configured).toBe("schema: railguard/project/v1\nscope: repositories\ntargets:\n  - codex\nselections:\n  - ref: skill:testing\n  - ref: verification-profile:rust-quality\n");
      // The checks need Rust where the code is, not here: the probe finds no cargo.
      expect(script.shown.join("\n")).toContain("Result   succeeded");
      expect(script.shown.join("\n")).toContain("Checks       the repositories below this folder");
      expect(final.repository).toMatchObject({ management: "uninitialized", scope: "repository" });
    } finally {
      await Promise.all([runtime.dispose(), repository.cleanup()]);
    }
  }, 60_000);

  it("offers only what fits the folder and corrects a wrong choice without starting over", async () => {
    const repository = await createTempRepository({
      ".gitignore": "/work/\n",
      "work/case/payments/go.mod": "module example.com/payments\n\ngo 1.24\n",
      "web/package.json": "{}\n",
      "web/tsconfig.json": "{}\n",
    });
    const root = repository.root;
    for (const path of ["", "work/case/payments", "web"]) await execute("git", ["init", "--quiet", join(root, path)]);
    // The guard between worktrees is a bare repository, not a checkout.
    await execute("git", ["init", "--quiet", "--bare", join(root, "work/.git")]);
    // Someone configured the folder as if it were one of its repositories.
    const runtime = await createInteractionRuntime({ executableProbe: installed });
    const configured = async () => await readFile(join(root, ".railguard/project.yaml"), "utf8");
    const offered: (readonly unknown[])[] = [];
    const keep = (choose: string) => ({ select: (values: readonly unknown[]) => { offered.push(values); return choose; } });
    const script = scriptedUi([
      keep("configure-below"),
      { pick: ["go", "typescript"] },
      "cancel",
      keep("quit"),
    ]);
    const languages: unknown[] = [];
    const multiselect = script.ui.multiselect;
    script.ui.multiselect = async (message, options, initial) => {
      languages.push(initial, options.filter(({ hint }) => hint?.startsWith("found in")).map(({ hint }) => hint));
      return await multiselect(message, options, initial);
    };
    let connections = 0;
    const options = { surroundings: () => surroundingsOf(root), connect: async () => {
      connections += 1;
      return Promise.resolve({ lines: ["web: checked on pre-commit.", "app: NOT connected"], failed: ["app: NOT connected"] });
    } };
    try {
      await runWizard(runtime.session, root, script.ui, "test", options);
      expect(offered[0]).toEqual(["configure-below", "details", "rescan", "quit"]);
      expect(offered[1]).toEqual(offered[0]);
      expect(languages).toEqual([["go", "typescript"], ["found in work/case/payments", "found in web"]]);

      await runtime.session.dispatch({ type: "scan", root });
      await runProductCommand(runtime, {
        command: "init", root, recommended: false, add: [componentRef("verification-profile:change-guard"), componentRef("git-gate:pre-push-verify")],
        targets: [harnessTargetId("codex")], setInputs: [], approve: true,
      });
      expect(await configured()).not.toContain("scope:");
      const correction = scriptedUi([
        keep("configure-below"),
        "cancel",
        keep("configure-below"),
        { pick: ["go"] },
        { pick: ["verification-profile:change-guard", "verification-profile:go-quality"] },
        { select: "targets" },
        { pick: ["codex"] },
        { select: "apply" },
        keep("quit"),
      ]);
      await runWizard(runtime.session, root, correction.ui, "test", options);
      expect(offered[2]).toEqual(["configure", "configure-below", "remove-all", "details", "rescan", "quit"]);
      expect(await configured()).toContain("scope: repositories\n");
      expect(offered[4]).toEqual(["configure", "remove-all", "details", "rescan", "quit"]);
      const steps = correction.shown.find((text) => text.startsWith("Next steps")) ?? "";
      expect(steps).toContain("Add to .gitignore, so that this folder does not commit them: /web/\n");
      expect(steps).toContain("After checking out another repository below, run here: railguard connect");
      expect(correction.shown).toContain("Repositories below\nweb: checked on pre-commit.");
      expect(correction.shown.some((text) => text.includes("NOT checked") && text.includes("app: NOT connected"))).toBe(true);
      expect(connections).toBe(1);
    } finally {
      await Promise.all([runtime.dispose(), repository.cleanup()]);
    }
  }, 60_000);

  it("goes straight to the repositories below when asked, and ends when they are configured", async () => {
    const repository = await createTempRepository({ "go.mod": "module example.com/own\n\ngo 1.24\n" });
    await execute("git", ["init", "--quiet", repository.root]);
    const runtime = await createInteractionRuntime({ executableProbe: installed });
    const options = { surroundings: () => surroundingsOf(repository.root), repositories: true };
    try {
      const cancelled = scriptedUi(["cancel"]);
      await runWizard(runtime.session, repository.root, cancelled.ui, "test", options);
      expect(cancelled.prompts).toEqual([expect.stringContaining("Which languages do the repositories below use?")]);
      const script = scriptedUi([
        { pick: ["rust"] },
        { pick: ["verification-profile:rust-quality"] },
        { select: "back" },
        { pick: ["rust"] },
        { pick: ["verification-profile:rust-quality", "skill:testing"] },
        { select: "targets" },
        { pick: [] },
        { pick: ["codex"] },
        { select: "apply" },
      ]);
      await runWizard(runtime.session, repository.root, script.ui, "test", options);
      expect(script.shown).toContainEqual(expect.stringContaining("Select at least one harness"));
      expect(await readFile(join(repository.root, ".railguard/project.yaml"), "utf8")).toContain("scope: repositories\n");

      // With code of its own the folder can go back, and keeps only what checks that code.
      const back = scriptedUi([
        { select: "configure-own" },
        { pick: ["verification-profile:go-quality"] },
        { select: "targets" },
        { pick: ["codex"] },
        { select: "apply" },
        { select: "quit" },
      ]);
      const initial: (readonly unknown[])[] = [];
      const group = back.ui.groupMultiselect;
      back.ui.groupMultiselect = async (message, groups, selected) => {
        initial.push(selected);
        return await group(message, groups, selected);
      };
      await runWizard(runtime.session, repository.root, back.ui, "test", { surroundings: options.surroundings });
      expect(initial[0]).toContain("verification-profile:go-quality");
      expect(initial[0]).not.toContain("verification-profile:rust-quality");
      expect(await readFile(join(repository.root, ".railguard/project.yaml"), "utf8")).not.toContain("scope:");
    } finally {
      await Promise.all([runtime.dispose(), repository.cleanup()]);
    }
  }, 60_000);

  it("says at once when the folder is not the root of a repository", async () => {
    const repository = await createTempRepository({ "inner/README.md": "# Inner\n" });
    const runtime = await createInteractionRuntime({ executableProbe: probe });
    const inner = join(repository.root, "inner");
    const open = async (root: string, answers: Answer[]) => {
      const script = scriptedUi(answers);
      await runWizard(runtime.session, root, script.ui, "test", { surroundings: () => surroundingsOf(root) });
      return script.prompts;
    };
    try {
      expect(await open(repository.root, [{ select: "quit" }])).toEqual([expect.stringContaining("Run git init in it")]);
      await execute("git", ["init", "--quiet", repository.root]);
      expect(await open(inner, [{ select: "quit" }])).toEqual([expect.stringContaining("Run railguard in ")]);
      expect(await open(repository.root, [{ select: "rescan" }, { select: "quit" }])).toHaveLength(2);
    } finally {
      await Promise.all([runtime.dispose(), repository.cleanup()]);
    }
  }, 60_000);

  it("preserves pack exclusions across edits and enables only checked members", async () => {
    const repository = await goRepository();
    const runtime = await createInteractionRuntime({ executableProbe: probe });
    const pack = componentRef("pack:testing-foundation");
    const testing = componentRef("skill:testing");
    const e2e = componentRef("skill:build-e2e-test-suite");
    const session = runtime.session;
    try {
      await session.dispatch({ type: "scan", root: repository.root });
      await session.dispatch({
        type: "replace-draft",
        selections: [{ ref: pack }, { ref: testing, disabled: true }, { ref: e2e, disabled: true }],
        targets: [harnessTargetId("codex")],
      });
      const planned = await session.dispatch({ type: "request-plan", mode: "reconcile" });
      await session.dispatch({ type: "approve-plan", planId: planned.plan!.id! });

      const script = scriptedUi([
        { select: "configure" },
        { pick: [pack, e2e] },
        { select: "search" },
        { pick: [pack, testing] },
        { select: "targets" },
        { pick: ["codex"] },
        { select: "apply" },
        { select: "quit" },
      ]);
      const group = script.ui.groupMultiselect;
      script.ui.groupMultiselect = (message, groups, initial) => {
        expect(initial).toEqual([pack]);
        expect(session.snapshot.repository?.installedDirectSelections).toEqual([pack]);
        return group(message, groups, initial);
      };
      const targets = script.ui.multiselect;
      script.ui.multiselect = (message, options, initial) => {
        expect(initial).toEqual(["codex"]);
        return targets(message, options, initial);
      };
      const final = await runWizard(session, repository.root, script.ui, "test");
      expect(final.repository?.installedDirectSelections).toEqual([pack, testing]);
      expect(final.repository?.installedComponents).toContain(testing);
      expect(final.repository?.installedComponents).not.toContain(e2e);
      const application = runtime.applicationRuntime.application;
      const installed = await application.scan(repository.root);
      const invalid = await application.prepareRemove(installed, { components: [e2e] });
      expect(invalid.diagnostics.map(({ code }) => code)).toContain("remove.selection.not-direct");
      expect(invalid.resolution.components.map(({ ref }) => ref)).not.toContain(e2e);
      const removal = await runProductCommand(runtime, {
        command: "remove", root: repository.root, all: true, components: [], approve: true,
      });
      expect(removal.verdict).toBe("SUCCEEDED");
      await expect(stat(join(repository.root, ".railguard/project.yaml"))).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await Promise.all([runtime.dispose(), repository.cleanup()]);
    }
  }, 60_000);

  it("applies nothing when the plan is not confirmed and goes back on cancel", async () => {
    const repository = await createTempRepository({ "go.mod": "module example.com/wizard\n\ngo 1.24\n" });
    await execute("git", ["init", "--quiet", repository.root]);
    const runtime = await createInteractionRuntime({ executableProbe: probe });
    const script = scriptedUi([
      { select: "configure" },
      { pick: ["skill:testing"] },
      { select: "targets" },
      { pick: ["codex"] },
      { select: "cancel" },
      "cancel",
    ]);
    try {
      const final = await runWizard(runtime.session, repository.root, script.ui, "test");

      expect(final.receipt).toBeNull();
      expect(script.shown.at(-1)).toBe("No repository changes applied.");
      await expect(readFile(join(repository.root, "AGENTS.md"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await Promise.all([runtime.dispose(), repository.cleanup()]);
    }
  }, 60_000);

  it("builds and applies exactly the plan the CLI builds for the same request", async () => {
    const cliRepository = await goRepository();
    const wizardRepository = await goRepository();
    const everything: ExecutableProbe = {
      async probe(command) {
        return { detected: true, path: `/test/bin/${command}`, version: "test", diagnostics: [] };
      },
    };
    const cliRuntime = await createInteractionRuntime({ executableProbe: everything });
    const wizardRuntime = await createInteractionRuntime({ executableProbe: everything });
    try {
      const cliRun = await runProductCommand(cliRuntime, {
        command: "init",
        root: cliRepository.root,
        recommended: true,
        add: [],
        targets: [harnessTargetId("codex")],
        setInputs: [],
        approve: false,
      });
      const script = scriptedUi([
        { select: "configure" },
        { pick: cliRun.direct_selections },
        { select: "targets" },
        { pick: ["codex"] },
        { select: "apply" },
        { select: "quit" },
      ]);
      const approved: string[] = [];
      const session = wizardRuntime.session;
      const dispatch = session.dispatch.bind(session);
      session.dispatch = async (action) => {
        if (action.type === "approve-plan") approved.push(action.planId);
        return await dispatch(action);
      };
      await runWizard(session, wizardRepository.root, script.ui, "test");

      expect(cliRun.direct_selections.length).toBeGreaterThan(0);
      expect(approved).toEqual([cliRun.plan?.plan_id]);
      expect(script.shown.join("\n")).toContain("Result   succeeded");
    } finally {
      await Promise.all([
        cliRuntime.dispose(),
        wizardRuntime.dispose(),
        cliRepository.cleanup(),
        wizardRepository.cleanup(),
      ]);
    }
  }, 90_000);

  it("scans an empty non-Git directory without blocking or writing anything", async () => {
    const repository = await createTempRepository({});
    const runtime = await createInteractionRuntime({ executableProbe: probe });
    const script = scriptedUi([{ select: "quit" }]);
    try {
      await runWizard(runtime.session, repository.root, script.ui, "test");

      expect(script.shown.join("\n")).toContain("Stack        none detected");
      expect(script.prompts).toEqual(["What do you want to do?"]);
      expect(await readdir(repository.root)).toEqual([]);
    } finally {
      await Promise.all([runtime.dispose(), repository.cleanup()]);
    }
  });

  it("shows scan details without printing the unchanged summary again", async () => {
    const repository = await createTempRepository({});
    const runtime = await createInteractionRuntime({ executableProbe: probe });
    const script = scriptedUi([{ select: "details" }, { select: "quit" }]);
    try {
      await runWizard(runtime.session, repository.root, script.ui, "test");

      const titles = script.shown.map((entry) => entry.split("\n")[0]);
      expect(titles.filter((title) => title === "Repository")).toHaveLength(1);
      expect(titles.indexOf("Scan details")).toBeGreaterThan(titles.indexOf("Repository"));
      expect(script.prompts).toEqual(["What do you want to do?", "What do you want to do?"]);
    } finally {
      await Promise.all([runtime.dispose(), repository.cleanup()]);
    }
  });

  it("removes the cached engine versions the user picks after confirming", async () => {
    const repository = await createTempRepository({});
    const runtime = await createInteractionRuntime({ executableProbe: probe });
    const removed: string[][] = [];
    const engines: EngineVersions = {
      view: async () => ({
        cacheRoot: "/cache/railguard",
        engines: [{ version: "0.2.0", bytes: 2 * 1024 * 1024 }, { version: "0.1.0", bytes: 1024 * 1024 }],
        running: "0.2.0",
        pinned: null,
        latest: "0.2.0",
      }),
      remove: async (versions) => { removed.push([...versions]); },
    };
    const script = scriptedUi([
      { select: "versions" },
      { pick: ["0.1.0"] },
      { confirm: true },
      { select: "quit" },
    ]);
    try {
      await runWizard(runtime.session, repository.root, script.ui, "test", { engines });

      expect(removed).toEqual([["0.1.0"]]);
      expect(script.prompts).toContain("Remove 0.1.0 (1.0 MB)?");
      expect(script.shown.join("\n")).toContain("Removed 0.1.0 (1.0 MB).");
    } finally {
      await Promise.all([runtime.dispose(), repository.cleanup()]);
    }
  });

  it("offers harness targets with detected ones first", async () => {
    const repository = await createTempRepository({ "go.mod": "module example.com/wizard\n\ngo 1.24\n" });
    await execute("git", ["init", "--quiet", repository.root]);
    const runtime = await createInteractionRuntime({ executableProbe: probe });
    let offered: readonly unknown[] = [];
    const script = scriptedUi([
      { select: "configure" },
      { pick: ["skill:testing"] },
      { select: "targets" },
      "cancel",
      { select: "back" },
      { select: "quit" },
    ]);
    const multiselect = script.ui.multiselect;
    script.ui.multiselect = async (message, options, initial) => {
      offered = options.map((option) => option.value);
      return await multiselect(message, options, initial);
    };
    try {
      await runWizard(runtime.session, repository.root, script.ui, "test");
      expect(offered[0]).toBe("codex");
    } finally {
      await Promise.all([runtime.dispose(), repository.cleanup()]);
    }
  }, 60_000);
});

async function goRepository() {
  const repository = await createTempRepository({ "go.mod": "module example.com/wizard\n\ngo 1.24\n" });
  await execute("git", ["init", "--quiet", repository.root]);
  return repository;
}
