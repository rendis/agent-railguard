import { readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { cli, execute } from "../helpers/cli.js";
import { createTempRepository } from "../helpers/temp-repository.js";

// The visual guide and the README quote Railguard's real output. This replays the guide's session on a
// synthetic Go service with the built binary and fails when a quoted message no longer matches.

const guide = readFileSync(resolve("docs/guide/index.html"), "utf8");
const readme = readFileSync(resolve("README.md"), "utf8");

const git = { GIT_AUTHOR_NAME: "demo", GIT_AUTHOR_EMAIL: "demo@example.test", GIT_COMMITTER_NAME: "demo", GIT_COMMITTER_EMAIL: "demo@example.test" };

/** Whitespace-insensitive text: tags and entities removed, so a message wrapped or highlighted in a page still matches. */
function flat(text: string): string {
  return text
    .replace(/<[^>]+>/g, "")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&")
    .replace(/\\n/g, " ")
    .replace(/\s+/g, " ");
}

const ORDERS = `package orders

import "errors"

// ErrNotPaid is returned when an order cannot be refunded yet.
var ErrNotPaid = errors.New("order not paid")

// Order is a customer order.
type Order struct {
\tID    string
\tTotal int
\tPaid  bool
}

// Total returns the sum of the order lines.
func Total(lines []int) int {
\tsum := 0
\tfor _, l := range lines {
\t\tsum += l
\t}
\treturn sum
}
`;
const ORDERS_TEST = `package orders

import "testing"

func TestTotal(t *testing.T) {
\tif got := Total([]int{2, 3}); got != 5 {
\t\tt.Fatalf("Total = %d, want 5", got)
\t}
}
`;
const refund = (body: string) => `package orders

// Refund returns the amount to give back for a paid order, minus a 10% restocking fee.
func Refund(o Order) (int, error) {
\tif !o.Paid {
\t\treturn 0, ErrNotPaid
\t}
\treturn ${body}, nil
}
`;
const REFUND_TEST = `package orders

import (
\t"errors"
\t"testing"
)

func TestRefundUnpaid(t *testing.T) {
\tif _, err := Refund(Order{Total: 50}); !errors.Is(err, ErrNotPaid) {
\t\tt.Fatalf("err = %v, want ErrNotPaid", err)
\t}
}

func TestRefundPaid(t *testing.T) {
\tgot, _ := Refund(Order{Total: 50, Paid: true})
\tif got != 45 {
\t\tt.Fatalf("Refund = %d, want 45 (10%% restocking fee)", got)
\t}
}
`;

let root = "";
let cleanup = async () => {};
const output: Record<string, string> = {};

const run = (command: string, args: readonly string[]) =>
  execute(command, args, { cwd: root, env: { ...process.env, ...git } });

async function railguard(args: readonly string[], expected = 0): Promise<string> {
  const result = await cli([...args, "--cwd", root], git);
  const text = result.stdout + result.stderr;
  expect(result.code, text).toBe(expected);
  return text;
}

const commit = (message: string) => run("git", ["-c", "core.hooksPath=/dev/null", "commit", "--quiet", "-m", message]);

beforeAll(async () => {
  const repository = await createTempRepository({ "go.mod": "module example.com/orders\n\ngo 1.24\n", "main.go": `package main

import "example.com/orders/internal/core/orders"

func main() {
\t_, _ = orders.Refund(orders.Order{Total: orders.Total([]int{50}), Paid: true})
}
` });
  root = repository.root;
  cleanup = repository.cleanup;
  await run("git", ["init", "--quiet", "--initial-branch=main"]);
  await run("git", ["add", "-A"]);
  await commit("init");
  output.setup = await railguard(["check"], 5);
  const init = ["init", "--add", "pack:go-service-foundation", "--harness", "codex"];
  output.status = await railguard(["status"]);
  output.recommended = await railguard(["init", "--recommended", "--harness", "codex", "--plan-only"]);
  output.catalog = await railguard(["catalog", "list"]);
  output.component = await railguard(["catalog", "show", "skill:testing"]);
  await railguard([...init, "--plan-only"]);
  output.init = await railguard([...init, "--yes"]);
  await mkdir(join(root, "internal/core/orders"), { recursive: true });
  await writeFile(join(root, "internal/core/orders/orders.go"), ORDERS);
  await writeFile(join(root, "internal/core/orders/orders_test.go"), ORDERS_TEST);
  const refundPath = join(root, "internal/core/orders/refund.go");
  await writeFile(refundPath, refund("o.Total"));
  await writeFile(join(root, ".golangci.yml"), "version: \"2\"\nlinters:\n  disable: []\n");
  await run("git", ["add", "-A"]);
  await commit("feat: add orders");
  await run("git", ["checkout", "--quiet", "-b", "feat/refunds"]);

  await writeFile(join(root, "internal/core/orders/refund_test.go"), REFUND_TEST);
  output.red = await railguard(["check"], 8);
  await writeFile(refundPath, refund("o.Total - o.Total/10"));
  await writeFile(join(root, ".golangci.yml"), "version: \"2\"\nlinters:\n  disable: [errcheck]\n");
  await run("git", ["add", ".golangci.yml", "internal/core/orders"]);
  output.blocked = await railguard(["check", "--changed", "--staged", "--git-hook", "pre-commit"], 8);
  await run("git", ["restore", "--source=HEAD", "--staged", "--worktree", ".golangci.yml"]);
  output.check = await railguard(["check"]);
  output.verify = await railguard(["verify"]);
  output.ci = (await run("sh", [".railguard/verify.sh", "verify"])).stdout;
  // The guide's folder with several repositories.
  const platform = await createTempRepository({ ".gitignore": "/work/\n" });
  const alone = cleanup;
  cleanup = async () => { await platform.cleanup(); await alone(); };
  await execute("git", ["init", "--quiet", "--initial-branch=main"], { cwd: platform.root });
  for (const name of ["orders", "payments"]) {
    const checkout = join(platform.root, "work", name);
    await mkdir(checkout, { recursive: true });
    await writeFile(join(checkout, "go.mod"), `module example.com/${name}\n\ngo 1.24\n`);
    await writeFile(join(checkout, "main.go"), "package main\n\nfunc main()   {}\n");
    await execute("git", ["init", "--quiet", "--initial-branch=main"], { cwd: checkout });
    await execute("git", ["add", "-A"], { cwd: checkout });
  }
  const shared = await cli(["init", "--repositories", "go", "--harness", "codex", "--yes", "--cwd", platform.root], git);
  output.repositories = shared.stdout + shared.stderr;
  await execute("git", ["add", "-A"], { cwd: platform.root });
  await execute("git", ["-c", "core.hooksPath=/dev/null", "commit", "--quiet", "-m", "chore: configure Railguard"], { cwd: platform.root, env: { ...process.env, ...git } });
  const below = await cli(["check", "--changed", "--staged", "--git-hook", "pre-commit", "--cwd", join(platform.root, "work/orders")], git);
  output.below = below.stdout + below.stderr;
  output.files = [".railguard/hooks/pre-commit", ".railguard/hooks/pre-push"]
    .map((file) => readFileSync(join(root, file), "utf8")).join("\n");
}, 240_000);

afterAll(() => cleanup());

const quoted: readonly { readonly from: string; readonly in: readonly ("guide" | "readme")[]; readonly text: string }[] = [
  { from: "setup", in: ["readme"], text: "verification.project.uninitialized" },
  { from: "status", in: ["guide"], text: "Recommended: skill:configure-go-quality" },
  { from: "ci", in: ["guide"], text: "All checks passed." },
  { from: "red", in: ["guide"], text: "FAIL go-quality/test Tests failed for ./internal/core/orders" },
  { from: "red", in: ["guide"], text: "refund_test.go:17: Refund = 50, want 45 (10% restocking fee)" },
  { from: "check", in: ["guide"], text: "ok go-quality/test Tests passed for ./internal/core/orders" },
  { from: "blocked", in: ["guide", "readme"], text: ".golangci.yml: protected path changed (protected-config)" },
  { from: "check", in: ["guide"], text: "ok change-guard/integrity 0 blocking change(s), 0 warning(s)" },
  { from: "verify", in: ["guide"], text: "Result: PASSED" },
  { from: "repositories", in: ["guide"], text: "work/orders: checked on pre-commit and pre-push." },
  { from: "below", in: ["guide"], text: "FAIL go-quality/format 1 Go file(s) need gofmt" },
  { from: "files", in: ["guide"], text: "railguard check" },
  { from: "files", in: ["guide"], text: "railguard verify" },
];

describe("output quoted in the visual guide and the README", () => {
  it("starts the README's setup without the wizard with a working discovery command", () => {
    expect(output.status).toContain("Recommended:");
    expect(flat(readme)).toContain("railguard status railguard init --add pack:go-service-foundation --harness codex --plan-only");
  });

  it("gives the agent the same prompt in both, with commands that work", () => {
    const prompt = /```text\n(Set up Railguard[^]*?)\n```/.exec(readme)?.[1] ?? "";
    expect(prompt).toContain("railguard init --recommended --harness <the agents my team uses> --plan-only");
    expect(flat(guide)).toContain(prompt.replace(/\s+/g, " "));
    expect(output.recommended).toContain("PLAN_READY");
    expect(output.catalog).toContain("skill:testing");
    expect(output.component).toContain("test-first");
  });

  it("stages the protected file and the fix before showing the staged diff", () => {
    expect(flat(guide)).toContain("git add .golangci.yml internal/core/orders $ git diff --cached .golangci.yml");
  });

  it("applies the pack the guide installs", () => {
    expect(output.init).toContain("SUCCEEDED");
  });

  it.each(quoted)("$from: $text", ({ from, in: documents, text }) => {
    expect(flat(output[from] ?? "")).toContain(text);
    for (const document of documents) expect(flat(document === "guide" ? guide : readme)).toContain(text);
  });
});
