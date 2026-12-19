import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";

const run = promisify(execFile);
const script = resolve("scripts/verification/check-skill-evals.mjs");
const roots: string[] = [];

const fired = (skill: string) => `---\ntype: tool_used\ntool: Skill\ninput_match: '"skill"\\s*:\\s*"(?:[\\w-]+:)?${skill}"'\n---\n`;
const judged = "---\ntype: llm\nweight: 1\n---\n\nStates the failing test first.\n";
const prompt = "---\nmax_turns: 10\nallowed_tools: [Read, Skill]\n---\n\nPlan the fix.\n";

async function repository(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "railguard-evals-"));
  roots.push(root);
  const all = { "railguard.yaml": "catalog:\n  skills:\n    tdd: {}\n    tdd-go: {}\n", ...files };
  for (const [path, content] of Object.entries(all)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
  return root;
}

function suite(skill: string, count = 3): Record<string, string> {
  return Object.fromEntries(Array.from({ length: count }, (_, index) => [
    [`evals/${skill}/case-${index}/prompt.md`, prompt],
    [`evals/${skill}/case-${index}/graders/fired.md`, fired(skill)],
    [`evals/${skill}/case-${index}/graders/judged.md`, judged],
  ]).flat());
}

async function check(root: string): Promise<{ readonly code: number; readonly output: string }> {
  try {
    const { stdout } = await run(process.execPath, [script, root]);
    return { code: 0, output: stdout };
  } catch (error) {
    const failure = error as { code: number; stderr: string };
    return { code: failure.code, output: failure.stderr };
  }
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("skill eval suite check", () => {
  it("accepts complete suites at any depth, and the runner's results directory", async () => {
    const nested = Object.fromEntries(Object.entries(suite("tdd-go")).map(([path, content]) => [path.replace("evals/tdd-go/", "evals/tdd-go/group/"), content]));
    const root = await repository({ ...suite("tdd"), ...nested, "evals/results/2026/aggregate-result.json": "{}" });

    expect(await check(root)).toEqual({ code: 0, output: "skill evals: 2 skills checked\n" });
  });

  it("rejects a short suite, a matcher that fires on another skill, a run that cannot load the skill and an unknown grader", async () => {
    const root = await repository({
      ...suite("tdd"),
      ...suite("tdd-go", 2),
      "evals/tdd/case-0/graders/fired.md": "---\ntype: tool_used\ntool: Skill\ninput_match: 'tdd'\n---\n",
      "evals/tdd/case-1/prompt.md": "---\nallowed_tools: [Read]\n---\n\nPlan the fix.\n",
      "evals/tdd/case-2/graders/extra.md": "---\ntype: magic\n---\n",
      "evals/stray/case/prompt.md": prompt,
    });

    const { code, output } = await check(root);

    expect(code).toBe(1);
    expect(output.split("\n").filter(Boolean)).toEqual([
      "evals/stray: no catalog skill of that name",
      "evals/tdd/case-0/graders/fired.md: input_match also matches another skill",
      "evals/tdd/case-0: no tool_used grader observes the tdd skill firing",
      "evals/tdd/case-1: allowed_tools leaves out Skill, so the skill can never fire",
      "evals/tdd/case-2/graders/extra.md: unknown grader type \"magic\"",
      "evals/tdd-go: 2 cases, at least 3 required",
    ]);
  });
});
