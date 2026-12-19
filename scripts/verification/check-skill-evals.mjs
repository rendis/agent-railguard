// Checks the shape of every skill's eval suite (`claude plugin eval` format under evals/<skill>/):
// at least three cases a skill, each a prompt and graders of a documented type, one of which
// observes the skill firing. Running the suite costs model calls and stays out of this check.
import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { parse } from "yaml";

const graderTypes = new Set(["regex", "tool_used", "tool_order", "file_exists", "llm", "baseline"]);
const minimumCases = 3;

const catalog = parse(await readFile("railguard.yaml", "utf8"));
const skills = Object.keys(catalog.catalog.skills).sort();
const problems = [];

function document(path, source) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/u.exec(source);
  if (match === null) {
    problems.push(`${path}: missing YAML frontmatter`);
    return undefined;
  }
  try {
    return { meta: parse(match[1]) ?? {}, body: match[2].trim() };
  } catch (error) {
    problems.push(`${path}: invalid frontmatter (${error.message})`);
    return undefined;
  }
}

async function directories(path) {
  try {
    return (await readdir(path, { withFileTypes: true })).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
  } catch {
    return undefined;
  }
}

for (const name of (await directories("evals")) ?? []) {
  if (!skills.includes(name)) problems.push(`evals/${name}: no catalog skill of that name`);
}

for (const skill of skills) {
  const root = join("evals", skill);
  const cases = (await directories(root)) ?? [];
  if (cases.length < minimumCases) problems.push(`${root}: ${cases.length} cases, at least ${minimumCases} required`);
  for (const name of cases) {
    const directory = join(root, name);
    const promptPath = join(directory, "prompt.md");
    const prompt = await readFile(promptPath, "utf8").then((source) => document(promptPath, source), () => {
      problems.push(`${promptPath}: missing`);
      return undefined;
    });
    if (prompt !== undefined && prompt.body === "") problems.push(`${promptPath}: empty prompt`);
    const graderDirectory = join(directory, "graders");
    const graderFiles = await readdir(graderDirectory).then((files) => files.filter((file) => file.endsWith(".md")).sort(), () => []);
    let fires = false;
    let judges = false;
    for (const file of graderFiles) {
      const path = join(graderDirectory, file);
      const grader = document(path, await readFile(path, "utf8"));
      if (grader === undefined) continue;
      const { type } = grader.meta;
      if (!graderTypes.has(type)) {
        problems.push(`${path}: unknown grader type ${JSON.stringify(type)}`);
        continue;
      }
      if (type === "llm" || type === "baseline") {
        if (grader.body === "") problems.push(`${path}: an ${type} grader needs criteria in its body`);
        else judges = true;
      }
      if (type === "tool_used" && grader.meta.tool === "Skill") {
        let pattern;
        try {
          pattern = new RegExp(grader.meta.input_match ?? "", "u");
        } catch (error) {
          problems.push(`${path}: invalid input_match (${error.message})`);
          continue;
        }
        // The grader must see this skill fire, and no other skill.
        const call = (target) => JSON.stringify({ skill: target });
        if (!pattern.test(call(skill))) problems.push(`${path}: input_match does not match a call to ${skill}`);
        else if (skills.some((other) => other !== skill && pattern.test(call(other)))) problems.push(`${path}: input_match also matches another skill`);
        else fires = true;
      }
    }
    if (!fires) problems.push(`${directory}: no tool_used grader observes the ${skill} skill firing`);
    if (!judges) problems.push(`${directory}: no llm grader judges the answer`);
  }
}

if ((await stat("evals").catch(() => undefined)) === undefined) problems.push("evals: missing");
if (problems.length > 0) {
  process.stderr.write(`${problems.join("\n")}\n`);
  process.exit(1);
}
process.stdout.write(`skill evals: ${skills.length} skills checked\n`);
