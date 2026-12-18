import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { guardAction, type ActionGuardRequest } from "../../src/application/agent-action-guard.js";
import { isDuplicateCursorInvocation } from "../../src/application/agent-tool-input.js";

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

/** The repository as the harness spells it (on macOS under /var) and as the engine resolves it. */
async function repository() {
  const spelled = await mkdtemp(join(tmpdir(), "railguard-guard-"));
  cleanups.push(() => rm(spelled, { recursive: true, force: true }));
  return { spelled, root: await realpath(spelled) };
}

function guard(harness: ActionGuardRequest["harness"], root: string, input: object, protectedPaths: readonly string[] = []) {
  return guardAction({ harness, root, input: JSON.stringify(input), protectedPaths });
}

function denial(response: { readonly stdout: string }): string | null {
  if (response.stdout === "") return null;
  const payload = JSON.parse(response.stdout) as {
    hookSpecificOutput?: { permissionDecision: string; permissionDecisionReason: string };
    permission?: string;
    agent_message?: string;
  };
  if (payload.hookSpecificOutput !== undefined) {
    expect(payload.hookSpecificOutput.permissionDecision).toBe("deny");
    return payload.hookSpecificOutput.permissionDecisionReason;
  }
  return payload.permission === "deny" ? (payload.agent_message ?? "") : null;
}

describe("action guard", () => {
  it("allows a tool call whose input is valid JSON but not an object", async () => {
    const { root } = await repository();
    for (const input of ["null", "[]", "\"text\"", "7"]) {
      expect(guardAction({ harness: "claude-code", root, input, protectedPaths: [] })).toMatchObject({ stdout: "", refused: null });
    }
  });

  it("refuses shell commands that skip hooks, accept findings or move the hooks", async () => {
    const { root } = await repository();
    const shell = (command: string) => denial(guard("claude-code", root, { tool_name: "Bash", tool_input: { command } }));

    expect(shell("git commit --no-verify -m 'feat: x'")).toContain("Do not skip the Git hooks");
    expect(shell("git commit -n -m wip")).toContain("Do not skip the Git hooks");
    expect(shell("git push --no-verify origin feature")).toContain("Do not skip the Git hooks");
    expect(shell("git commit -m 'fix' -m 'Railguard-Allow: change-size: big'")).toContain("Only a person may add");
    expect(shell("git config core.hooksPath /dev/null")).toContain("core.hooksPath");
    expect(shell("git -c core.hooksPath=/tmp commit -m x")).toContain("core.hooksPath");
    expect(shell("git config --get core.hooksPath")).toBeNull();
    expect(shell("git commit -m 'feat: add client'")).toBeNull();
    expect(shell("git commit --allow-empty -m 'chore: ask' -m 'Railguard-Request: change-size: reviewed diff'")).toBeNull();
    expect(shell("git commit -m 'fix' -m 'Railguard-Allow: change-size: big'")).toContain("Railguard-Request");
    expect(shell("git commit --allow-empty -m 'chore: justify' -m 'Railguard-Justify: test-deleted: the feature went with #41'")).toBeNull();
    expect(shell("git commit -m 'x' -m 'Railguard-Justify: test-deleted: y' -m 'Railguard-Allow: change-integrity: z'")).toContain("Only a person may add");
    const rule = (command: string) => guard("codex", root, { tool_name: "Bash", tool_input: { command } }).refused;
    expect([
      rule("git push --no-verify"), rule("echo 'Railguard-Allow: x: y'"), rule("git config core.hooksPath x"), rule("ls"),
    ]).toEqual(["skip-hooks", "allow-trailer", "hooks-path", null]);
    expect(shell("go test ./...")).toBeNull();
  });

  it("refuses a change of core.hooksPath, not a text that only names the key", async () => {
    const { root } = await repository();
    const shell = (command: string) => denial(guard("claude-code", root, { tool_name: "Bash", tool_input: { command } }));

    expect(shell("cat >> notes.md <<'EOF'\nThe guard said: Do not change core.hooksPath.\nEOF")).toBeNull();
    expect(shell("grep -rn core.hooksPath docs")).toBeNull();
    expect(shell("cat <<<'x'\ngit config core.hooksPath /dev/null")).toContain("core.hooksPath");
    expect(shell("git log --grep core.hooksPath")).toBeNull();
    expect(shell("git config --get-all core.hooksPath")).toBeNull();
    expect(shell("git config get core.hooksPath")).toBeNull();
    expect(shell("git config --local core.hooksPath .githooks")).toContain("core.hooksPath");
    expect(shell("git config set core.hooksPath .githooks")).toContain("core.hooksPath");
    expect(shell("git config --unset core.hooksPath")).toContain("core.hooksPath");
    expect(shell("git config unset core.hooksPath")).toContain("core.hooksPath");
    expect(shell("cd repo && git -C . -c core.hooksPath=/dev/null commit -m x")).toContain("core.hooksPath");
    expect(shell("GIT_CONFIG_PARAMETERS=\"'core.hooksPath=/dev/null'\" git commit -m x")).toContain("core.hooksPath");
    expect(shell("sed -i '' 's/hooksPath = .*//' .git/config")).toContain("core.hooksPath");
    expect(shell("bash <<'EOF'\ngit config core.hooksPath /dev/null\nEOF")).toContain("core.hooksPath");
  });

  it("refuses file edits to the guardrails, Git internals and protected configuration", async () => {
    const { spelled, root } = await repository();
    const write = (path: string, protectedPaths: readonly string[] = []) =>
      denial(guard("claude-code", root, { cwd: spelled, tool_name: "Write", tool_input: { file_path: path, content: "x" } }, protectedPaths));

    expect(write(join(spelled, ".railguard/project.yaml"))).toContain(".railguard/project.yaml belongs to the guardrails");
    expect(write(".git/hooks/pre-commit")).toContain(".git/hooks/pre-commit belongs to the guardrails or to Git itself");
    expect(write(join(spelled, ".cursor/hooks.json"))).toContain("belongs to the guardrails");
    expect(write(join(spelled, "config/.golangci.yml"), [".golangci.*"])).toContain(
      "config/.golangci.yml is a protected quality configuration",
    );
    expect(write(join(spelled, "config/.golangci.yml"))).toBeNull();
    const rule = (path: string) =>
      guard("claude-code", root, { tool_name: "Write", tool_input: { file_path: join(root, path) } }, [".golangci.*"]).refused;
    expect([rule(".railguard/lock.json"), rule(".golangci.yml"), rule("main.go")]).toEqual(["guardrail-path", "protected-path", null]);
    expect(write(join(spelled, "internal/app.go"), [".golangci.*"])).toBeNull();
    expect(write(join(tmpdir(), "outside", ".railguard/project.yaml"))).toBeNull();
    expect(
      denial(guard("claude-code", root, {
        tool_name: "MultiEdit",
        tool_input: { file_path: join(root, "app.go"), edits: [{ file_path: join(root, ".golangci.yml"), old_string: "a", new_string: "b" }] },
      }, [".golangci.*"])),
    ).toContain(".golangci.yml is a protected quality configuration");
  });

  it("allows only a lower line budget in the project file, even when the path is also protected", async () => {
    const { root } = await repository();
    await mkdir(join(root, ".railguard"));
    const path = ".railguard/project.yaml";
    const source = [
      "schema: railguard/project/v1",
      "targets: [codex]",
      "selections:",
      "  - ref: verification-profile:change-guard",
      "    inputs:",
      "      max_changed_lines: ['400']",
      "",
    ].join("\n");
    await writeFile(join(root, path), source);
    const write = (content: string) => guard("claude-code", root, {
      tool_name: "Write", tool_input: { file_path: path, content },
    }, [path]).refused;
    const stricter = source.replace("400", "300");
    expect(write(stricter)).toBeNull();
    expect(write(source.replace("400", "401"))).toBe("guardrail-path");
    expect(write(stricter.replace("codex", "cursor"))).toBe("guardrail-path");
  });

  it("permits a higher Go complexity limit only within the configured range", async () => {
    const { root } = await repository();
    const path = ".golangci.yml";
    await writeFile(join(root, path), "version: '2'\nlinters:\n  settings:\n    cyclop:\n      max-complexity: 5\n");
    const edit = (limit: number, goComplexityRanges: readonly string[] = []) => guardAction({
      root, harness: "claude-code", protectedPaths: [".golangci.*"], goComplexityRanges,
      input: JSON.stringify({
        tool_name: "Edit", tool_input: { file_path: path, old_string: "5", new_string: String(limit) },
      }),
    }).refused;
    expect(edit(4)).toBeNull();
    expect(edit(6)).toBe("protected-path");
    expect(edit(6, ["cyclop=4..6"])).toBeNull();
    expect(edit(7, ["cyclop=4..6"])).toBe("protected-path");
  });

  it("previews exact Vitest edits before permitting them, including a Codex update", async () => {
    const { root } = await repository();
    const path = "vitest.config.ts";
    const line = "import options from './options'";
    const updated = line.replace("options'", "options.ts'");
    const source = line + "\nexport default options\n";
    await writeFile(join(root, path), source);
    await writeFile(join(root, "options.ts"), "export default {}");
    const patch = (body: string) => guard("codex", root, {
      tool_name: "apply_patch", tool_input: { command: `*** Begin Patch\n*** Update File: ${path}\n@@\n-${line}\n+${updated}\n${body}*** End Patch\n` },
    }, ["vitest.config.*"]).refused;
    expect(patch("")).toBeNull();
    expect(patch("-export default options\n+export default {}\n")).toBe("protected-path");
    expect(patch("*** Delete File: vitest.config.ts\n")).toBe("protected-path");
    const edit = (new_string: string) => guard("claude-code", root, {
      tool_name: "Edit", tool_input: { file_path: path, old_string: line, new_string },
    }, ["vitest.config.*"]).refused;
    expect(edit(updated)).toBeNull();
    expect(edit(updated.replace("options.ts", "other.ts"))).toBe("protected-path");
    await writeFile(join(root, "Options.js"), "export default {}");
    expect(patch("")).toBe("protected-path");
  });

  it("reads Codex patches and answers in the PreToolUse format", async () => {
    const { spelled, root } = await repository();
    const patch = (body: string) => guard("codex", root, { cwd: spelled, tool_name: "apply_patch", tool_input: { command: body } }, [".gremlins.yaml"]);

    const refused = patch("*** Begin Patch\n*** Update File: src/app.go\n@@\n-a\n+b\n*** Delete File: .gremlins.yaml\n*** End Patch\n");
    expect(JSON.parse(refused.stdout)).toEqual({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: expect.stringContaining(".gremlins.yaml is a protected quality configuration"),
      },
    });
    expect(denial(patch("*** Begin Patch\n*** Update File: a.go\n*** Move to: .railguard/bin/railguard\n*** End Patch\n"))).toContain(
      ".railguard/bin/railguard belongs to the guardrails",
    );
    expect(patch("*** Begin Patch\n*** Add File: src/new.go\n+package src\n*** End Patch\n")).toEqual({ stdout: "", stderr: "", refused: null });
    expect(denial(guard("codex", root, { tool_name: "Bash", tool_input: { command: "git commit --no-verify" } }))).toContain(
      "Do not skip the Git hooks",
    );
  });

  it("always answers Cursor with an explicit permission", async () => {
    const { root } = await repository();

    const refused = JSON.parse(guard("cursor", root, { tool_name: "Shell", tool_input: { command: "git push --no-verify" } }).stdout);
    expect(refused).toEqual({
      permission: "deny",
      user_message: expect.stringContaining("Railguard refused this action: Do not skip the Git hooks"),
      agent_message: expect.stringContaining("Do not skip the Git hooks"),
    });
    expect(denial(guard("cursor", root, { tool_name: "Delete", tool_input: { path: ".railguard/lock.json" } }))).toContain(
      ".railguard/lock.json belongs to the guardrails",
    );
    expect(JSON.parse(guard("cursor", root, { tool_name: "Shell", tool_input: { command: "ls" } }).stdout)).toEqual({ permission: "allow" });
    expect(guardAction({ harness: "cursor", root, input: "not json", protectedPaths: [] }).stdout).toBe('{"permission":"allow"}\n');
    expect(guardAction({ harness: "claude-code", root, input: "", protectedPaths: [] })).toEqual({ stdout: "", stderr: "", refused: null });
  });

  it("leaves a Claude Code hook that Cursor runs to Cursor's own hook, when the repository has one", async () => {
    const { root } = await repository();
    const cursorInput = JSON.stringify({ cursor_version: "2026.09.26", hook_event_name: "preToolUse", tool_name: "Shell" });
    const claudeInput = JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash" });

    expect(isDuplicateCursorInvocation("claude-code", cursorInput, root)).toBe(false);
    await mkdir(join(root, ".cursor"));
    await writeFile(join(root, ".cursor/hooks.json"), '{"hooks":{"preToolUse":[{"command":".railguard/agent-hooks/guard cursor"}]}}');

    expect(isDuplicateCursorInvocation("claude-code", cursorInput, root)).toBe(true);
    expect(isDuplicateCursorInvocation("cursor", cursorInput, root)).toBe(false);
    expect(isDuplicateCursorInvocation("claude-code", claudeInput, root)).toBe(false);
    expect(isDuplicateCursorInvocation("claude-code", "not json", root)).toBe(false);
  });
});
