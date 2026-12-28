import { resolve } from "node:path";
import { CommanderError } from "commander";
import { engineVersion } from "./application/engine-release.js";
import { followConfiguration } from "./cli/connect.js";
import { engineVersions } from "./cli/engine-versions.js";
import { sourceFrom } from "./cli/options.js";
import { createProgram } from "./cli/program.js";
import { surroundingsOf } from "./cli/surroundings.js";
import { createInteractionRuntime } from "./interaction/interaction-session.js";
import { errorMessage } from "./shared/error-message.js";
import { clackUi } from "./tui/clack-ui.js";
import { runWizard } from "./tui/wizard.js";

const program = createProgram(() => openWizard(true));
program.action(() => openWizard(false));

async function openWizard(repositories: boolean): Promise<void> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    process.stderr.write(
      "railguard requires a subcommand when stdin/stdout are not TTYs. Run railguard --help.\n",
    );
    process.exitCode = 2;
    return;
  }
  const root = resolve(String(program.opts().cwd ?? process.cwd()));
  const sourcePath = sourceFrom(program.opts());
  const runtime = await createInteractionRuntime({
    ...(sourcePath === undefined ? {} : { sourcePath }),
  });
  try {
    await runWizard(runtime.session, root, clackUi(), engineVersion, {
      engines: engineVersions(root), surroundings: () => surroundingsOf(root), repositories,
      connect: async (governs) => {
        const connections = await followConfiguration(root, governs);
        process.exitCode = connections.failed.length > 0 ? 4 : 0;
        return connections;
      },
    });
  } finally {
    await runtime.dispose();
  }
}

try {
  await program.parseAsync(process.argv);
} catch (error) {
  if (error instanceof CommanderError) {
    if (error.code === "commander.helpDisplayed" || error.code === "commander.version") {
      process.exitCode = 0;
    } else {
      // Commander reports every usage error with 1; the contract reserves 2 for invalid input.
      process.exitCode = 2;
    }
  } else {
    process.stderr.write(`${errorMessage(error)}\n`);
    process.exitCode = 70;
  }
}
