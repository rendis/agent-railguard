import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { cli, execute } from "../helpers/cli.js";
import { createTempRepository } from "../helpers/temp-repository.js";

describe("project verification workflow", () => {
  it("checks each configured root once, rejects partial staging and never ignores a misspelled root", async () => {
    const policy = `schema: railguard/project/v1
targets: []
selections:
  - ref: verification-profile:architecture
    inputs:
      architecture_command: ["echo default >> runs"]
projects:
  second:
    inputs:
      verification-profile:architecture:
        architecture_command: ["echo override >> runs"]
`;
    const repo = await createTempRepository({
      "first/go.mod": "module example.org/first\n",
      "second/go.mod": "module example.org/second\n",
      ".railguard/project.yaml": policy,
    });
    const run = (...args: string[]) => cli([...args, "--cwd", repo.root, "--plain"]);
    const git = (...args: string[]) => execute("git", args, { cwd: repo.root });
    try {
      await git("init", "-q", "-b", "main");
      const sync = await run("sync", "--yes");
      expect(sync.code, sync.stdout + sync.stderr).toBe(0);
      await git("add", ".");
      await writeFile(join(repo.root, "first/local.go"), "package first\n");
      const staged = await run("check", "--staged");
      expect(staged.code, staged.stdout + staged.stderr).toBe(5);
      expect(staged.stdout + staged.stderr).toContain("index");
      const verified = await run("verify");
      expect(verified.code, verified.stdout + verified.stderr).toBe(0);
      expect(await readFile(join(repo.root, "first/runs"), "utf8")).toBe("default\n");
      expect(await readFile(join(repo.root, "second/runs"), "utf8")).toBe("override\n");
      await writeFile(join(repo.root, ".railguard/project.yaml"), policy.replace("second:", "missing:"));
      const invalid = await run("check");
      expect(invalid.code).toBe(4);
      expect(invalid.stdout + invalid.stderr).toContain("missing");
    } finally {
      await repo.cleanup();
    }
  });

  it("runs service acceptance in CI and adds the ecosystem locally even on a clean tree", { tags: ["portable"] }, async () => {
    const command = (scope: string) => `echo ${scope} >> runs && echo '<testsuite><testcase name="example"/></testsuite>' > {reports}/junit.xml`;
    const repo = await createTempRepository({
      "package.json": '{"name":"web","devDependencies":{"typescript":"5.0.0"}}',
      "tsconfig.json": "{}",
      ".gitignore": "runs\n",
      ".railguard/project.yaml": `schema: railguard/project/v1
targets: []
selections:
  - ref: verification-profile:typescript-e2e
    inputs:
      e2e_command: ${JSON.stringify([command("service")])}
      ecosystem_command: ${JSON.stringify([command("ecosystem")])}
`,
    });
    const run = (...args: string[]) => cli([...args, "--cwd", repo.root, "--plain"]);
    const git = (...args: string[]) => execute("git", args, { cwd: repo.root });
    try {
      await git("init", "-q", "-b", "main");
      const sync = await run("sync", "--yes");
      expect(sync.code, sync.stdout + sync.stderr).toBe(0);
      await git("add", ".");
      await git("-c", "user.name=Test", "-c", "user.email=test@example.org", "-c", "core.hooksPath=.git/hooks", "commit", "-qm", "fixture");
      await execute("sh", [".railguard/verify.sh"], { cwd: repo.root });
      expect(await readFile(join(repo.root, "runs"), "utf8")).toBe("service\n");
      const verified = await run("verify");
      expect(verified.code, verified.stdout + verified.stderr).toBe(0);
      expect(await readFile(join(repo.root, "runs"), "utf8")).toBe("service\nservice\necosystem\n");
    } finally {
      await repo.cleanup();
    }
  });
});
