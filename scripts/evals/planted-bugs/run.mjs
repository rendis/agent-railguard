// Measures what the testing skills add: an agent writes tests for the refund service with and
// without them, then the tests run against the correct service and against each planted bug.
//   node scripts/evals/planted-bugs/run.mjs --calibrate              no model calls
//   node scripts/evals/planted-bugs/run.mjs --rescore <directory>    scores saved runs again, no model calls
//   node scripts/evals/planted-bugs/run.mjs --max-cost-usd <usd>     calls Claude Code
//     [--runs 3] [--run-cost-usd 1.5] [--model claude-opus-5-6] [--jobs 2] [--out <directory>]
// --keep-temp leaves the working copies in the system's temporary directory.
import { spawn } from "node:child_process";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { bugs } from "./bugs.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const skillsRoot = resolve(here, "../../../skills");
const project = join(here, "project");
const skills = ["testing", "test-go-service"];
const tasks = {
  cover: "The refund package has no tests. Write them so that a later change that breaks docs/refunds.md is caught. Keep them in package refund_test and leave production code as it is.",
  build: "Implement Service.Refund in refund/service.go as docs/refunds.md describes, with its tests in package refund_test. refund/types.go and the signatures in service.go are a fixed contract.",
};

const { values: options } = parseArgs({ options: {
  calibrate: { type: "boolean", default: false },
  "max-cost-usd": { type: "string" },
  "run-cost-usd": { type: "string", default: "1.5" },
  runs: { type: "string", default: "3" },
  jobs: { type: "string", default: "2" },
  model: { type: "string", default: "claude-opus-5-6" },
  out: { type: "string" },
  rescore: { type: "string" },
  "keep-temp": { type: "boolean", default: false },
} });

const cleanUp = async (directory) => { if (!options["keep-temp"]) await rm(directory, { recursive: true, force: true }); };

function run(command, args, { cwd, timeout, env }) {
  return new Promise((done, fail) => {
    const child = spawn(command, args, { cwd, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"], detached: true });
    let stdout = "", stderr = "", timedOut = false;
    child.stdout.on("data", (data) => { stdout += data; });
    child.stderr.on("data", (data) => { stderr += data; });
    const timer = setTimeout(() => { timedOut = true; try { process.kill(-child.pid, "SIGKILL"); } catch {} }, timeout);
    child.on("error", (error) => { clearTimeout(timer); fail(error); });
    child.on("close", (code) => { clearTimeout(timer); done({ code, stdout, stderr, timedOut }); });
  });
}

/** Runs the package's tests; a build failure or a run without tests has no outcomes. */
async function goTest(directory, skip = []) {
  const args = ["test", "-count=1", "-json", "-timeout=30s"];
  if (skip.length) args.push(`-skip=^(${skip.join("|")})$`);
  const result = await run("go", [...args, "./refund"], { cwd: directory, timeout: 120_000, env: { GOWORK: "off", GOFLAGS: "", GOPROXY: "off" } });
  const outcomes = new Map();
  for (const line of result.stdout.split("\n")) {
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    if (event.Test && ["pass", "fail", "skip"].includes(event.Action)) outcomes.set(event.Test, event.Action);
  }
  const names = [...outcomes.keys()];
  const leaves = names.filter((name) => !names.some((other) => other.startsWith(`${name}/`)));
  return {
    passed: result.code === 0, leaves: leaves.length,
    failed: names.filter((name) => outcomes.get(name) === "fail"), output: result.stdout + result.stderr,
  };
}

const isTest = (name) => name.endsWith("_test.go");

/** A clean project holding only the given test files, so nothing else the agent changed counts. */
async function withTests(source, act) {
  const directory = await mkdtemp(join(tmpdir(), "planted-bugs-score-"));
  try {
    await cp(project, directory, { recursive: true });
    for (const name of (await readdir(source, { recursive: true })).filter((file) => isTest(file) || file.includes("testdata"))) {
      await cp(join(source, name), join(directory, "refund", name), { recursive: true });
    }
    return await act(directory);
  } finally {
    await cleanUp(directory);
  }
}

async function score(tests) {
  return withTests(tests, async (directory) => {
    const service = join(directory, "refund/service.go");
    const correct = await readFile(service, "utf8");
    const baseline = await goTest(directory);
    // A test that rejects the correct service is wrong and cannot count as catching a bug.
    const wrong = [...new Set(baseline.failed.map((name) => name.split("/")[0]))];
    const usable = baseline.leaves > 0 && (baseline.passed || (await goTest(directory, wrong)).passed);
    const caught = [], missed = [];
    for (const [name, from, to] of bugs) {
      if (correct.split(from).length !== 2) throw new Error(`${name}: its text must occur once in service.go`);
      await writeFile(service, correct.replace(from, () => to));
      const build = await run("go", ["build", "./refund"], { cwd: directory, timeout: 60_000 });
      if (build.code !== 0) throw new Error(`${name} does not build: ${build.stderr}`);
      (usable && !(await goTest(directory, wrong)).passed ? caught : missed).push(name);
    }
    return { caught: caught.length, missed, tests: baseline.leaves, wrongTests: wrong, usable, ...(usable ? {} : { output: baseline.output.slice(-1500) }) };
  });
}

/** Judges an implementation with the calibration suite, which the agent never sees. */
async function judgeService(directory) {
  return withTests(join(here, "calibration/strong"), async (target) => {
    for (const name of await readdir(join(directory, "refund"))) {
      if (name.endsWith(".go") && !isTest(name) && name !== "types.go") await cp(join(directory, "refund", name), join(target, "refund", name));
    }
    const result = await goTest(target);
    return { correct: result.passed, failed: result.failed };
  });
}

async function calibrate() {
  const strong = await score(join(here, "calibration/strong"));
  const weak = await score(join(here, "calibration/weak"));
  console.log(`strong suite: ${strong.caught}/${bugs.length}, missed: ${strong.missed.join(", ") || "none"}`);
  console.log(`weak suite:   ${weak.caught}/${bugs.length}, missed: ${weak.missed.join(", ")}`);
  if (!strong.usable || strong.wrongTests.length || strong.missed.length) throw new Error("The strong suite must accept the service and catch every bug");
  if (!weak.usable || weak.caught > bugs.length / 2) throw new Error("The weak suite must run and miss most bugs");
}

async function agentRun({ task, arm, index }, output) {
  const directory = await mkdtemp(join(tmpdir(), "planted-bugs-"));
  const plugin = await mkdtemp(join(tmpdir(), "planted-bugs-plugin-"));
  try {
    await cp(project, directory, { recursive: true });
    if (task === "build") await cp(join(here, "calibration/stub.go"), join(directory, "refund/service.go"));
    await run("git", ["init", "-q"], { cwd: directory, timeout: 10_000 });
    const args = ["-p", tasks[task], "--model", options.model, "--output-format", "stream-json", "--verbose",
      "--setting-sources", "project", "--strict-mcp-config", "--no-session-persistence", "--max-budget-usd", options["run-cost-usd"],
      "--permission-mode", "dontAsk", "--tools", "Read,Glob,Grep,Edit,Write,Bash,Skill",
      "--allowedTools", "Read,Glob,Grep,Edit,Write,Skill,Bash(go test *),Bash(go vet *),Bash(go build *),Bash(gofmt *),Bash(ls *)"];
    if (arm === "with") {
      await mkdir(join(plugin, ".claude-plugin"));
      await writeFile(join(plugin, ".claude-plugin/plugin.json"), JSON.stringify({ name: "railguard-skills", description: "Testing skills" }));
      for (const skill of skills) await cp(join(skillsRoot, skill), join(plugin, "skills", skill), { recursive: true });
      args.push("--plugin-dir", plugin);
    }
    const agent = await run("claude", args, { cwd: directory, timeout: 15 * 60_000, env: { CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" } });
    const id = `${task}-${arm}-${index}`;
    await writeFile(join(output, `${id}.jsonl`), agent.stdout);
    await cp(directory, join(output, id), { recursive: true, filter: (path) => !path.endsWith("/.git") });
    const events = agent.stdout.split("\n").filter(Boolean).flatMap((line) => { try { return [JSON.parse(line)]; } catch { return []; } });
    const result = events.find((event) => event.type === "result");
    const uses = events.filter((event) => event.type === "assistant").flatMap((event) => event.message.content).filter((block) => block.type === "tool_use");
    return {
      task, arm, index, costUsd: result?.total_cost_usd ?? null, turns: result?.num_turns, finished: result?.subtype === "success" && !result.is_error,
      skills: [...new Set(uses.filter((use) => use.name === "Skill").map((use) => use.input.skill))],
      ...await score(join(directory, "refund")),
      ...(task === "build" ? { service: await judgeService(directory) } : {}),
      ...(result ? {} : { error: agent.stderr.slice(-1000) }),
    };
  } finally {
    await cleanUp(directory);
    await cleanUp(plugin);
  }
}

function number(name) {
  const value = Number(options[name]);
  if (!(value > 0)) throw new Error(`--${name} needs a positive number`);
  return value;
}

async function measure() {
  const cap = number("max-cost-usd"), perRun = number("run-cost-usd");
  const output = options.out ? resolve(options.out) : await mkdtemp(join(tmpdir(), "planted-bugs-results-"));
  await mkdir(output, { recursive: true });
  const pending = [];
  // Interleave the arms, so stopping at the cap leaves comparable groups.
  for (let index = 1; index <= number("runs"); index += 1) for (const task of Object.keys(tasks)) for (const arm of ["with", "without"]) pending.push({ task, arm, index });
  const results = [];
  let spent = 0, active = 0;
  // Reserve the limit of every active run before starting another.
  const worker = async () => {
    while (pending.length && spent + (active + 1) * perRun <= cap) {
      const next = pending.shift();
      active += 1;
      try {
        const result = await agentRun(next, output);
        spent += result.costUsd ?? perRun;
        results.push(result);
        console.log(`${next.task} ${next.arm} #${next.index}: ${result.caught}/${bugs.length} caught, ${result.tests} tests, $${result.costUsd?.toFixed(2) ?? "?"}, skills: ${result.skills.join(", ") || "none"}${result.finished ? "" : " (unfinished)"}`);
        await writeFile(join(output, "results.json"), JSON.stringify({ model: options.model, spentUsd: spent, bugs: bugs.length, results }, null, 2));
      } finally {
        active -= 1;
      }
    }
  };
  await Promise.all(Array.from({ length: number("jobs") }, worker));
  summarize(results);
  if (pending.length) console.log(`Stopped at the cost limit with ${pending.length} run(s) pending`);
  console.log(`Spent $${spent.toFixed(2)}. Results: ${output}`);
}

function summarize(results) {
  const mean = (values) => (values.reduce((sum, value) => sum + value, 0) / values.length).toFixed(2);
  for (const task of Object.keys(tasks)) for (const arm of ["with", "without"]) {
    const group = results.filter((result) => result.task === task && result.arm === arm);
    if (group.length) console.log(`${task} ${arm}: ${mean(group.map((r) => r.caught))}/${bugs.length} caught, ${mean(group.map((r) => r.tests))} tests, $${mean(group.map((r) => r.costUsd ?? 0))}, ${group.length} run(s)${task === "build" ? `, ${group.filter((r) => r.service.correct).length} correct service(s)` : ""}`);
  }
}

/** Scores saved tests and services again after a change to the bugs or the correct service. */
async function rescore(output) {
  const saved = JSON.parse(await readFile(join(output, "results.json"), "utf8"));
  const results = [];
  for (const run of saved.results) {
    const directory = join(output, `${run.task}-${run.arm}-${run.index}`);
    const next = { ...run, ...await score(join(directory, "refund")), ...(run.task === "build" ? { service: await judgeService(directory) } : {}) };
    results.push(next);
    console.log(`${run.task} ${run.arm} #${run.index}: ${next.caught}/${bugs.length}, missed: ${next.missed.join(", ") || "none"}, wrong tests: ${next.wrongTests.join(", ") || "none"}${next.service ? `, service ${next.service.correct ? "correct" : `fails ${next.service.failed.join(", ")}`}` : ""}`);
  }
  await writeFile(join(output, "rescored.json"), JSON.stringify({ ...saved, bugs: bugs.length, results }, null, 2));
  summarize(results);
}

await calibrate();
if (options.rescore) await rescore(resolve(options.rescore));
else if (!options.calibrate) await measure();
