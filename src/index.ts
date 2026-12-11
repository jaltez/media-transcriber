import { Command, CommanderError } from "commander";
import pc from "picocolors";
import { ExitCode } from "./types/index.js";
import { writeJson } from "./cli/shared.js";
import { transcribeCommand } from "./cli/commands/transcribe.js";
import { enhanceCommand } from "./cli/commands/enhance.js";
import { doctorCommand } from "./cli/commands/doctor.js";
import { modelsCommand } from "./cli/commands/models.js";
import { setupCommand } from "./cli/commands/setup.js";
import { updateCommand } from "./cli/commands/update.js";
import { configCommand } from "./cli/commands/config.js";
import { tuiCommand } from "./cli/commands/tui.js";
import { packageVersion } from "./version.js";

const program = new Command()
  .name("media-transcriber")
  .description(
    "Transcribe audio and video files to text and subtitles using AI speech-to-text (Whisper, NVIDIA Parakeet, Cohere Transcribe 2)",
  )
  .version(packageVersion)
  .addHelpText("after", `
Examples:
  $ media-transcriber transcribe recording.mp4           Transcribe a single file
  $ media-transcriber transcribe ./recordings ./output   Batch transcribe a folder
  $ media-transcriber tui                                Interactive terminal UI
  $ media-transcriber doctor                             Check readiness
  $ media-transcriber models scan                        Find model files on this machine
  $ media-transcriber setup                              Guided setup
  $ media-transcriber update                             Update media-transcriber
  $ media-transcriber config set transcribe.backend transcribe-cpp   Save a default

Run 'media-transcriber transcribe --help' for all transcription flags.
`);

// Register subcommands
program.addCommand(transcribeCommand, { isDefault: true });
program.addCommand(doctorCommand);
program.addCommand(modelsCommand);
program.addCommand(enhanceCommand);
program.addCommand(setupCommand);
program.addCommand(updateCommand);
program.addCommand(configCommand);
program.addCommand(tuiCommand);

function applyExitOverrides(command: Command, suppressErr: boolean): void {
  command.exitOverride();
  if (suppressErr) {
    command.configureOutput({ writeErr: () => {} });
  }
  for (const sub of command.commands) {
    applyExitOverrides(sub, suppressErr);
  }
}

const jsonMode = process.argv.includes("--json");
applyExitOverrides(program, jsonMode);

// Bare `media-transcriber` opens the TUI on a capable interactive terminal;
// otherwise it prints the help (plus a runtime note when the terminal could
// have shown the UI but the runtime cannot run it).
async function main(): Promise<void> {
  if (process.argv.length > 2) {
    await program.parseAsync();
    return;
  }
  const interactive = process.stdin.isTTY === true && process.stdout.isTTY === true;
  if (!interactive) return program.help();
  const { tuiRuntimeAvailable, TUI_RUNTIME_NOTE } = await import("./tui/index.js");
  if (!tuiRuntimeAvailable()) {
    console.log(program.helpInformation());
    console.log("");
    console.log(TUI_RUNTIME_NOTE);
    return;
  }
  const { runTui } = await import("./tui/index.js");
  process.exit(await runTui());
}
main().catch(async (err: unknown) => {
  if (err instanceof CommanderError) {
    if (err.exitCode === 0 || err.code === "commander.helpDisplayed" || err.code === "commander.version") {
      process.exitCode = 0;
      return;
    }
    if (jsonMode) {
      const message = err.code === "commander.help"
        ? "Missing subcommand or invalid usage. Run with --help for usage."
        : err.message.replace(/^error:\s*/i, "");
      await writeJson({ error: "config_error", message });
      process.exitCode = ExitCode.CONFIG_ERROR;
      return;
    }
    process.exitCode = err.exitCode;
    return;
  }
  if (err instanceof Error && err.name === "ExitPromptError") {
    console.error("");
    process.exitCode = 130;
    return;
  }
  const message = err instanceof Error ? err.message : String(err);
  if (jsonMode) {
    await writeJson({ error: "general_error", message });
  } else {
    console.error(pc.red(`Error: ${message}`));
  }
  process.exitCode = ExitCode.GENERAL_ERROR;
});
