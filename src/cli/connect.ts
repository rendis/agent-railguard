import { realpath, stat } from "node:fs/promises";
import { join } from "node:path";
import { findRepositoriesBelow } from "../adapters/platform/git/repositories-below.js";
import { NodeProcessRunner, withoutGitRepository } from "../adapters/platform/process/node-process-runner.js";
import { HookConnections, NotACheckoutError, type HookConnection } from "../adapters/platform/git/hook-connection.js";
import { sharingDirectory } from "../adapters/platform/state/project-state-store.js";
import { createDefaultApplication } from "../application/composition-root.js";
import { errorMessage } from "../shared/error-message.js";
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
    process.stdout.write(`${path}: NOT ${off ? "disconnected" : "connected"}, ${errorMessage(error)}\n`);
    return 4;
  }
  const found = connection.kind === "connected" ? await coverage(path, connection.directory) : nothing;
  process.stdout.write(`${path}: ${described(connection, found.events)}\n`);
  for (const gap of [...found.blocked, ...found.unchecked]) process.stdout.write(`  ${gap}\n`);
  return isChecked(connection, found.events) || connection.kind === "disconnected" ? 0 : 4;
}

export interface ConnectionsBelow {
  /** One line for each repository, then what stops all of them. */
  readonly lines: readonly string[];
  readonly complete: boolean;
  /** The lines of those that should be connected and are not, whatever the configuration says. */
  readonly failed: readonly string[];
}

/**
 * What a change that was applied does to the checkout it configures, or configured: unlike a file that is
 * missing, it lets go of one that nothing checks any more.
 */
async function follow(connections: HookConnections, root: string): Promise<HookConnection> {
  const own = await isConfigured(root);
  if (!own && await sharingDirectory(root) === null) return await connections.disconnect(root);
  const connection = await connections.connect(root);
  if (own && connection.kind === "off") await connections.disconnect(root);
  return connection;
}

/**
 * The same for a repository below the folder that changed. One with its own configuration decides for
 * itself, and one that is not connected joins only when that folder is what governs it now.
 */
async function followBelow(connections: HookConnections, root: string, folder: string): Promise<HookConnection | string | null> {
  if (await isConfigured(root)) {
    return await connections.runsItsOwn(root) ? { kind: "own" } : "has its own Railguard, which is not connected. Run railguard connect for it.";
  }
  const governs = (await sharingDirectory(root))?.path === folder;
  return governs || await connections.isConnected(root) ? await follow(connections, root) : null;
}

/** Connects every repository checked out below a folder, lets go of them, or makes them follow a change. */
export async function connectBelow(folder: string, how: "connect" | "off" | "follow"): Promise<ConnectionsBelow> {
  const off = how === "off";
  const runner = new NodeProcessRunner(() => withoutGitRepository(process.env));
  const connections = new HookConnections(runner);
  const lines: string[] = [];
  const failed: string[] = [];
  const stopped = new Set<string>();
  let complete = true;
  const here = await realpath(folder);
  const { paths, unreadable } = await findRepositoriesBelow(runner, folder);
  for (const path of paths) {
    const root = join(folder, path);
    if (off && await isConfigured(root)) continue;
    try {
      const connection = await (off ? connections.disconnect(root) : how === "follow" ? followBelow(connections, root, here) : connections.connect(root));
      if (connection === null) continue;
      if (typeof connection === "string") {
        lines.push(`${path}: ${connection}`);
        continue;
      }
      const found = connection.kind === "connected" ? await coverage(root, connection.directory) : nothing;
      if (!off && connection.kind !== "disconnected" && !isChecked(connection, found.events)) complete = false;
      lines.push(`${path}: ${described(connection, found.events, here)}`);
      if (connection.kind === "unavailable" && connection.unsupported) failed.push(lines.at(-1)!);
      lines.push(...found.unchecked.map((gap) => `  ${gap}`));
      for (const reason of found.blocked) stopped.add(reason);
    } catch (error) {
      // One that cannot be connected must not leave the others unchecked.
      complete = false;
      lines.push(`${path}: NOT connected, ${errorMessage(error)}`);
      failed.push(lines.at(-1)!);
    }
  }
  if (!off) lines.push(...unreadable.map((path) => `WARNING: ${path} cannot be read, so a repository below it would not be checked.`));
  return { lines: [...lines, ...stopped], complete, failed };
}

/**
 * After a change of configuration, the folder's own commits follow it, and when it governs the repositories
 * below or did until now, so do they.
 */
export async function followConfiguration(folder: string, governs: boolean): Promise<Pick<ConnectionsBelow, "lines" | "failed">> {
  if (!governs) return await reconnect(folder);
  const own = await isConfigured(folder) ? await connectFolder(folder) : { ...await reconnect(folder), complete: true };
  const below = await connectBelow(folder, "follow");
  return { lines: [...(own.complete ? own.lines : own.failed), ...below.lines], failed: [...own.failed, ...below.failed] };
}

/**
 * A repository that a folder above was checking stops being checked by both once it has its own hooks, and
 * is checked by that folder again when it drops them.
 */
async function reconnect(root: string): Promise<Pick<ConnectionsBelow, "lines" | "failed">> {
  const connections = new HookConnections(new NodeProcessRunner(() => withoutGitRepository(process.env)));
  try {
    const governed = !await isConfigured(root) && await sharingDirectory(root) !== null;
    if (!governed && !await connections.isConnected(root)) return { lines: [], failed: [] };
    const connection = await follow(connections, root);
    if (connection.kind === "disconnected") return { lines: [], failed: [] };
    const { events } = connection.kind === "connected" ? await coverage(root, connection.directory) : nothing;
    return { lines: [`This repository: ${described(connection, events)}`], failed: [] };
  } catch (error) {
    if (error instanceof NotACheckoutError) return { lines: [], failed: [] };
    const line = `This repository: its hooks did not change, ${errorMessage(error)}`;
    return { lines: [line], failed: [line] };
  }
}

/** Makes the folder's own commits run its Railguard: Git does not share hooks, so a new clone has none. */
async function connectFolder(folder: string): Promise<ConnectionsBelow> {
  const connections = new HookConnections(new NodeProcessRunner(() => withoutGitRepository(process.env)));
  try {
    const connection = await connections.connect(folder);
    const { events, unchecked } = await coverage(folder, folder);
    const line = `This folder: ${described(connection, events, await realpath(folder))}`;
    if (!isChecked(connection, events)) return { lines: [line], complete: false, failed: [] };
    return {
      lines: [...(connection.kind === "connected" || unchecked.length > 0 ? [line] : []), ...unchecked.map((gap) => `  ${gap}`)],
      complete: true, failed: [],
    };
  } catch (error) {
    const lines = [`This folder: NOT connected, ${errorMessage(error)}`];
    return { lines, complete: false, failed: error instanceof NotACheckoutError ? [] : lines };
  }
}

const isConfigured = async (root: string): Promise<boolean> =>
  await stat(join(root, ".railguard", "project.yaml")).then(() => true, () => false);

/** `railguard connect` without a checkout. */
export async function runConnectBelow(folder: string, off: boolean): Promise<number> {
  const own = off || !await isConfigured(folder) ? { lines: [], complete: true } : await connectFolder(folder);
  const below = await connectBelow(folder, off ? "off" : "connect");
  const lines = [...own.lines, ...below.lines];
  const complete = own.complete && below.complete;
  process.stdout.write(`${lines.length === 0 ? `No repository is checked out below ${folder}` : lines.join("\n")}\n`);
  return complete ? 0 : 4;
}

interface Coverage {
  /** The hooks that the configuration has on. */
  readonly events: readonly string[];
  readonly blocked: readonly string[];
  readonly unchecked: readonly string[];
}

const nothing: Coverage = { events: [], blocked: [], unchecked: [] };

const isChecked = (connection: HookConnection, events: readonly string[]): boolean =>
  connection.kind === "own" || (connection.kind === "connected" && events.length > 0);

/** What the first commit would otherwise reveal, or worse, not reveal: code that no selected check reads. */
async function coverage(path: string, directory: string): Promise<Coverage> {
  const runtime = await createDefaultApplication();
  try {
    const now = await runtime.application.verificationScan(path, false);
    const blocked = now.kind === "ready" ? []
      : now.diagnostics.map(({ message, action }) => `Its commits are blocked for now. ${message} ${action ?? ""}`.trimEnd());
    const scan = now.kind === "ready" ? now : await runtime.application.verificationScan(path, false, true);
    // One that cannot be read blocks both.
    if (scan.kind === "blocked") return { events: ["pre-commit", "pre-push"], blocked, unchecked: [] };
    const { components = [] } = scan.resolution ?? {};
    const events = [...new Set(scan.catalog.components.flatMap((component) =>
      component.kind === "git-gate" && components.some(({ ref }) => ref === component.ref) ? [component.event] : []))].sort();
    // Turning a profile off is a decision, so its language is not a gap to report.
    const off = scan.desired?.state.selections.filter(({ disabled }) => disabled) ?? [];
    const checked = new Set([...components, ...off].filter(({ ref }) => ref.startsWith("verification-profile:"))
      .flatMap(({ ref }) => scan.catalog.components.find((component) => component.ref === ref)?.applies?.languages ?? []));
    const unchecked = usedLanguages(scan.assessment.projectUnits).filter((language) => !checked.has(language));
    if (unchecked.length === 0 || scan.shared === undefined) return { events, blocked, unchecked: [] };
    return { events, blocked, unchecked: [`WARNING: nothing checks its ${unchecked.join(" and ")} code. `
      + `To add those checks, run in ${directory}: railguard init --repositories ${unchecked.join(" ")} --yes`] };
  } finally {
    await runtime.dispose();
  }
}

function described(connection: HookConnection, events: readonly string[], folder?: string): string {
  const off = (directory: string) => `the configuration in ${directory} turns its Git hooks off.`;
  switch (connection.kind) {
    case "disconnected": return "disconnected.";
    case "own": return "already checked by its own Railguard.";
    case "off": return `NOT connected, ${off(connection.directory)}`;
    case "unavailable": return `NOT connected, ${connection.reason}`;
    case "connected": {
      if (events.length === 0) return `connected, but NOT checked: ${off(connection.directory)}`;
      return `checked on ${events.join(" and ")}${folder === connection.directory ? "" : ` by the Railguard of ${connection.directory}`}.`;
    }
  }
}
