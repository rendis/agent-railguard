import { execFile } from "node:child_process";
import { mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { NodeChangeSetReader } from "../../src/adapters/platform/git/node-change-set-reader.js";
import { NodeProcessRunner } from "../../src/adapters/platform/process/node-process-runner.js";
import { ChangeCheckProvider } from "../../src/adapters/verification/change-check-provider.js";
import {
  changedLineCount,
  declaredSymbols,
  globToRegExp,
  parseAllowances,
  removedSymbols,
  suppressionFindings,
  testChanges,
  testNames,
} from "../../src/domain/verification/change-guard.js";
import { vitestEdit } from "../../src/domain/verification/vitest-config.js";
import type { CheckRequest } from "../../src/domain/verification/checks.js";
import { createTempRepository } from "../helpers/temp-repository.js";

const execute = promisify(execFile);
const process = new NodeProcessRunner();
const changeSets = new NodeChangeSetReader(process);
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

describe("change guard rules", () => {
  it("keeps directives and ambiguous semantics protected even in formatting-only previews", () => {
    const compare = (before: string, after: string) => vitestEdit("vitest.config.ts", before, after);
    const directive = "// eslint-disable-next-line\n";
    expect(compare(directive + "\nexport default foo", directive + "export default foo")).toBeNull();
    expect(compare("import './x.js'", "import './x.js.ts'")).toBeNull();
    expect(compare("import './x'", "import './y.ts'")).toBeNull();
    expect(compare("export default { test: {} }", "export default {test: {},};")).toEqual([]);
    expect(compare("export default 'x'", 'export default "x"')).toEqual([]);
    expect(compare("function f(){return 1}", "function f(){return\n1}")).toBeNull();
    expect(compare("export default 1", "export default 1 // changed")).toBeNull();
    expect(compare("export default test()", "export default test(")).toBeNull();
  });

  it("matches globs by segment, across segments and by file name at any depth", () => {
    expect(globToRegExp("*.lock").test("web/yarn.lock")).toBe(true);
    expect(globToRegExp(".golangci.*").test(".golangci.yml")).toBe(true);
    expect(globToRegExp("vendor/**").test("vendor/a/b.go")).toBe(true);
    expect(globToRegExp("vendor/**").test("internal/vendor/a.go")).toBe(false);
    expect(globToRegExp("**/testdata/**").test("testdata/x.json")).toBe(true);
    expect(globToRegExp("docs/*.md").test("docs/a/b.md")).toBe(false);
  });

  it("reports suppressions only on changed lines of source files", () => {
    const source = ["package x", "func A() {} //nolint:gocyclo", "func B() { t.Skip(\"later\") }"].join("\n");

    expect(suppressionFindings("x.go", source, new Set([2]))).toEqual([
      "x.go:2: lint suppression: func A() {} //nolint:gocyclo",
    ]);
    expect(suppressionFindings("x.go", source, "all")).toHaveLength(2);
    expect(suppressionFindings("README.md", source, "all")).toEqual([]);
    expect(suppressionFindings("src/lib.rs", "#[cfg(any())]\nmod tests {}\n", "all")).toHaveLength(1);
    expect(suppressionFindings("src/lib.rs", "#[cfg(any(unix, windows))]\nfn os() {}\n", "all")).toEqual([]);
    expect(suppressionFindings("a.test.ts", "it.only('runs alone', () => {})", "all")[0]).toContain("focused test");
    for (const [path, line] of [
      ["a.test.ts", "it.todo('adds')"],
      ["a.test.ts", "it.fails('adds', () => {})"],
      ["a.test.ts", "it.skipIf(ci)('adds', () => {})"],
      ["a.test.ts", "describe.skip.each([1])('adds %i', () => {})"],
      ["a.test.ts", "xtest('adds', () => {})"],
      ["test_a.py", "@pytest.mark.xfail"],
      ["test_a.py", "@unittest.skip('later')"],
      ["test_a.py", "        self.skipTest('later')"],
      ["ATest.java", "@DisabledIfEnvironmentVariable(named = \"CI\", matches = \"true\")"],
      ["tests/a.rs", "#[cfg_attr(ci, ignore)]"],
      ["src/a.rs", "#[cfg_attr(test, allow(dead_code))]"],
    ] as const) {
      expect(suppressionFindings(path, line, "all"), line).toHaveLength(1);
    }
    // A placeholder declares no test, so a test turned into one reads as removed.
    expect(testNames("a.test.ts", "it.todo('adds')\nit.skip('subtracts', () => {})")).toEqual(["subtracts"]);
  });

  it("names the tests each kind of test file declares", () => {
    const go = [
      "func TestTotal(t *testing.T) {}",
      "func (s *OrdersSuite) TestRefund() {}",
      "func BenchmarkTotal(b *testing.B) {}",
      "func FuzzParse(f *testing.F) {}",
      "func ExampleTotal() {}",
      "func TestGeneric[T any](t *testing.T) {}",
      "func helper(t *testing.T) {}",
    ].join("\n");
    expect(testNames("orders_test.go", go)).toEqual(["TestTotal", "TestRefund", "BenchmarkTotal", "FuzzParse", "ExampleTotal", "TestGeneric"]);
    expect(testNames("a.test.ts", "describe('x', () => {\n  it(\"adds\", () => {})\n  test.only('it\\'s alone', () => {})\n  expect(/a/.test('a')).toBe(true)\n})"))
      .toEqual(["adds", "it\\'s alone"]);
    expect(testNames("tests/test_orders.py", "class TestOrders:\n    def test_total(self):\n        pass\nasync def test_refund():\n    pass\ndef helper():\n    pass"))
      .toEqual(["test_total", "test_refund"]);
    expect(testNames("OrdersTest.java", "@Test\nvoid total() {}\n@ParameterizedTest(name = \"{0}\")\n@ValueSource(ints = {1})\npublic void refund(int value) {}\nvoid helper() {}"))
      .toEqual(["total", "refund"]);
    expect(testNames("orders.feature", "Feature: Orders\n  Scenario: Total includes tax\n  Scenario Outline: Refund <amount>"))
      .toEqual(["Total includes tax", "Refund <amount>"]);
    expect(testNames("orders.go", go)).toEqual([]);
  });

  it("reads a test or symbol left in a comment or a string as removed, not declared", () => {
    expect(testNames("a.test.ts", "// it('adds', () => {})\n/* test('refunds', f) */\nconst doc = \"it('taxes', f)\"\nit('keeps', f)"))
      .toEqual(["keeps"]);
    expect(testNames("orders_test.go", "/*\nfunc TestTotal(t *testing.T) {}\n*/\nfunc TestRefund(t *testing.T) {}")).toEqual(["TestRefund"]);
    expect(testNames("OrdersTest.java", "// @Test void total() {}\n@Test\nvoid refund() {}")).toEqual(["refund"]);
    expect(testNames("test_orders.py", "class TestOrders:\n    \"\"\"\n    def test_total(self):\n    \"\"\"\n    def test_refund(self):\n        pass")).toEqual(["test_refund"]);
    expect(declaredSymbols("src/orders.ts", "// export function total() {}\nexport function refund() {}\n")).toEqual(["refund"]);
    expect(testChanges([{ path: "a.test.ts", before: "it('adds', f)\nit('keeps', f)", after: "// it('adds', f)\nit('keeps', f)" }]).removed)
      .toEqual(["a.test.ts: test adds removed"]);
  });

  it("reads tests past what only a parser can tell from code", () => {
    // A backtick in a regular expression or JSX text opens no template.
    expect(testNames("a.test.ts", "const re = /`/;\nit(\"one\", () => {});\nit(\"two\", () => {});\nconst t = `x`;\n")).toEqual(["one", "two"]);
    expect(testNames("a.test.tsx", "const view = <p>src/*.ts don't</p>;\nit(\"renders\", () => {});\n")).toEqual(["renders"]);
    expect(testNames("a.test.ts", "const re = /[/*]/;\nit(\"one\", () => {});\n// it(\"gone\", () => {});\nconst s = `${it(\"x\")}`;\n")).toEqual(["one", "x"]);
    // Rust nests block comments; a line comment may sit between the attribute and the function.
    expect(testNames("tests/a.rs", "/* outer /* inner */ #[test] fn hidden() {} */\n#[test] // flaky\nfn shown() {}\n#[test]\n// note\nfn also() {}\n")).toEqual(["shown", "also"]);
    // A Java text block is a string.
    expect(testNames("ATest.java", "class ATest {\n  String s = \"\"\"\n    src/*.java @Test void fake() {}\n    \"\"\";\n  @Test void real() {}\n}\n")).toEqual(["real"]);
  });

  it("reads Rust integration tests, symbols and suppressions without mistaking lifetimes or raw strings", () => {
    const tests = [
      "use orders::Total;",
      "",
      "fn fixture<'a>(name: &'a str) -> &'a str { name }",
      "",
      "#[test]",
      "fn totals_include_tax() {",
      "    let raw = r#\"fn fake() { \"#;",
      "    assert_eq!(fixture(\"x\"), \"x\");",
      "}",
      "",
      "// #[test]",
      "// fn commented_out() {}",
      "",
      "#[tokio::test]",
      "#[ignore = \"needs a database\"]",
      "async fn refunds<'a>() {",
      "    let c = '{';",
      "}",
    ].join("\n");
    expect(testNames("tests/orders.rs", tests)).toEqual(["totals_include_tax", "refunds"]);
    expect(testNames("tests/cases.rs", [
      "#[rstest]",
      "#[case(1)]",
      "fn parses(#[case] n: u8) {}",
      "#[test_case(2 ; \"two\")]",
      "fn doubles(n: u8) {}",
      "#[test]",
      "#[should_panic(expected = \"index [0] out of range\")]",
      "/// Panics on an empty cart.",
      "unsafe fn empty_cart() {}",
      "#[test]",
      "fn strings() { let c = c\"{\"; let r = cr\"{\"; }",
      "#[test]",
      "fn after_strings() {}",
    ].join("\n"))).toEqual(["parses", "doubles", "empty_cart", "strings", "after_strings"]);
    expect(testNames("src/orders.rs", tests)).toEqual(["totals_include_tax", "refunds"]);
    expect(testChanges([{ path: "tests/orders.rs", before: tests, after: tests.replace("#[tokio::test]", "// #[tokio::test]") }]).removed)
      .toEqual(["tests/orders.rs: test refunds removed"]);
    expect(declaredSymbols("src/orders.rs", "pub struct Order;\npub(crate) async fn total<'a>(o: &'a Order) {}\nconst LIMIT: u32 = 3;\n// fn gone() {}\nimpl Order {\n    pub fn refund(&self) {}\n}\n"))
      .toEqual(["Order", "total", "LIMIT", "refund"]);
    expect(suppressionFindings("src/orders.rs", "#[allow(dead_code)]\nfn a() {}\n#[ignore]\n#[coverage(off)]\n", "all").join("\n"))
      .toMatch(/lint suppression[\s\S]*skipped test[\s\S]*coverage exclusion/u);
  });

  it("pairs a test that moved between files by what it tests, not only by its name", () => {
    const test = (name: string, body: string) => `#[test]\nfn ${name}() {\n    ${body}\n}\n`;
    const a = { path: "src/a.rs", before: `pub fn total() {}\n${test("it_works", "assert_eq!(total_of(2), 4);")}`, after: "pub fn total() {}\n" };
    const unrelated = { path: "src/b.rs", before: "pub fn bar() {}\n", after: `pub fn bar() {}\n${test("it_works", "assert!(bar_ready());")}` };
    const moved = { path: "src/b.rs", before: "pub fn bar() {}\n", after: `pub fn bar() {}\n${test("it_works", "assert_eq!(total_of(2), 4);")}` };

    expect(testChanges([a, unrelated]).removed).toEqual(["src/a.rs: test it_works removed"]);
    expect(testChanges([a, moved])).toMatchObject({ removed: [], deleted: [], renamed: [] });
  });

  it("reads the tests a table declares, and reports one removed", () => {
    const before = [
      "it.each([[1, 1], [2, 4]])(\"squares %i\", (input, output) => {",
      "  expect(square(input)).toBe(output);",
      "});",
      "test.concurrent.for([{ a: \"(\" }])('keeps $a', ({ a }) => expect(keep(a)).toBe(a));",
      "it.each`",
      "  a    | b",
      "  ${1} | ${2}",
      "`(\"adds $a and $b\", ({ a, b }) => expect(add(a, b)).toBe(a + b));",
      "it.each<{ n: number; f: () => void }>([{ n: 1, f: () => {} }])(\"typed $n\", ({ n }) => expect(n).toBe(1));",
      "// it.each([1])(\"commented out\", () => {});",
      "",
    ].join("\n");

    expect(testNames("src/math.test.ts", before)).toEqual(["squares %i", "keeps $a", "adds $a and $b", "typed $n"]);
    const after = before.replace(/test\.concurrent\.for[^\n]*\n/u, "");
    expect(testChanges([{ path: "src/math.test.ts", before, after }]).removed).toEqual(["src/math.test.ts: test keeps $a removed"]);
  });

  it("pairs a moved test whose text changed a little, and crossing tests of one name each with its own", () => {
    const test = (body: string) => `#[test]\nfn it_works() {\n    ${body}\n}\n`;
    const gone = (path: string, body: string) => ({ path, before: test(body), after: "", deleted: true });
    const arrived = (path: string, body: string) => ({ path, before: "", after: test(body) });

    expect(testChanges([gone("tests/a.rs", "let old_input = seed();\n    assert_eq!(compute(old_input), expected());"),
      arrived("tests/b.rs", "let new_input = seed();\n    assert_eq!(compute(new_input), expected());")]))
      .toMatchObject({ removed: [], deleted: [] });
    expect(testChanges([
      gone("tests/a.rs", "check(alpha(), common());"), gone("tests/b.rs", "check(beta());"),
      arrived("tests/c.rs", "check(beta(), common());"), arrived("tests/d.rs", "check(alpha());"),
    ])).toMatchObject({ removed: [], deleted: [] });
  });

  it("pairs moved tests across many rewritten files in linear time", () => {
    const file = (at: number, prefix: string) => Array.from({ length: 100 }, (_, index) => `#[test]\nfn ${prefix}_${at}_${index}() {\n    assert!(check_${at}_${index}());\n}\n`).join("");
    const files = (count: number) => Array.from({ length: count }, (_, at) => ({ path: `tests/f${at}.rs`, before: file(at, "old"), after: file(at, "new") }));
    expect(growth((size) => testChanges(files(size)), 40)).toBeLessThan(linear);
  });

  it("does not count a deleted Rust module without tests as a deleted test file", () => {
    expect(testChanges([{ path: "src/legacy.rs", before: "pub fn old() {}\n", after: "", deleted: true }]).deleted).toEqual([]);
    expect(testChanges([{ path: "tests/helpers_test.go", before: "package x\n", after: "", deleted: true }]).deleted)
      .toEqual(["tests/helpers_test.go: test file deleted"]);
  });

  it("scans an unclosed Rust attribute or a body-less test in a large file in linear time", () => {
    expect(growth((size) => testNames("src/lib.rs", "#[test\n".repeat(size)), 10_000)).toBeLessThan(linear);
    expect(growth((size) => testNames("src/lib.rs", "#[test]\nfn fxxx()\n".repeat(size)), 2_500)).toBeLessThan(linear);
  });

  it("tells linear from quadratic work with the growth measure", () => {
    const quadratic = (size: number) => {
      let total = 0;
      for (let outer = 0; outer < size; outer += 1) for (let inner = 0; inner < size; inner += 1) total += outer ^ inner;
      return total;
    };
    expect(growth(quadratic, 4_000)).toBeGreaterThan(linear);
  });

  it("reads the unit tests a Rust source declares beside its code", () => {
    const source = [
      "pub fn total(n: u32) -> u32 { n * 2 }",
      "",
      "#[cfg(test)]",
      "mod tests {",
      "    use super::*;",
      "",
      "    #[test]",
      "    fn doubles() { assert_eq!(total(2), 4); }",
      "",
      "    #[test]",
      "    fn zero() { assert_eq!(total(0), 0); }",
      "}",
    ].join("\n");
    const kept = source.replace("    #[test]\n    fn zero() { assert_eq!(total(0), 0); }\n", "");
    expect(testNames("src/lib.rs", source)).toEqual(["doubles", "zero"]);
    expect(declaredSymbols("src/lib.rs", source)).toEqual(["total"]);
    expect(testChanges([{ path: "src/lib.rs", before: source, after: kept }], new Set(["zero"])).removed)
      .toEqual(["src/lib.rs: test zero removed"]);
    expect(declaredSymbols("src/lib.rs", "pub fn total() {}\n#[cfg(all(test, unix))]\n#[allow(dead_code)]\nmod tests {\n    fn helper() {}\n}\n#[cfg(test)]\nfn fixture() {}\npub struct Order;\n"))
      .toEqual(["total", "Order"]);
    expect(declaredSymbols("src/fixtures.rs", "#![cfg(test)]\npub fn helper() {}\n")).toEqual([]);
  });

  it("reports tests the change removes but not tests it moves between changed files", () => {
    expect(testChanges([
      { path: "a_test.go", before: "func TestA(t *testing.T) {}\nfunc TestB(t *testing.T) {}", after: "func TestA(t *testing.T) {}" },
      { path: "b_test.go", before: "func TestC(t *testing.T) {}", after: "" },
      { path: "c_test.go", before: "", after: "func TestC(t *testing.T) {}" },
      { path: "d.test.ts", before: "it('twice', f)\nit('twice', f)", after: "it('twice', f)" },
    ])).toEqual({ deleted: [], removed: ["a_test.go: test TestB removed", "d.test.ts: test twice removed"], renamed: [], obsolete: [] });
  });

  it("tells a test renamed in place from one removed while another is added elsewhere", () => {
    const go = (...names: string[]) => names.map((name) => `func ${name}(t *testing.T) {}`).join("\n");
    const changes = (before: string[], after: string[]) => {
      const { removed, renamed } = testChanges([{ path: "a_test.go", before: go(...before), after: go(...after) }]);
      return { removed, renamed };
    };

    expect(changes(["TestA", "TestB", "TestC"], ["TestA", "TestTotal", "TestC"]))
      .toEqual({ removed: [], renamed: ["a_test.go: test TestB renamed to TestTotal"] });
    expect(changes(["TestA", "TestB"], ["TestNewA", "TestNewB"]))
      .toEqual({ removed: [], renamed: ["a_test.go: test TestA renamed to TestNewA", "a_test.go: test TestB renamed to TestNewB"] });
    // Reordering renames nothing; the surviving test it follows identifies the place.
    expect(changes(["TestA", "TestB", "TestC"], ["TestC", "TestA", "TestX"]))
      .toEqual({ removed: [], renamed: ["a_test.go: test TestB renamed to TestX"] });
    expect(changes(["TestA", "TestB", "TestC"], ["TestA", "TestC", "TestX"]))
      .toEqual({ removed: ["a_test.go: test TestB removed"], renamed: [] });
    // A place that loses more tests than it gains, or gains more than it loses, renames none.
    expect(changes(["TestA", "TestB", "TestC"], ["TestA", "TestX"]))
      .toEqual({ removed: ["a_test.go: test TestB removed", "a_test.go: test TestC removed"], renamed: [] });
    expect(changes(["TestMax"], ["TestMin", "TestClamp"]))
      .toEqual({ removed: ["a_test.go: test TestMax removed"], renamed: [] });
    // The same text under a new name is a rename, even next to a removal.
    const body = (name: string, call: string) => `func ${name}(t *testing.T) {\n\tif ${call} {\n\t\tt.Fatal("x")\n\t}\n}\n`;
    expect(testChanges([{
      path: "a_test.go",
      before: body("TestMax", "Max(2, 1) != 2") + body("TestMin", "Min(2, 1) != 1"),
      after: body("TestMinPicksTheSmaller", "Min(2, 1) != 1") + body("TestAbs", "Abs(-1) != 1"),
    }])).toMatchObject({ removed: ["a_test.go: test TestMax removed"], renamed: ["a_test.go: test TestMin renamed to TestMinPicksTheSmaller"] });
    // A test that went with its code does not keep a new name from taking the place of another.
    expect(testChanges([{
      path: "a_test.go",
      before: body("TestMax", "Max(2, 1) != 2") + body("TestMin", "Min(2, 1) != 1"),
      after: body("TestMinPicksTheSmaller", "Min(1, 2) != 1"),
    }], new Set(["Max"]))).toMatchObject({
      removed: [],
      renamed: ["a_test.go: test TestMin renamed to TestMinPicksTheSmaller"],
      obsolete: ["a_test.go: test TestMax removed with the code it tested"],
    });
    // A test that moves in from another file does not take the place of one that left.
    expect(testChanges([
      { path: "a_test.go", before: go("TestA", "TestB"), after: go("TestA", "TestC") },
      { path: "b_test.go", before: go("TestC"), after: "" },
    ])).toMatchObject({ removed: ["a_test.go: test TestB removed"], renamed: [] });
  });

  it("tells a test moved to another changed file under a new name from one removed", () => {
    const shell = 'it("renders", () => {\n  render(<Shell />);\n  expect(screen.getByRole("main")).toBeTruthy();\n});\n';
    const header = 'it("shows the title", () => {\n  render(<Header title="x" />);\n  expect(screen.getByText("x")).toBeTruthy();\n});\n';
    const back = (name: string, subject: string, assertion = "toHaveBeenCalled()", indent = "") =>
      `${indent}it("${name}", () => {\n${indent}  const back = vi.fn();\n${indent}  render(<${subject} onBack={back} />);\n`
      + `${indent}  click(screen.getByLabelText("back"));\n${indent}  expect(back).${assertion};\n${indent}});\n`;
    const move = (after: string) => testChanges([
      { path: "src/Shell.test.tsx", before: shell + back("shows a back key that goes back", "Shell"), after: shell },
      { path: "src/Header.test.tsx", before: header, after: header + after },
    ]);
    const moved = { removed: [], renamed: ["src/Shell.test.tsx: test shows a back key that goes back moved to src/Header.test.tsx as goes back with its key"] };

    // The same text, re-indented, or naming the new file's subject instead of the old one's.
    expect(move(back("goes back with its key", "Shell"))).toMatchObject(moved);
    expect(move(`describe("back", () => {\n${back("goes back with its key", "Header", undefined, "  ")}});\n`)).toMatchObject(moved);
    // Any other difference is a removal: here a weaker assertion.
    expect(move(back("goes back with its key", "Header", "not.toThrow()")))
      .toMatchObject({ removed: ["src/Shell.test.tsx: test shows a back key that goes back removed"], renamed: [] });
    // A one-line test says too little to follow it to another file.
    expect(testChanges([
      { path: "a_test.go", before: "func TestA(t *testing.T) {}\nfunc TestB(t *testing.T) { check(t) }", after: "func TestA(t *testing.T) {}" },
      { path: "b_test.go", before: "", after: "func TestC(t *testing.T) { check(t) }" },
    ])).toMatchObject({ removed: ["a_test.go: test TestB removed"], renamed: [] });
  });

  it("reads the functions, types and classes production code declares", () => {
    expect(declaredSymbols("orders.go", "package orders\n\ntype Order struct{}\n\nfunc Total() int { return 0 }\nfunc (o Order) Refund() {}\n"))
      .toEqual(["Order", "Total", "Refund"]);
    expect(declaredSymbols("src/orders.ts", "export function total() {}\nexport class Ledger {}\nexport const rate = 1\nconst local = 2\n"))
      .toEqual(["total", "Ledger", "rate"]);
    expect(declaredSymbols("orders.py", "class Ledger:\n    def total(self):\n        pass\n")).toEqual(["Ledger", "total"]);
    expect(declaredSymbols("Orders.java", "public class Orders {\n  public int total(int a) { return a; }\n}\n")).toEqual(["Orders", "total"]);
    expect(declaredSymbols("orders_test.go", "func TestTotal(t *testing.T) {}")).toEqual([]);
  });

  it("tells a test that went with the code it tested from a removed one", () => {
    const before = "func TestTotal(t *testing.T) { Total() }\nfunc TestRefund(t *testing.T) { Refund() }\nfunc TestTax(t *testing.T) { Tax() }\n";
    const after = "func TestTax(t *testing.T) { Tax() }\n";

    expect(testChanges([{ path: "a_test.go", before, after }], new Set(["Total", "Subtotal"]))).toEqual({
      deleted: [],
      removed: ["a_test.go: test TestRefund removed"],
      renamed: [],
      obsolete: ["a_test.go: test TestTotal removed with the code it tested"],
    });
    // The test's own name does not count as using the symbol.
    expect(testChanges([{ path: "a_test.go", before: "func TestTotal(t *testing.T) {}\n", after: "" }], new Set(["Total"])))
      .toMatchObject({ removed: ["a_test.go: test TestTotal removed"], obsolete: [] });
    expect(testChanges([
      { path: "a_test.go", before, after: "", deleted: true },
      { path: "b_test.go", before: "func TestTax(t *testing.T) { Tax() }\n", after: "", deleted: true },
      { path: "c_test.go", before: "package c\n", after: "", deleted: true },
    ], new Set(["Total", "Refund", "Tax"]))).toEqual({
      deleted: ["c_test.go: test file deleted"],
      removed: [],
      renamed: [],
      obsolete: ["a_test.go: test file deleted with the code it tested", "b_test.go: test file deleted with the code it tested"],
    });
    expect(testChanges([{ path: "a_test.go", before, after: "", deleted: true }], new Set(["Total", "Tax"])))
      .toMatchObject({ deleted: ["a_test.go: test file deleted"], obsolete: [] });
  });

  it("reads Go constants, variables and the members of grouped declarations", () => {
    const go = [
      "package features",
      "",
      "const FeedOutside = \"feed-outside\"",
      "var ErrClosed, ErrGone = errors.New(\"closed\"), errors.New(\"gone\")",
      "var _ = check()",
      "",
      "const (",
      "\t// Low is the floor.",
      "\tLow = iota",
      "\tHigh",
      ")",
      "",
      "var (",
      "\tdefaults = Options{",
      "\t\tLimit: 1,",
      "\t}",
      ")",
      "",
      "type (",
      "\tOrder struct {",
      "\t\tTotal int",
      "\t}",
      "\tID string",
      ")",
      "",
      "func Run() {",
      "\tconst local = 1",
      "}",
    ].join("\n");
    expect(declaredSymbols("features/flags.go", go))
      .toEqual(["FeedOutside", "ErrClosed", "ErrGone", "Low", "High", "defaults", "Order", "ID", "Run"]);
  });

  it("takes a constant that keeps its value under a new name for a rename, not a removal", () => {
    const go = (name: string) => `package features\n\nconst ${name} = "feed-outside"\n`;
    expect([...removedSymbols([{ path: "flags.go", before: go("FeedOutside"), after: go("FeedInside") }])]).toEqual([]);
    expect([...removedSymbols([{ path: "flags.go", before: go("FeedOutside"), after: "package features\n" }])]).toEqual(["FeedOutside"]);
    expect([...removedSymbols([{ path: "flags.ts", before: "export const FEED_OUTSIDE = \"feed-outside\";\n", after: "export const FEED_INSIDE = \"feed-outside\";\n" }])])
      .toEqual([]);
    // A function of one line still says too little to tell a rename.
    expect([...removedSymbols([{ path: "math.go", before: "package m\n\nfunc Max() int { return 1 }\n", after: "package m\n\nfunc Top() int { return 1 }\n" }])])
      .toEqual(["Max"]);
  });

  it("tells a test that went with its code through a helper the change removed from its file", () => {
    const before = [
      "describe(\"feed\", () => {",
      "  const flag = (on: boolean) => queryClient.setQueryData(key, { flags: { [FEED_OUTSIDE]: on } });",
      "  const user = makeUser();",
      "  it(\"renders the list\", () => {",
      "    render(<Feed user={user} />);",
      "  });",
      "  it(\"shows nothing while the flag is off\", () => {",
      "    flag(false);",
      "    const result = FEED_OUTSIDE;",
      "    expect(screen.queryByRole(\"list\")).toBeNull();",
      "  });",
      "  it(\"keeps the user\", () => {",
      "    expect(result).toBe(user);",
      "  });",
      "});",
      "",
    ].join("\n");
    const after = "describe(\"feed\", () => {\n  const user = makeUser();\n  it(\"renders the list\", () => {\n    render(<Feed user={user} />);\n  });\n});\n";
    const gone = new Set(["FEED_OUTSIDE"]);

    // A local of an obsolete test is no helper: the test that names `result` still blocks.
    expect(testChanges([{ path: "feed.test.tsx", before, after }], gone)).toEqual({
      deleted: [],
      removed: ["feed.test.tsx: test keeps the user removed"],
      renamed: [],
      obsolete: ["feed.test.tsx: test shows nothing while the flag is off removed with the code it tested"],
    });
    const throughHelper = before.replace("    const result = FEED_OUTSIDE;\n", "");
    expect(testChanges([{ path: "feed.test.tsx", before: throughHelper, after }], gone)).toMatchObject({
      obsolete: ["feed.test.tsx: test shows nothing while the flag is off removed with the code it tested (through helper flag)"],
    });
    // A helper the change keeps, one whose text names no removed code, or a mention in a string or a
    // comment keeps the test removed.
    const kept = after.replace("  const user", "  const flag = (on: boolean) => queryClient.setQueryData(key, { flags: { [FEED_OUTSIDE]: on } });\n  const user");
    expect(testChanges([{ path: "feed.test.tsx", before: throughHelper, after: kept }], gone))
      .toMatchObject({ obsolete: [], removed: expect.arrayContaining(["feed.test.tsx: test shows nothing while the flag is off removed"]) });
    expect(testChanges([{ path: "feed.test.tsx", before: throughHelper, after }], new Set(["Other"])))
      .toMatchObject({ obsolete: [], removed: expect.arrayContaining(["feed.test.tsx: test shows nothing while the flag is off removed"]) });
    const quoted = throughHelper.replace("    flag(false);", "    // the flag is off by default\n    expect(\"flag\").toBeTruthy();");
    expect(testChanges([{ path: "feed.test.tsx", before: quoted, after }], gone)).toMatchObject({ obsolete: [] });
  });

  it("keeps a test removed when the helper it used did more than the removed code", () => {
    const file = (helper: string) => [
      "describe(\"feed\", () => {",
      helper,
      "  it(\"renders the list\", () => {",
      "    renderFeed();",
      "    expect(screen.getByRole(\"list\")).toBeVisible();",
      "  });",
      "  it(\"renders the user\", () => {",
      "    renderFeed();",
      "    expect(screen.getByText(\"Ada\")).toBeVisible();",
      "  });",
      "});",
      "",
    ].join("\n");
    const gone = new Set(["FEED_OUTSIDE"]);
    const broad = "  const renderFeed = () => {\n    setFlags({ [FEED_OUTSIDE]: true });\n    render(<Feed user={ada} />);\n  };";
    const note = " (helper renderFeed also did more than the removed code, in \"render(<Feed user={ada} />);\": edit it and keep the tests that use it)";
    expect(testChanges([{ path: "feed.test.tsx", before: file(broad), after: "describe(\"feed\", () => {});\n" }], gone)).toEqual({
      deleted: [],
      removed: [`feed.test.tsx: test renders the list removed${note}`, `feed.test.tsx: test renders the user removed${note}`],
      renamed: [],
      obsolete: [],
    });
    expect(testChanges([{ path: "feed.test.tsx", before: file(broad), after: "", deleted: true }], gone))
      .toMatchObject({ deleted: [`feed.test.tsx: test file deleted${note}`], obsolete: [] });
    // A helper whose every statement uses the removed code went with it, block or expression.
    const narrow = "  function renderFeed() {\n    setFlags({ [FEED_OUTSIDE]: true });\n    return;\n  }";
    expect(testChanges([{ path: "feed.test.tsx", before: file(narrow), after: "", deleted: true }], gone))
      .toMatchObject({ obsolete: ["feed.test.tsx: test file deleted with the code it tested (through helper renderFeed)"] });
    const python = "def render_feed(client):\n    client.flags = {FEED_OUTSIDE: True}\n    client.render()\n\n\ndef test_list(client):\n    render_feed(client)\n";
    expect(testChanges([{ path: "tests/test_feed.py", before: python, after: "" }], gone))
      .toMatchObject({ obsolete: [], removed: [expect.stringContaining("test test_list removed (helper render_feed also did more")] });
  });

  it("follows a helper one level only", () => {
    const before = "FLAGS = {FEED_OUTSIDE: True}\n\n\ndef enable(client):\n    client.flags = FLAGS\n\n\ndef test_on(client):\n    enable(client)\n";
    expect(testChanges([{ path: "tests/test_flags.py", before, after: "" }], new Set(["FEED_OUTSIDE"])))
      .toMatchObject({ removed: ["tests/test_flags.py: test test_on removed"], obsolete: [] });
  });

  it("ends a test at its closing bracket, so a helper after it is not its text", () => {
    const before = "describe(\"feed\", () => {\n  it(\"renders the list\", () => {\n    render(x);\n  });\n  const flag = (on: boolean) => set({ [FEED_OUTSIDE]: on });\n  it(\"adds\", () => {\n    expect(sum(1, 2)).toBe(3);\n  });\n});\n";
    const after = "describe(\"feed\", () => {\n  it(\"adds\", () => {\n    expect(sum(1, 2)).toBe(3);\n  });\n});\n";
    expect(testChanges([{ path: "feed.test.tsx", before, after }], new Set(["FEED_OUTSIDE"])))
      .toMatchObject({ removed: ["feed.test.tsx: test renders the list removed"], obsolete: [] });
  });

  it.each([
    {
      stack: "Go",
      path: "flags_test.go",
      before: "package features\n\nfunc TestOn(t *testing.T) {\n\tenable(t)\n}\n\nfunc enable(t *testing.T) {\n\tt.Helper()\n\tt.Setenv(\"FLAG\", FeedOutside)\n}\n\nfunc TestKept(t *testing.T) {}\n",
      after: "package features\n\nfunc TestKept(t *testing.T) {}\n",
      test: "TestOn",
      helperName: "enable",
    },
    {
      stack: "Python",
      path: "tests/test_flags.py",
      before: "FLAGS = {FEED_OUTSIDE: True}\n\n\ndef test_on(client):\n    client.flags = FLAGS\n\n\ndef test_kept():\n    pass\n",
      after: "def test_kept():\n    pass\n",
      test: "test_on",
      helperName: "FLAGS",
    },
    {
      stack: "Java",
      path: "FlagsTest.java",
      before: "class FlagsTest {\n  private static final String FLAG = Flags.FEED_OUTSIDE;\n\n  @Test\n  void on() {\n    assertTrue(enabled(FLAG));\n  }\n\n  @Test\n  void kept() {}\n}\n",
      after: "class FlagsTest {\n  @Test\n  void kept() {}\n}\n",
      test: "on",
      helperName: "FLAG",
    },
  ])("follows a $stack helper one level to the code it used", ({ path, before, after, test, helperName }) => {
    const gone = new Set(["FeedOutside", "FEED_OUTSIDE"]);
    const helper = /through helper (\w+)/u;
    const { obsolete, removed } = testChanges([{ path, before, after }], gone);
    expect(removed).toEqual([]);
    expect(obsolete).toEqual([expect.stringMatching(new RegExp(`^${path}: test ${test} removed with the code it tested \\(through helper \\w+\\)$`, "u"))]);
    expect(helper.test(obsolete[0]!)).toBe(true);
    // A deleted test file goes with its code when every test it lost did, through helpers too.
    expect(testChanges([{ path, before: before.replace(/\n[^\n]*[Kk]ept[\s\S]*$/u, "\n"), after: "", deleted: true }], gone))
      .toMatchObject({ deleted: [], obsolete: [`${path}: test file deleted with the code it tested (through helper ${helperName})`] });
  });

  it("counts new files by lines and accepts only allowances with a reason", () => {
    expect(changedLineCount("a\nb\n", "all")).toBe(2);
    expect(changedLineCount("", new Set([1, 2, 3]))).toBe(3);
    expect(parseAllowances("fix\n\nRailguard-Allow: change-size: generated client\nRailguard-Allow: change-integrity:")).toEqual(
      new Map([["change-size", "generated client"]]),
    );
  });
});

describe("ChangeCheckProvider", () => {
  it("fails a change that silences a check, deletes a test or edits protected configuration", async () => {
    const { root, git } = await repository({
      "a.go": "package a\n",
      "a_test.go": "package a\n",
      ".golangci.yml": "version: \"2\"\n",
    });
    await git("checkout", "-q", "-b", "feature");
    await writeFile(join(root, "a.go"), "package a\n\nfunc A() {} //nolint:all\n");
    await rm(join(root, "a_test.go"));
    await writeFile(join(root, ".golangci.yml"), "version: \"2\"\nlinters: {default: none}\n");

    const outcome = await provider().run("change-integrity", await request(root));

    expect(outcome.status).toBe("failed");
    expect(outcome.details.slice(0, 3)).toEqual([
      ".golangci.yml: protected quality configuration changed",
      "a.go:3: lint suppression: func A() {} //nolint:all",
      "a_test.go: test file deleted",
    ]);
  });

  it("judges only what the commit will hold when the change is staged", async () => {
    const { root, git } = await repository({ "a.go": "package a\n" });
    await git("checkout", "-q", "-b", "feature");
    await writeFile(join(root, "a.go"), "package a\n\nfunc A() {}\n");
    await git("add", "a.go");
    await mkdir(join(root, "tool"));
    await writeFile(join(root, "tool", "client.py"), "def request():  # pragma: no cover\n    pass\n");

    expect((await provider().run("change-integrity", await request(root))).status).toBe("failed");
    expect(await provider().run("change-integrity", await request(root, {}, true))).toMatchObject({ status: "passed" });

    await writeFile(join(root, "a.go"), "package a\n\nfunc A() {} //nolint:all\n");
    await git("add", "a.go");
    await writeFile(join(root, "a.go"), "package a\n\nfunc A() {}\n");
    const staged = await provider().run("change-integrity", await request(root, {}, true));
    expect(staged.status).toBe("failed");
    expect(staged.details[0]).toBe("a.go:3: lint suppression: func A() {} //nolint:all");
  });

  it("fails a change that removes a test from a test file it keeps", async () => {
    const { root, git } = await repository({
      "internal/orders/orders.go": "package orders\n",
      "internal/orders/orders_test.go": "package orders\n\nimport \"testing\"\n\nfunc TestTotal(t *testing.T) {}\n",
    });
    await git("checkout", "-q", "-b", "feature");
    await writeFile(join(root, "internal/orders/orders_test.go"), "package orders\n");
    await git("commit", "-qam", "drop test");

    const outcome = await provider().run("change-integrity", await request(root));

    expect(outcome.status).toBe("failed");
    expect(outcome.details[0]).toBe("internal/orders/orders_test.go: test TestTotal removed");
  });

  it("passes a change that moves a test to a new test file or adds tests", async () => {
    const { root, git } = await repository({
      "a_test.go": "package a\n\nfunc TestA(t *testing.T) {}\nfunc TestB(t *testing.T) {}\n",
    });
    await git("checkout", "-q", "-b", "feature");
    await writeFile(join(root, "a_test.go"), "package a\n\nfunc TestA(t *testing.T) {}\nfunc TestC(t *testing.T) {}\n");
    await writeFile(join(root, "b_test.go"), "package a\n\nfunc TestB(t *testing.T) {}\n");

    const outcome = await provider().run("change-integrity", await request(root));

    expect(outcome).toMatchObject({ status: "passed", summary: "No suppression, removed test or protected configuration change" });
  });

  it("reports a test renamed in place when the policy reports it and blocks it when the policy says so", async () => {
    const { root, git } = await repository({
      "a.test.ts": "it('adds', f)\nit('rounds down', f)\nit('subtracts', f)\n",
    });
    await git("checkout", "-q", "-b", "feature");
    await writeFile(join(root, "a.test.ts"), "it('adds', f)\nit('rounds half up', f)\nit('subtracts', f)\n");

    expect(await provider().run("change-integrity", await request(root))).toMatchObject({
      status: "passed",
      summary: "1 change(s) reported or justified, none blocking",
      details: ["a.test.ts: test rounds down renamed to rounds half up (reported: test-renamed=report)"],
    });
    // Relaxing another kind keeps the default of this one.
    expect(await provider().run("change-integrity", await request(root, { finding_policy: ["test-removed=report"] })))
      .toMatchObject({ status: "passed", summary: "1 change(s) reported or justified, none blocking" });
    const blocked = await provider().run("change-integrity", await request(root, { finding_policy: ["test-renamed=block"] }));
    expect(blocked.status).toBe("failed");
    expect(blocked.details[0]).toBe("a.test.ts: test rounds down renamed to rounds half up");
  });

  it("passes the test findings of the default policy once the branch justifies them, and blocks them until then", async () => {
    const { root, git } = await repository({
      "a.go": "package a\n",
      "a_test.go": "package a\n\nfunc TestA(t *testing.T) {}\nfunc TestB(t *testing.T) {}\n",
      "old_test.go": "package a\n\nfunc TestOld(t *testing.T) {}\n",
    });
    await git("checkout", "-q", "-b", "feature");
    await writeFile(join(root, "a_test.go"), "package a\n\nfunc TestA(t *testing.T) {}\n");
    await rm(join(root, "old_test.go"));
    const judge = async () => await provider().run("change-integrity", await request(root, {}, false, { defaultPolicy: true }));

    const unjustified = await judge();
    expect(unjustified.status).toBe("failed");
    expect(unjustified.details).toEqual([
      "old_test.go: test file deleted (test-deleted: needs a justification)",
      "a_test.go: test TestB removed (test-removed: needs a justification)",
      expect.stringContaining('git commit -m "<your message>" -m "Railguard-Justify: change-integrity <path>: <why this is right>"'),
      "Fix the cause instead of weakening the checks.",
      expect.stringContaining("Railguard-Request"),
    ]);
    expect(unjustified.findings).toEqual([
      "test-deleted\u0000old_test.go: test file deleted",
      "test-removed\u0000a_test.go: test TestB removed",
    ]);

    await git("commit", "-q", "--allow-empty", "-m", "chore: justify\n\nRailguard-Justify: test-deleted: the old behavior went with #41");
    const partly = await judge();
    expect(partly.status).toBe("failed");
    expect(partly.details.slice(0, 2)).toEqual([
      "a_test.go: test TestB removed (test-removed: needs a justification)",
      "old_test.go: test file deleted (justified: the old behavior went with #41)",
    ]);

    await git("commit", "-q", "--allow-empty", "-m", "chore: justify\n\nRailguard-Justify: change-integrity: TestB moved to the e2e suite");
    expect(await judge()).toMatchObject({
      status: "passed",
      summary: "2 change(s) reported or justified, none blocking",
      details: [
        "old_test.go: test file deleted (justified: the old behavior went with #41)",
        "a_test.go: test TestB removed (justified: TestB moved to the e2e suite)",
      ],
    });

    // A suppression blocks by default, and a protected configuration always does, justified or not.
    await writeFile(join(root, "a.go"), "package a\n\nfunc A() {} //nolint:all\n");
    const suppressed = await judge();
    expect(suppressed.status).toBe("failed");
    expect(suppressed.details[0]).toBe("a.go:3: lint suppression: func A() {} //nolint:all");
    const justifiable = await provider().run("change-integrity", await request(root, { finding_policy: ["suppression=justify"] }, false, { defaultPolicy: true }));
    expect(justifiable.status).toBe("passed");
  });

  it("keeps a file-specific test justification from the empty tip on the default branch only", async () => {
    const file = "a_test.go";
    const { root, git } = await repository({ [file]: "package a\nfunc TestOld(t *testing.T) {}\n" });
    const judge = async (staged = false) => (await provider().run("change-integrity",
      await request(root, {}, staged, { defaultPolicy: true }))).status;
    const explain = async (scope: string) => git("commit", "-q", "--allow-empty", "-m", "chore: explain",
      "-m", `Railguard-Justify: test-renamed${scope}: align with new terminology`);
    await writeFile(join(root, file), "package a\nfunc TestNew(t *testing.T) {}\n");
    await explain("");
    expect(await judge()).toBe("failed");
    await explain(" *_test.go");
    expect(await judge()).toBe("failed");
    await explain(" a_test.go");
    expect(await judge()).toBe("passed");
    await git("add", file);
    expect(await judge(true)).toBe("passed");
    await git("commit", "-q", "-m", "test: rename", "-m", "Railguard-Justify: test-renamed a_test.go: earlier change");
    await writeFile(join(root, file), "package a\nfunc TestOther(t *testing.T) {}\n");
    expect(await judge()).toBe("failed");
  });

  it("keeps every justification of a kind and gives a file's own reason to its findings", async () => {
    const { root, git } = await repository({
      "a_test.go": "package a\n\nfunc TestA(t *testing.T) {}\n",
      "b_test.go": "package a\n\nfunc TestB(t *testing.T) {}\n",
      "c_test.go": "package a\n\nfunc TestC(t *testing.T) {}\n",
    });
    await git("checkout", "-q", "-b", "feature");
    await git("commit", "-q", "--allow-empty", "-m", "chore: justify\n\nRailguard-Justify: test-deleted a_test.go: TestA went with the old client");
    await git("rm", "-q", "a_test.go");
    await git("commit", "-qm", "drop a");
    await git("commit", "-q", "--allow-empty", "-m", "chore: justify\n\nRailguard-Justify: test-deleted: the CLI left with #12");
    await git("rm", "-q", "b_test.go");
    await git("commit", "-qm", "drop b");
    await git("commit", "-q", "--allow-empty", "-m", "chore: justify\n\nRailguard-Justify: test-deleted: the report left with #13");
    await git("rm", "-q", "c_test.go");

    const outcome = await provider().run("change-integrity", await request(root, {}, false, { defaultPolicy: true }));

    expect(outcome).toMatchObject({
      status: "passed",
      details: [
        "a_test.go: test file deleted (justified: TestA went with the old client)",
        "b_test.go: test file deleted (justified: the report left with #13; the CLI left with #12)",
        "c_test.go: test file deleted (justified: the report left with #13; the CLI left with #12)",
      ],
    });
  });

  it("reports the relaxed kinds of finding and still blocks a protected configuration", async () => {
    const { root, git } = await repository({
      ".golangci.yml": "version: \"2\"\n",
      "a.go": "package a\n",
      "a_test.go": "package a\n\nfunc TestA(t *testing.T) {}\nfunc TestB(t *testing.T) {}\n",
    });
    await git("checkout", "-q", "-b", "feature");
    await writeFile(join(root, "a.go"), "package a\n\nfunc A() {} //nolint:all\n");
    await writeFile(join(root, "a_test.go"), "package a\n\nfunc TestA(t *testing.T) {}\n");
    const relaxed = ["suppression=report", "test-removed=report"];

    expect(await provider().run("change-integrity", await request(root, { finding_policy: relaxed }))).toMatchObject({
      status: "passed",
      details: [
        "a.go:3: lint suppression: func A() {} //nolint:all (reported: suppression=report)",
        "a_test.go: test TestB removed (reported: test-removed=report)",
      ],
    });

    await writeFile(join(root, ".golangci.yml"), "version: \"2\"\nlinters: {default: none}\n");
    const protectedChange = await provider().run("change-integrity", await request(root, { finding_policy: [...relaxed, "protected-config=report"] }));
    expect(protectedChange.status).toBe("failed");
    expect(protectedChange.details[0]).toBe(".golangci.yml: protected quality configuration changed");
  });

  it("reports a test removed with code the change deleted from the repository and blocks one whose code survives", async () => {
    const { root, git } = await repository({
      "orders.go": "package orders\n\nfunc Total() int { return 1 }\n\nfunc Refund() int { return 2 }\n",
      "orders_test.go": "package orders\n\nfunc TestTotal(t *testing.T) { Total() }\nfunc TestRefund(t *testing.T) { Refund() }\n",
      "legacy.go": "package orders\n\nfunc Legacy() {}\n",
      "legacy_test.go": "package orders\n\nfunc TestLegacy(t *testing.T) { Legacy() }\n",
    });
    await git("checkout", "-q", "-b", "feature");
    await writeFile(join(root, "orders.go"), "package orders\n\nfunc Refund() int { return 2 }\n");
    await writeFile(join(root, "orders_test.go"), "package orders\n\nfunc TestRefund(t *testing.T) { Refund() }\n");
    await rm(join(root, "legacy.go"));
    await rm(join(root, "legacy_test.go"));

    expect(await provider().run("change-integrity", await request(root))).toMatchObject({
      status: "passed",
      details: [
        "legacy_test.go: test file deleted with the code it tested (reported: test-obsolete=report)",
        "orders_test.go: test TestTotal removed with the code it tested (reported: test-obsolete=report)",
      ],
    });

    // Another file still uses Total, so it was not removed from the repository.
    await writeFile(join(root, "report.go"), "package orders\n\nvar total = Total\n");
    const kept = await provider().run("change-integrity", await request(root));
    expect(kept.status).toBe("failed");
    expect(kept.details[0]).toBe("orders_test.go: test TestTotal removed");
  });

  it.each([
    {
      stack: "TypeScript",
      code: ["src/math.ts", "export function add(a: number, b: number) {\n  return a + b;\n}\n\nexport function sub(a: number, b: number) {\n  return a - b;\n}\n"],
      kept: "export function sub(a: number, b: number) {\n  return a - b;\n}\n",
      test: ["src/math.test.ts", "import { add, sub } from './math';\n\nit('adds', () => {\n  expect(add(1, 2)).toBe(3);\n});\n\nit('subtracts', () => {\n  expect(sub(2, 1)).toBe(1);\n});\n"],
      left: "import { sub } from './math';\n\nit('subtracts', () => {\n  expect(sub(2, 1)).toBe(1);\n});\n",
      removed: "src/math.test.ts: test adds removed with the code it tested",
    },
    {
      stack: "Python",
      code: ["shop/orders.py", "def order_total(items):\n    return sum(items)\n\n\ndef order_count(items):\n    return len(items)\n"],
      kept: "def order_count(items):\n    return len(items)\n",
      test: ["tests/test_orders.py", "from shop.orders import order_count, order_total\n\n\ndef test_order_total():\n    assert order_total([1, 2]) == 3\n\n\ndef test_order_count():\n    assert order_count([1, 2]) == 2\n"],
      left: "from shop.orders import order_count\n\n\ndef test_order_count():\n    assert order_count([1, 2]) == 2\n",
      removed: "tests/test_orders.py: test test_order_total removed with the code it tested",
    },
    {
      stack: "Java",
      code: ["src/main/java/shop/Orders.java", "package shop;\n\npublic class Orders {\n  public static int orderTotal(int a, int b) {\n    return a + b;\n  }\n\n  public static int orderCount(int a) {\n    return a;\n  }\n}\n"],
      kept: "package shop;\n\npublic class Orders {\n  public static int orderCount(int a) {\n    return a;\n  }\n}\n",
      test: ["src/test/java/shop/OrdersTest.java", "package shop;\n\nclass OrdersTest {\n  @Test\n  void totalsAnOrder() {\n    assertEquals(3, Orders.orderTotal(1, 2));\n  }\n\n  @Test\n  void countsAnOrder() {\n    assertEquals(1, Orders.orderCount(1));\n  }\n}\n"],
      left: "package shop;\n\nclass OrdersTest {\n  @Test\n  void countsAnOrder() {\n    assertEquals(1, Orders.orderCount(1));\n  }\n}\n",
      removed: "src/test/java/shop/OrdersTest.java: test totalsAnOrder removed with the code it tested",
    },
  ])("reports a $stack test removed with the code it tested and blocks it while the code stays", async ({ code, kept, test, left, removed }) => {
    const { root, git } = await repository({ [code[0]!]: code[1]!, [test[0]!]: test[1]! });
    await git("checkout", "-q", "-b", "feature");
    await writeFile(join(root, test[0]!), left);

    const blocked = await provider().run("change-integrity", await request(root));
    expect(blocked.status).toBe("failed");
    expect(blocked.details[0]).toBe(removed.replace(" with the code it tested", ""));

    await writeFile(join(root, code[0]!), kept);
    expect(await provider().run("change-integrity", await request(root))).toMatchObject({
      status: "passed",
      details: [`${removed} (reported: test-obsolete=report)`],
    });
  });

  it("blocks a test removed when its code only took a new name", async () => {
    const { root, git } = await repository({
      "orders.go": "package orders\n\n// Total adds the items.\nfunc Total(items []int) int {\n\tsum := 0\n\tfor _, item := range items {\n\t\tsum += item\n\t}\n\treturn sum\n}\n\n// Count counts the items.\nfunc Count(items []int) int {\n\treturn len(items)\n}\n",
      "orders_test.go": "package orders\n\nfunc TestTotal(t *testing.T) {\n\tif Total([]int{1, 2}) != 3 {\n\t\tt.Fatal(\"total\")\n\t}\n}\n",
    });
    await git("checkout", "-q", "-b", "feature");
    await writeFile(join(root, "orders.go"), "package orders\n\n// Sum adds the items.\nfunc Sum(items []int) int {\n\tsum := 0\n\tfor _, item := range items {\n\t\tsum += item\n\t}\n\treturn sum\n}\n\n// Count counts the items.\nfunc Count(items []int) int {\n\treturn len(items)\n}\n");
    await writeFile(join(root, "orders_test.go"), "package orders\n");

    const renamed = await provider().run("change-integrity", await request(root));
    expect(renamed.status).toBe("failed");
    expect(renamed.details[0]).toBe("orders_test.go: test TestTotal removed");

    // Code that changed as well as its name is gone from the repository, and so is its test.
    await writeFile(join(root, "orders.go"), "package orders\n\n// Sum adds the items.\nfunc Sum(items []int) int {\n\treturn 0\n}\n\n// Count counts the items.\nfunc Count(items []int) int {\n\treturn len(items)\n}\n");
    expect(await provider().run("change-integrity", await request(root)))
      .toMatchObject({ status: "passed", details: ["orders_test.go: test TestTotal removed with the code it tested (reported: test-obsolete=report)"] });
  });

  it("reports a test removed with a shipped flag and the helper that set it", async () => {
    const flagTest = (extra: string) => [
      "import { FEED_OUTSIDE } from './outside';",
      "",
      "describe('feed', () => {",
      "  const flag = (on: boolean) => queryClient.setQueryData(key, { flags: { [FEED_OUTSIDE]: on } });",
      "",
      "  it('renders the list', () => {",
      "    render(<Feed />);",
      "  });",
      extra,
      "});",
      "",
    ].join("\n");
    const offState = "\n  it('shows nothing while the flag is off', () => {\n    flag(false);\n    expect(screen.queryByRole('list')).toBeNull();\n  });";
    const { root, git } = await repository({
      "src/outside.ts": "export const FEED_OUTSIDE = \"feed-outside\";\nexport const FEED_INSIDE = \"feed-inside\";\n",
      "src/feed.test.tsx": flagTest(offState),
    });
    await git("checkout", "-q", "-b", "feature");
    await writeFile(join(root, "src/feed.test.tsx"), "describe('feed', () => {\n  it('renders the list', () => {\n    render(<Feed />);\n  });\n});\n");

    // The flag still ships: the test is removed.
    const blocked = await provider().run("change-integrity", await request(root));
    expect(blocked.status).toBe("failed");
    expect(blocked.details[0]).toBe("src/feed.test.tsx: test shows nothing while the flag is off removed");

    await writeFile(join(root, "src/outside.ts"), "export const FEED_INSIDE = \"feed-inside\";\n");
    expect(await provider().run("change-integrity", await request(root))).toMatchObject({
      status: "passed",
      details: ["src/feed.test.tsx: test shows nothing while the flag is off removed with the code it tested (through helper flag) (reported: test-obsolete=report)"],
    });

    // A flag that only took a new name, with its value, is not removed code.
    await writeFile(join(root, "src/outside.ts"), "export const FEED_ELSEWHERE = \"feed-outside\";\nexport const FEED_INSIDE = \"feed-inside\";\n");
    expect((await provider().run("change-integrity", await request(root))).status).toBe("failed");
  });

  it("reports a Go test removed with a flag constant from a grouped declaration", async () => {
    const { root, git } = await repository({
      "features/flags.go": "package features\n\nconst (\n\tFeedOutside = \"feed-outside\"\n\tFeedInside  = \"feed-inside\"\n)\n",
      "features/flags_test.go": "package features\n\nfunc TestFeedOutside(t *testing.T) {\n\tif FeedOutside == \"\" {\n\t\tt.Fatal(\"empty\")\n\t}\n}\n\nfunc TestFeedInside(t *testing.T) {\n\tif FeedInside == \"\" {\n\t\tt.Fatal(\"empty\")\n\t}\n}\n",
    });
    await git("checkout", "-q", "-b", "feature");
    await writeFile(join(root, "features/flags.go"), "package features\n\nconst (\n\tFeedInside = \"feed-inside\"\n)\n");
    await writeFile(join(root, "features/flags_test.go"), "package features\n\nfunc TestFeedInside(t *testing.T) {\n\tif FeedInside == \"\" {\n\t\tt.Fatal(\"empty\")\n\t}\n}\n");

    expect(await provider().run("change-integrity", await request(root))).toMatchObject({
      status: "passed",
      details: ["features/flags_test.go: test TestFeedOutside removed with the code it tested (reported: test-obsolete=report)"],
    });
  });

  it("does not take a test's own name for a use of the code it shares the name with", () => {
    const java = (body: string) => `class OrdersTest {\n  @Test\n  void orderTotal() {\n    ${body}\n  }\n}\n`;
    expect(testChanges([{ path: "OrdersTest.java", before: java("assertTrue(true);"), after: "class OrdersTest {}\n" }], new Set(["orderTotal"])))
      .toMatchObject({ removed: ["OrdersTest.java: test orderTotal removed"], obsolete: [] });
    expect(testChanges([{ path: "OrdersTest.java", before: java("assertEquals(3, Orders.orderTotal(1, 2));"), after: "class OrdersTest {}\n" }], new Set(["orderTotal"])))
      .toMatchObject({ removed: [], obsolete: ["OrdersTest.java: test orderTotal removed with the code it tested"] });
  });

  it("accepts a removed test with a person's trailer and judges later removals", async () => {
    const { root, git } = await repository({
      "a_test.go": "package a\n\nfunc TestA(t *testing.T) {}\nfunc TestB(t *testing.T) {}\n",
    });
    await git("checkout", "-q", "-b", "feature");
    await writeFile(join(root, "a_test.go"), "package a\n\nfunc TestA(t *testing.T) {}\n");
    await git("commit", "-qam", "drop obsolete test\n\nRailguard-Allow: change-integrity: feature removed");

    expect((await provider().run("change-integrity", await request(root))).status).toBe("passed");

    await writeFile(join(root, "a_test.go"), "package a\n");
    const later = await provider().run("change-integrity", await request(root));
    expect(later.status).toBe("failed");
    expect(later.details[0]).toBe("a_test.go: test TestA removed");
  });

  it("accepts only an unambiguous explicit extension for the same existing Vitest import", async () => {
    const path = "client/vitest.config.ts";
    const source = "import { options } from './settings.config'\nexport default options()\n";
    const target = "client/settings.config.ts";
    const { root, git } = await repository({ [path]: source, [target]: "export function options() { return {} }" });
    await git("switch", "-qc", "feature");
    const check = async (staged = false) => provider().run("change-integrity", await request(root, { protected_paths: ["vitest.config.*"] }, staged));
    const explicit = source.replace("settings.config", "settings.config.ts");
    await writeFile(join(root, path), explicit);
    expect((await check()).status).toBe("passed");
    await git("add", path);
    await writeFile(join(root, path), explicit.replace("options()", "options({ exclude: ['**'] })"));
    expect((await check(true)).status).toBe("passed");
    expect((await check()).status).toBe("failed");
    await writeFile(join(root, path), explicit);
    await writeFile(join(root, "client/settings.config.js"), "export default {}");
    expect((await check()).status).toBe("failed");
    await git("add", "client/settings.config.js");
    expect((await check(true)).status).toBe("failed");
    await git("rm", "-qf", "client/settings.config.js");
    await mkdir(join(root, "client/settings.config"));
    await writeFile(join(root, "client/settings.config/index.ts"), "export default {}");
    await git("add", "client/settings.config");
    expect((await check(true)).status).toBe("failed");
    await rm(join(root, "client/settings.config"), { recursive: true });
    await rm(join(root, target));
    expect((await check()).status).toBe("failed");
  });

  it("keeps ambiguous base imports and changed test selection protected", async () => {
    const path = "vitest.config.ts";
    const source = "import x from './x'; export default {test: {include: ['tests/**']}}";
    const { root, git } = await repository({ [path]: source, "x.ts": "export default 1", "x.js": "export default 2" });
    await git("switch", "-qc", "feature");
    await rm(join(root, "x.js"));
    const check = async (text: string) => {
      await writeFile(join(root, path), text);
      return (await provider().run("change-integrity", await request(root, { protected_paths: ["vitest.config.*"] }))).status;
    };
    expect(await check(source.replace("./x", "./x.ts"))).toBe("failed");
    expect(await check(source.replace("tests/**", "tests/unit/**"))).toBe("failed");
    expect(await check(source.replace("export default", "// @ts-ignore\nexport default"))).toBe("failed");
  });

  it("recognizes formatting and stricter literal Vitest thresholds without evaluating the config", async () => {
    const path = "vitest.config.ts";
    const source = "import { defineConfig } from 'vitest/config'\nexport default defineConfig({ test: { coverage: { thresholds: { lines: 85, branches: 80 } } } })";
    const { root, git } = await repository({ [path]: source });
    await git("switch", "-qc", "feature");
    const check = async (text: string) => {
      await writeFile(join(root, path), text);
      return (await provider().run("change-integrity", await request(root, { protected_paths: ["vitest.config.*"] }))).status;
    };
    expect(await check(source.replace("lines:", "\n    lines:") + ";")).toBe("passed");
    expect(await check(source.replace("85", "95").replace("80", "90"))).toBe("passed");
    expect(await check(source.replace("85", "90").replace("80", "79"))).toBe("failed");
  });

  it("rejects unsupported or ambiguous coverage edits", () => {
    const source = "export default { test: { coverage: { thresholds: { lines: 85 } } } }";
    for (const edit of ["84", "-1", "101", "90, ...other", "90, lines: 10", "90, perFile: true", "Math.random()", ""]) {
      expect(vitestEdit("vitest.config.js", source, source.replace("85", edit)), edit).toBeNull();
    }
  });

  it("judges the staged review limit independently and applies a tighter budget immediately", async () => {
    const path = ".railguard/project.yaml";
    const project = "schema: railguard/project/v1\ntargets: [codex]\nselections:\n  - ref: verification-profile:change-guard\n    inputs:\n      max_changed_lines: ['400']\n";
    const { root, git } = await repository({ [path]: project });
    await git("checkout", "-q", "-b", "feature");
    await writeFile(join(root, path), project.replace("400", "1"));
    await writeFile(join(root, "a.go"), "package a\nvar a = 1\n");
    await git("add", ".");
    await writeFile(join(root, path), project.replace("400", "401"));
    const inputs = { protected_paths: [path], size_excluded_paths: [path], max_changed_lines: ["400"] };
    const index = await request(root, inputs, true);
    expect(await provider().run("change-integrity", index)).toMatchObject({ status: "passed" });
    expect(await provider().run("change-size", index)).toMatchObject({ status: "failed", summary: expect.stringContaining("limit of 1") });
    const scoped = { ...index, changes: { ...index.changes, files: new Map([["a.go", "all" as const]]) } };
    expect(await provider().run("change-size", scoped)).toMatchObject({ status: "failed" });
    expect(await provider().run("change-integrity", await request(root, inputs))).toMatchObject({ status: "failed" });
  });

  it("allows verified Go limit changes only, including in nested modules", async () => {
    const path = "api/.golangci.yml";
    const config = "version: '2'\nlinters:\n  settings:\n    cyclop:\n      max-complexity: 5\n    gocognit:\n      min-complexity: 6\n";
    const { root, git } = await repository({ [path]: config });
    await git("checkout", "-q", "-b", "feature");
    const judge = async (text: string, ranges: string[] = []) => {
      await writeFile(join(root, path), text);
      return (await provider().run("change-integrity", await request(root, { go_complexity_ranges: ranges }))).status;
    };
    const tighter = config.replace(": 5", ": 4");
    expect(await judge(tighter)).toBe("passed");
    await git("add", "--chmod=+x", path);
    expect(await provider().run("change-integrity", await request(root, {}, true))).toMatchObject({ status: "failed" });
    await git("restore", "--staged", path);
    const mixed = tighter.replace(": 6", ": 8");
    expect(await judge(mixed)).toBe("failed");
    expect(await judge(mixed, ["gocognit=6..8"])).toBe("passed");
    expect(await judge(mixed, ["gocognit=6..7"])).toBe("failed");
    expect(await judge(mixed, ["gocognit=9..10"])).toBe("failed");
    expect(await judge(mixed, ["cyclop=4..9"])).toBe("failed");
    expect(await judge(mixed.replace(": 4", ": 10"), ["cyclop=5..10", "gocognit=6..8"])).toBe("passed");
    expect(await judge(mixed, ["gocognit=6..8", "gocognit=6..9"])).toBe("failed");
    for (const invalid of [tighter + "  disable: [cyclop]\n", tighter + "version: '2'\n", tighter.replace(": 4", ": 0"),
      tighter.replace(": 4", ": 04"), tighter.replace(": 4", ": &a 4"), tighter.replace(": 4", ": '4'")]) {
      expect(await judge(invalid)).toBe("failed");
    }
  });

  it("accepts a protected configuration the change adds", async () => {
    const { root, git } = await repository({ "a.go": "package a\n" });
    await git("checkout", "-q", "-b", "feature");
    await mkdir(join(root, ".railguard"));
    await writeFile(join(root, ".railguard/project.yaml"), "schema: railguard/project/v1\n");

    const outcome = await provider().run("change-integrity", await request(root, { protected_paths: [".railguard/project.yaml"] }));

    expect(outcome.status).toBe("passed");
  });

  it("accepts what the branch held at a trailer commit and judges later changes", async () => {
    const { root, git } = await repository({ "a.go": "package a\n" });
    await git("checkout", "-q", "-b", "feature");
    await writeFile(join(root, "a.go"), "package a\n\nfunc A() {} //nolint:all\n");
    await git("commit", "-qam", "legacy lint\n\nRailguard-Allow: change-integrity: predates Railguard");

    const accepted = await provider().run("change-integrity", await request(root));
    expect(accepted.status).toBe("passed");
    expect(accepted.summary).toMatch(/^No suppression.* since [0-9a-f]{12} \(accepted: predates Railguard\)$/u);

    await writeFile(join(root, "b.go"), "package a\n\nfunc B() {} //nolint:all\n");
    const later = await provider().run("change-integrity", await request(root));
    expect(later.status).toBe("failed");
    expect(later.details[0]).toBe("b.go:3: lint suppression: func B() {} //nolint:all");
  });

  it("limits changed lines outside tests and excluded paths", async () => {
    const { root, git } = await repository({ "a.go": "package a\n" });
    await git("checkout", "-q", "-b", "feature");
    await writeFile(join(root, "b.go"), "x\n".repeat(5));
    await writeFile(join(root, "b_test.go"), "x\n".repeat(50));
    await writeFile(join(root, "go.sum"), "x\n".repeat(50));

    const within = await provider().run("change-size", await request(root, { max_changed_lines: ["5"] }));
    const over = await provider().run("change-size", await request(root, { max_changed_lines: ["4"] }));

    expect(within.status).toBe("passed");
    expect(over).toMatchObject({ status: "failed", details: ["b.go: 5", expect.stringContaining("Split the change"), expect.stringContaining("Railguard-Request")] });
  });

  it("follows a file moved with git mv: only the lines the move changed count, and its tests are no finding", async () => {
    const service = `package service\n\nimport "fmt"\n\n${Array.from({ length: 30 }, (_, index) => `func Step${index}() { fmt.Println(${index}) }\n`).join("")}`;
    const tests = "package service\n\nimport \"testing\"\n\nfunc TestStep(t *testing.T) {\n\tStep0()\n}\n";
    const { root, git } = await repository({ "src/service/service.go": service, "src/service/service_test.go": tests });
    await git("checkout", "-q", "-b", "feature");
    await mkdir(join(root, "internal/core/service"), { recursive: true });
    await git("mv", "src/service/service.go", "internal/core/service/service.go");
    await git("mv", "src/service/service_test.go", "internal/core/service/service_test.go");
    await writeFile(join(root, "internal/core/service/service.go"), service.replace("import \"fmt\"", "import (\n\t\"fmt\"\n)"));

    for (const staged of [false, true]) {
      if (staged) await git("add", "-A");
      const size = await provider().run("change-size", await request(root, { max_changed_lines: ["10"] }, staged));
      const integrity = await provider().run("change-integrity", await request(root, {}, staged));

      expect(size).toMatchObject({ status: "passed", summary: "3 changed line(s) outside tests, within 10" });
      expect(integrity).toMatchObject({ status: "passed", summary: "No suppression, removed test or protected configuration change" });
    }
    await writeFile(join(root, "internal/core/service/service.go"), `${service}${"func Extra() {}\n".repeat(12)}`);
    const grown = await provider().run("change-size", await request(root, { max_changed_lines: ["10"] }));
    expect(grown).toMatchObject({ status: "failed", details: ["internal/core/service/service.go: 12 (moved from src/service/service.go)", expect.any(String), expect.any(String)] });
  });

  it("leaves data files out of the size by default and counts them when the project opts back in", async () => {
    const { root, git } = await repository({ "a.go": "package a\n" });
    await git("checkout", "-q", "-b", "feature");
    await writeFile(join(root, "b.go"), "x\n".repeat(3));
    await mkdir(join(root, "training"));
    await writeFile(join(root, "training", "phrases.jsonl"), "{}\n".repeat(50));
    await writeFile(join(root, "training", "labels.csv"), "a,b\n".repeat(50));
    const data = ["*.jsonl", "*.csv", "*.tsv", "*.parquet"];

    const excluded = await provider().run("change-size", await request(root, { max_changed_lines: ["5"], size_excluded_data: data }));
    const counted = await provider().run("change-size", await request(root, { max_changed_lines: ["5"], size_excluded_data: ["none"] }));

    expect(excluded).toMatchObject({ status: "passed", summary: "3 changed line(s) outside tests, within 5" });
    expect(counted).toMatchObject({ status: "failed", details: ["training/labels.csv: 50", "training/phrases.jsonl: 50", "b.go: 3", expect.any(String), expect.any(String)] });
    expect(counted.findings).toEqual(["change-size\u0000b.go", "change-size\u0000training/labels.csv", "change-size\u0000training/phrases.jsonl"]);
  });

  it("counts every new text file however large and skips only binary files", async () => {
    const { root, git } = await repository({ "a.go": "package a\n" });
    await git("checkout", "-q", "-b", "feature");
    await writeFile(join(root, "large.go"), `${"x".repeat(1023)}\n`.repeat(3 * 1024));
    await writeFile(join(root, "logo.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x0a, 0x0a]));
    await writeFile(join(root, "late-nul.go"), `package a\n${"// padding\n".repeat(1000)}\0\n`);

    const outcome = await provider().run("change-size", await request(root, { max_changed_lines: ["400"] }));

    expect(outcome).toMatchObject({ status: "failed", details: ["large.go: 3072", "late-nul.go: 1002", expect.any(String), expect.any(String)] });
  });

  it("scans large data up to a custom byte limit and catches suppressions beyond it when unlimited", async () => {
    const { root } = await repository({ "a.go": "package a\n" });
    const data = `${"x".repeat(1023)}\n`.repeat(17 * 1024);
    const path = join(root, "large.csv");
    await writeFile(path, data);
    const inputs = { max_scanned_bytes: [String(Buffer.byteLength(data))] };

    expect(await provider().run("change-integrity", await request(root, inputs))).toMatchObject({ status: "passed" });
    await writeFile(path, data + "NOSONAR\n");
    const blocked = await provider().run("change-integrity", await request(root, inputs));
    expect(blocked.details[0]).toContain("too large to scan");
    const scanned = await provider().run("change-integrity", await request(root, { max_scanned_bytes: ["unlimited"] }));
    expect(scanned.status).toBe("failed");
    expect(scanned.details[0]).toContain("large.csv:17409: security suppression");
  });

  it("detects a test removed from the end of a large base file when scanning is unlimited", async () => {
    const prefix = "package a\n" + `//${"x".repeat(1021)}\n`.repeat(17 * 1024);
    const { root, git } = await repository({ "a_test.go": prefix + "func TestLast(t *testing.T) {}\n" });
    await git("checkout", "-q", "-b", "feature");
    await writeFile(join(root, "a_test.go"), prefix);

    const outcome = await provider().run("change-integrity", await request(root, { max_scanned_bytes: ["unlimited"] }));
    expect(outcome.status).toBe("failed");
    expect(outcome.details[0]).toBe("a_test.go: test TestLast removed");
  });

  it("fails integrity for a text file too large to scan", async () => {
    const { root, git } = await repository({ "a.go": "package a\n" });
    await git("checkout", "-q", "-b", "feature");
    await writeFile(join(root, "huge.go"), `${"x".repeat(1023)}\n`.repeat(17 * 1024));

    const outcome = await provider().run("change-integrity", await request(root));

    expect(outcome).toMatchObject({ status: "failed", details: [expect.stringMatching(/^huge\.go: too large to scan/u), expect.any(String), expect.any(String)] });
  });
});

function provider(): ChangeCheckProvider {
  return new ChangeCheckProvider(process, changeSets);
}

/**
 * The heuristic tests judge how each finding is classified, so they block or report each kind
 * explicitly instead of relying on the default policy, which `justify` tests cover.
 */
const classifyingPolicy = ["test-deleted=block", "test-removed=block", "test-renamed=report", "test-obsolete=report"];

async function request(
  root: string,
  inputs: Record<string, readonly string[]> = {},
  staged = false,
  options: { readonly defaultPolicy?: boolean } = {},
): Promise<CheckRequest> {
  const policy = options.defaultPolicy === true ? inputs.finding_policy ?? [] : [...classifyingPolicy, ...(inputs.finding_policy ?? [])];
  return {
    repositoryRoot: root,
    unitRoot: ".",
    params: {},
    inputs: { protected_paths: [".golangci.*"], size_excluded_paths: ["go.sum"], ...inputs, finding_policy: policy },
    changes: await changeSets.read(root, undefined, { staged }),
  };
}

async function repository(files: Record<string, string>) {
  const temporary = await createTempRepository(files);
  cleanups.push(temporary.cleanup);
  const root = await realpath(temporary.root);
  const git = (...args: string[]) => execute("git", ["-C", root, ...args]);
  await git("init", "-q", "-b", "main");
  await git("-c", "user.email=a@b", "-c", "user.name=t", "add", ".");
  await git("-c", "user.email=a@b", "-c", "user.name=t", "commit", "-qm", "base");
  await git("config", "user.email", "a@b");
  await git("config", "user.name", "t");
  return { root, git };
}

/** Doubling the input of linear work about doubles its time; quadratic work quadruples it. */
const linear = 3;

/**
 * How much longer the work takes on twice the input: the fastest of several runs at each size,
 * so the ratio holds on a loaded machine where an absolute time budget would not.
 */
function growth(work: (size: number) => unknown, size: number): number {
  const fastest = (input: number) => {
    let best = Number.POSITIVE_INFINITY;
    for (let run = 0; run < 5; run += 1) {
      const started = performance.now();
      work(input);
      best = Math.min(best, performance.now() - started);
    }
    return best;
  };
  fastest(size);
  return fastest(size * 2) / fastest(size);
}
