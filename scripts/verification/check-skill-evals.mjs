// Checks the shape of every skill's eval suite (`claude plugin eval` format under evals/<skill>/):
// at least three cases a skill, each a prompt and graders of a documented type, one of which
// observes the skill firing. Running the suite costs model calls and stays out of this check.
// Usage: node check-skill-evals.mjs [repository root]
import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { parse } from "yaml";

const graderTypes = new Set(["regex", "tool_used", "tool_order", "file_exists", "llm", "baseline"]);
const minimumCases = 3;
// `claude plugin eval` writes its reports here; they are generated, never a suite.
const results = "results";

const root = process.argv[2] ?? ".";
const catalog = parse(await readFile(join(root, "railguard.yaml"), "utf8"));
const skills = Object.keys(catalog.catalog.skills).sort();
const problems = [];
const show = (path) => relative(root, path) || ".";

function document(path, source, required) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/u.exec(source);
  if (match === null) {
    if (required) problems.push(`${show(path)}: missing YAML frontmatter`);
    return required ? undefined : { meta: {}, body: source.trim() };
  }
  try {
    return { meta: parse(match[1]) ?? {}, body: match[2].trim() };
  } catch (error) {
    problems.push(`${show(path)}: invalid frontmatter (${error.message})`);
    return undefined;
  }
}

async function entries(path) {
  try {
    return await readdir(path, { withFileTypes: true });
  } catch {
    return [];
  }
}

// A case is a directory holding prompt.md or case.yaml, at any depth, as the eval runner finds them.
async function cases(directory) {
  const found = [];
  const listed = await entries(directory);
  if (listed.some((entry) => entry.isFile() && (entry.name === "prompt.md" || entry.name === "case.yaml"))) return [directory];
  for (const entry of listed.filter((item) => item.isDirectory() && item.name !== "graders").sort((a, b) => a.name.localeCompare(b.name))) {
    found.push(...(await cases(join(directory, entry.name))));
  }
  return found;
}

const suites = join(root, "evals");
for (const entry of await entries(suites)) {
  if (entry.isDirectory() && entry.name !== results && !skills.includes(entry.name)) problems.push(`evals/${entry.name}: no catalog skill of that name`);
}

for (const skill of skills) {
  const suite = join(suites, skill);
  const found = await cases(suite);
  if (found.length < minimumCases) problems.push(`${show(suite)}: ${found.length} cases, at least ${minimumCases} required`);
  for (const directory of found) {
    const promptPath = join(directory, "prompt.md");
    const source = await readFile(promptPath, "utf8").catch(() => undefined);
    let tools;
    if (source !== undefined) {
      const prompt = document(promptPath, source, false);
      if (prompt !== undefined && prompt.body === "") problems.push(`${show(promptPath)}: empty prompt`);
      tools = prompt?.meta.allowed_tools;
    } else {
      const casePath = join(directory, "case.yaml");
      const definition = parse(await readFile(casePath, "utf8")) ?? {};
      if (typeof definition.prompt !== "string" || definition.prompt.trim() === "") problems.push(`${show(casePath)}: no prompt`);
      tools = definition.allowed_tools;
    }
    if (Array.isArray(tools) && !tools.includes("Skill")) problems.push(`${show(directory)}: allowed_tools leaves out Skill, so the skill can never fire`);

    const graderDirectory = join(directory, "graders");
    const graderFiles = (await entries(graderDirectory)).filter((entry) => entry.isFile() && entry.name.endsWith(".md")).map((entry) => entry.name).sort();
    let fires = false;
    let judges = false;
    for (const file of graderFiles) {
      const path = join(graderDirectory, file);
      const grader = document(path, await readFile(path, "utf8"), true);
      if (grader === undefined) continue;
      const { type } = grader.meta;
      if (!graderTypes.has(type)) {
        problems.push(`${show(path)}: unknown grader type ${JSON.stringify(type)}`);
        continue;
      }
      if (type === "llm" || type === "baseline") {
        if (grader.body === "") problems.push(`${show(path)}: an ${type} grader needs criteria in its body`);
        else judges = true;
      }
      if (type === "tool_used" && grader.meta.tool === "Skill") {
        let pattern;
        try {
          pattern = new RegExp(grader.meta.input_match ?? "", "u");
        } catch (error) {
          problems.push(`${show(path)}: invalid input_match (${error.message})`);
          continue;
        }
        // The grader must see this skill fire, and no other skill.
        const call = (target) => JSON.stringify({ skill: target });
        if (!pattern.test(call(skill))) problems.push(`${show(path)}: input_match does not match a call to ${skill}`);
        else if (skills.some((other) => other !== skill && pattern.test(call(other)))) problems.push(`${show(path)}: input_match also matches another skill`);
        else fires = true;
      }
    }
    if (!fires) problems.push(`${show(directory)}: no tool_used grader observes the ${skill} skill firing`);
    if (!judges) problems.push(`${show(directory)}: no llm grader judges the answer`);
  }
}

if (problems.length > 0) {
  process.stderr.write(`${problems.join("\n")}\n`);
  process.exit(1);
}
process.stdout.write(`skill evals: ${skills.length} skills checked\n`);
