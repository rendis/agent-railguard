import { join } from "node:path";
import { NodeProcessRunner, withoutGitRepository } from "../adapters/platform/process/node-process-runner.js";
import { HookConnections, NotACheckoutError, type HookConnection } from "../adapters/platform/git/hook-connection.js";
import { createDefaultApplication } from "../application/composition-root.js";
import { CommandInputError } from "./command-runner.js";
import { usedLanguages } from "./surroundings.js";

/** Connects or disconnects one checkout, says what will check its commits, and returns the exit code. */
export async function runConnect(path: string, off: boolean): Promise<number> {
  const connections = new HookConnections(new NodeProcessRunner(() => withoutGitRepository(process.env)));
  let connection: HookConnection;
  try {
    connection = off ? await connections.disconnect(path) : await connections.connect(path);
  } catch (error) {
    if (error instanceof NotACheckoutError) {
      throw new CommandInputError(error.message, "Name the root of a clone or of a linked worktree.");
    }
    throw error;
  }
  process.stdout.write(`${path}: ${described(connection)}\n`);
  if (connection.kind === "connected") for (const gap of await gaps(path, connection.directory)) process.stdout.write(`  ${gap}\n`);
  return connection.kind === "unavailable" ? 4 : 0;
}

/** What the first commit would otherwise reveal, or worse, not reveal: code that no selected check reads. */
async function gaps(path: string, directory: string): Promise<string[]> {
  const runtime = await createDefaultApplication();
  try {
    const now = await runtime.application.verificationScan(path, false);
    const blocked = now.kind === "ready" ? []
      : now.diagnostics.map(({ message, action }) => `Its commits are blocked for now. ${message} ${action ?? ""}`.trimEnd());
    const scan = now.kind === "ready" ? now : await runtime.application.verificationScan(path, false, true);
    if (scan.kind === "blocked") return blocked;
    const { components = [] } = scan.resolution ?? {};
    const checked = new Set(components.filter(({ ref }) => ref.startsWith("verification-profile:"))
      .flatMap(({ ref }) => scan.catalog.components.find((component) => component.ref === ref)?.applies?.languages ?? []));
    const unchecked = usedLanguages(scan.assessment.projectUnits).filter((language) => !checked.has(language));
    if (unchecked.length === 0 || scan.shared === undefined) return blocked;
    return [...blocked, `WARNING: nothing checks its ${unchecked.join(" and ")} code. ${scan.shared.file === join(directory, ".railguard", "project.yaml")
      ? `To add those checks, run in ${directory}: railguard init --repositories ${unchecked.join(" ")} --yes`
      : `To add those checks, edit ${scan.shared.file}`}`];
  } finally {
    await runtime.dispose();
  }
}

function described(connection: HookConnection): string {
  switch (connection.kind) {
    case "disconnected": return "disconnected.";
    case "connected": return `checked on ${connection.events.join(" and ")} by the Railguard of ${connection.directory}.`;
    case "own": return "already checked by its own Railguard.";
    case "unavailable": return `NOT connected, ${connection.reason}`;
  }
}
