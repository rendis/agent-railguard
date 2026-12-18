import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { cp, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { createTempRepository } from "./temp-repository.js";

export const execute = promisify(execFile);
export const cliPath = resolve("dist/cli.js");
export const engineVersion = (JSON.parse(readFileSync(resolve("package.json"), "utf8")) as { version: string }).version;

export async function cli(
  args: readonly string[],
  environment: Readonly<NodeJS.ProcessEnv> = {},
) {
  try {
    const result = await execute(process.execPath, [cliPath, ...args], {
      cwd: resolve("."),
      maxBuffer: 16 * 1024 * 1024,
      env: { ...process.env, NO_COLOR: "1", RAILGUARD_NO_UPDATE_CHECK: "1", ...environment },
    });
    return { code: 0, stdout: result.stdout, stderr: result.stderr };
  } catch (error) {
    const failure = error as Error & { code?: number; stdout?: string; stderr?: string };
    return {
      code: typeof failure.code === "number" ? failure.code : 70,
      stdout: failure.stdout ?? "",
      stderr: failure.stderr ?? "",
    };
  }
}

export async function goRepository(name: string) {
  const repository = await createTempRepository({
    "go.mod": `module example.com/${name}\n\ngo 1.24\n`,
    "README.md": `# ${name}\n`,
  });
  await execute("git", ["init", "--quiet", repository.root]);
  return repository;
}

export async function localCatalogSource(version: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "railguard-cli-source-"));
  await mkdir(join(root, "skills"), { recursive: true });
  await cp(resolve("skills/tdd"), join(root, "skills/tdd"), { recursive: true });
  await writeFile(join(root, "railguard.yaml"), [
    "schema: railguard/v1",
    `version: ${version}`,
    "catalog:",
    "  skills:",
    "    tdd:",
    `      version: ${version}`,
    "      details: Apply a complete test-driven development workflow with explicit red, green and refactor evidence.",
    "      source: skills/tdd",
    "  mcps: {}",
    "  verification-profiles: {}",
    "  git-gates: {}",
    "  instruction-fragments: {}",
    "  packs: {}",
    "  agents: {}",
    "",
  ].join("\n"), "utf8");
  return root;
}
