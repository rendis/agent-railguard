import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { cli, execute } from "../helpers/cli.js";
import { createTempRepository } from "../helpers/temp-repository.js";

it("the README service setup rejects an uncovered core, an uncovered adapter and an incorrect public result", { tags: ["portable"], timeout: 120_000 }, async () => {
  const packages = 'verification-profile:go-e2e.packages=["./tests/e2e/..."]';
  const profiles = ["pack:go-service-foundation", "verification-profile:go-assurance", "verification-profile:go-e2e"];
  const args = ["init", "--add", ...profiles, "--set", packages, "--harness", "claude-code", "codex"];
  const readme = await readFile("README.md", "utf8");
  expect(readme.replace(/\\\r?\n\s*/g, "")).toContain(`railguard ${args.join(" ").replace(packages, `'${packages}'`)} --plan-only`);

  const refund = (result: string) => `package orders

func Refund(total int) int {
	if total <= 0 {
		return 0
	}
	return ${result}
}
`;
  const core = "internal/core/orders/refund.go";
  const adapter = "cmd/refund/main.go";
  const command = `package main

import (
	"fmt"

	"example.org/orders/internal/core/orders"
)

func main() {
	fmt.Println(orders.Refund(50))
}
`;
  const repo = await createTempRepository({
    "go.mod": "module example.org/orders\n\ngo 1.24\n",
    [core]: refund("total"),
    [adapter]: command,
    "tests/e2e/refund_test.go": `//go:build e2e

package e2e

import (
	"os/exec"
	"testing"
)

func TestRefund(t *testing.T) {
	out, err := exec.Command("go", "run", "../../cmd/refund").CombinedOutput()
	if err != nil || string(out) != "45\\n" {
		t.Fatalf("expected refund 45, got %q (%v)", out, err)
	}
}
`,
  });
  const cwd = repo.root;
  const step = (id: string) => execute("sh", [".railguard/verify.sh", "--step", id + "@."], { cwd });
  try {
    await execute("git", ["init", "--quiet", "--initial-branch=main"], { cwd });
    for (const flag of ["--plan-only", "--yes"]) {
      const result = await cli([...args, flag, "--cwd", cwd]);
      expect(result.code, result.stdout + result.stderr).toBe(0);
    }
    const script = await readFile(join(cwd, ".railguard/verify.sh"), "utf8");
    const verify = script.slice(script.lastIndexOf("  verify)"));
    const coverage = "go-assurance/coverage";
    const service = "go-e2e/e2e";
    expect(verify).toContain(`run ${coverage}@.`);
    expect(verify).toContain(`run ${service}@.`);
    expect(verify).not.toContain("run go-quality/test@.");
    expect(verify).toContain("run go-quality/race@.");
    expect(script.slice(script.lastIndexOf("  check)"), script.lastIndexOf("  verify)"))).toContain("run go-quality/test@.");
    await expect(step(service)).rejects.toMatchObject({ code: 1, stdout: expect.stringContaining("expected refund 45") });
    await writeFile(join(cwd, core), refund("total - total/10"));
    await expect(step(service)).resolves.toMatchObject({ stdout: expect.stringContaining("PASS: TestRefund") });
    await expect(step(coverage)).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringMatching(/core statements are below the required 100%[\s\S]*other statements are below the required 80%/),
    });
    await writeFile(join(cwd, "cmd/refund/main_test.go"), `package main

func Example() {
	main()
	// Output: 45
}
`);
    await writeFile(join(cwd, "internal/core/orders/refund_test.go"), `package orders

import "testing"

func TestRefund(t *testing.T) {
	if Refund(0) != 0 || Refund(50) != 45 {
		t.Fatal("wrong refund")
	}
}
`);
    await expect(step(coverage)).resolves.toMatchObject({
      stdout: expect.stringMatching(/Coverage: core 100.0% .*other 100.0%/),
    });
    // The covered suite must still propagate a failing assertion even with full coverage.
    await writeFile(join(cwd, core), refund("total"));
    await expect(step(coverage)).rejects.toMatchObject({ code: 1, stdout: expect.stringContaining("wrong refund") });
  } finally {
    await repo.cleanup();
  }
});
