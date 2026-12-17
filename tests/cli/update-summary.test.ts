import { describe, expect, it } from "vitest";
import { updateSummary } from "../../src/cli/engine-updates.js";

const changes = (older: string, newer: string) =>
  `Changes: https://github.com/rendis/agent-railguard/compare/v${older}...v${newer}\n`;

describe("update summary", () => {
  it("names the versions an applied update moved between, with what changed", () => {
    expect(updateSummary("apply", true, "0.1.39", "0.1.40", "0.1.40"))
      .toBe(`\nRailguard updated from 0.1.39 to 0.1.40.\n${changes("0.1.39", "0.1.40")}`);
    expect(updateSummary("apply", true, "0.1.40", "0.1.38", "0.1.38"))
      .toBe(`\nRailguard moved back from 0.1.40 to 0.1.38.\n${changes("0.1.38", "0.1.40")}`);
    expect(updateSummary("apply", true, "0.1.40", "0.1.40", "0.1.40")).toBe("\nRailguard 0.1.40 re-applied.\n");
  });

  it("reports the version the repository still pins when the update did not take", () => {
    expect(updateSummary("apply", false, "0.1.39", "0.1.40", "0.1.39"))
      .toBe("\nRailguard was not updated: this repository pins 0.1.39.\n");
    expect(updateSummary("apply", true, "0.1.39", "0.1.40", "0.1.39"))
      .toBe("\nRailguard was not updated: this repository pins 0.1.39.\n");
  });

  it("says a plan applied nothing", () => {
    expect(updateSummary("plan", true, "0.1.39", "0.1.40", "0.1.39"))
      .toBe(`\nPlan only: this repository would move from Railguard 0.1.39 to 0.1.40; nothing was applied.\n${changes("0.1.39", "0.1.40")}`);
    expect(updateSummary("plan", true, "0.1.40", "0.1.40", "0.1.40"))
      .toBe("\nPlan only: this repository would re-apply Railguard 0.1.40; nothing was applied.\n");
  });
});
