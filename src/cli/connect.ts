import { NodeProcessRunner, withoutGitRepository } from "../adapters/platform/process/node-process-runner.js";
import { HookConnections, NotACheckoutError, type HookConnection } from "../adapters/platform/git/hook-connection.js";
import { CommandInputError } from "./command-runner.js";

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
  return connection.kind === "unavailable" ? 4 : 0;
}

function described(connection: HookConnection): string {
  switch (connection.kind) {
    case "disconnected": return "disconnected.";
    case "connected": return `checked on ${connection.events.join(" and ")} by the Railguard of ${connection.directory}.`;
    case "own": return "already checked by its own Railguard.";
    case "unavailable": return `NOT connected, ${connection.reason}`;
  }
}
