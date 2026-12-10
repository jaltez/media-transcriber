import { Command } from "commander";
import pc from "picocolors";
import { ExitCode } from "../../types/index.js";
import { CATALOG_MODEL_IDS, catalogModel } from "../../models/catalog.js";
import { scanModels, type FoundModel, type ScanResult } from "../../models/scan.js";
import { copyModelToCache, deleteModelPointer, locateModel, MODEL_PATH_ENV, modelPointersFile, readModelPointers, saveModelPointer } from "../../models/resolve.js";
import { formatBytes } from "../../tui/pure/queue.js";

interface ScanOptions {
  deep?: boolean;
  path?: string[];
  verify?: boolean;
  json?: boolean;
}

/** Plain-text table: every column as wide as its longest cell. */
function table(rows: string[][]): string {
  const widths = rows[0]!.map((_, column) => Math.max(...rows.map((row) => row[column]!.length)));
  return rows
    .map((row) => row.map((cell, column) => cell.padEnd(widths[column]!)).join("  "))
    .join("\n");
}

function foundStatus(found: FoundModel): string {
  if (found.verification === "mismatch") return "HASH MISMATCH";
  if (found.verification === "verified") return "verified";
  return found.artifact ? "size matches official" : "unverified size";
}

function printScan(scan: ScanResult): void {
  const catalogOrder = (id: string) => CATALOG_MODEL_IDS.indexOf(id);
  const found = [...scan.models].sort(
    (a, b) => catalogOrder(a.model.id) - catalogOrder(b.model.id) || a.path.localeCompare(b.path),
  );

  console.log(pc.bold("\nModel files media-transcriber can use"));
  const rows: string[][] = found.map((model) => [
    `  ✓ ${model.model.id}`,
    model.quant,
    formatBytes(model.bytes),
    foundStatus(model),
    model.source,
    model.path,
  ]);
  for (const id of CATALOG_MODEL_IDS.filter((id) => !found.some((model) => model.model.id === id))) {
    const model = catalogModel(id)!;
    const artifact = model.artifacts.find((candidate) => candidate.quant === model.defaultQuant)!;
    rows.push([`  · ${id}`, "", "", `downloads on first use (${formatBytes(artifact.bytes)})`, "", ""]);
  }
  console.log(table(rows));
  const inOwnCache = new Set(found.filter((model) => model.source === "own cache").map((model) => model.model.id));
  if (found.some((model) => !inOwnCache.has(model.model.id))) {
    console.log(
      pc.gray("  'models copy <model>' brings a file into this app's cache, so runs load it from this filesystem."),
    );
  }

  console.log(pc.bold("\nOther speech-model files on this machine (not used by media-transcriber)"));
  if (scan.others.length === 0) {
    console.log("  none found");
  } else {
    const others = [...scan.others].sort((a, b) => a.label.localeCompare(b.label));
    console.log(
      table(
        others.map((other) => [
          `  ${other.complete ? " " : "…"} ${other.label}`,
          other.format,
          formatBytes(other.bytes),
          other.complete ? "" : "download in progress",
          other.location,
          other.path,
        ]),
      ),
    );
  }
  console.log("");
}

const scanCommand = new Command("scan")
  .description("List the model files on this machine: the ones media-transcriber can use, then other speech-model files")
  .option("--deep", "Also crawl the home folder and the Windows profiles visible from WSL (slow; use --path to limit it)")
  .option("--path <dir>", "Crawl this directory instead of the default deep roots (repeatable)", (value: string, previous: string[]) => [...previous, value], [])
  .option("--verify", "Hash every candidate and compare it with the official file")
  .option("--json", "Machine-readable JSON output")
  .action(async (opts: ScanOptions) => {
    if (opts.deep && !opts.json) {
      console.error(pc.gray("Deep scan: crawling folders, this can take minutes…"));
    }
    const scan = await scanModels({ deep: opts.deep === true, paths: opts.path, verify: opts.verify === true });

    if (opts.json) {
      const pointers = await readModelPointers();
      console.log(
        JSON.stringify(
          {
            models: scan.models.map((found) => ({
              model: found.model.id,
              name: found.model.displayName,
              quant: found.quant,
              bytes: found.bytes,
              path: found.path,
              source: found.source,
              official: Boolean(found.artifact),
              verification: found.verification ?? "not-checked",
              saved: pointers[found.model.id] === found.path,
            })),
            others: scan.others,
            pointers,
          },
          null,
          2,
        ),
      );
      return;
    }
    printScan(scan);
  });

const useCommand = new Command("use")
  .description("Always take a model from a file that already exists, instead of searching or downloading")
  .argument("<model>", `Model to point at the file: ${CATALOG_MODEL_IDS.join(", ")}`)
  .argument("<file>", "GGUF model file")
  .option("--json", "Machine-readable JSON output")
  .action(async (modelId: string, file: string, opts: { json?: boolean }) => {
    const located = await locateModel(modelId, { explicitPath: file }).catch((error: unknown) => {
      console.error(pc.red(error instanceof Error ? error.message : String(error)));
      process.exit(ExitCode.CONFIG_ERROR);
    });
    await saveModelPointer(modelId, located.path);

    if (opts.json === true) {
      console.log(JSON.stringify({ model: modelId, path: located.path, quant: located.quant }));
      return;
    }
    console.log(`${pc.green("✓")} ${modelId} now uses ${located.path} (${located.quant})`);
    console.log(pc.gray(`Saved in ${modelPointersFile()}`));
  });

const copyCommand = new Command("copy")
  .description("Copy a model's file into this app's cache, so runs load it from this filesystem instead of the one it lies on")
  .argument("<model>", `Model to copy: ${CATALOG_MODEL_IDS.join(", ")}`)
  .argument("[file]", "The file to copy; defaults to the file a run would use")
  .option("--json", "Machine-readable JSON output")
  .action(async (modelId: string, file: string | undefined, opts: { json?: boolean }) => {
    const copied = await copyModelToCache(modelId, { source: file }).catch((error: unknown) => {
      console.error(pc.red(error instanceof Error ? error.message : String(error)));
      process.exit(ExitCode.GENERAL_ERROR);
    });

    if (opts.json === true) {
      console.log(JSON.stringify({
        model: copied.model.id,
        path: copied.path,
        quant: copied.quant,
        copied: copied.copied,
        ...(copied.from ? { from: copied.from } : {}),
        ...(copied.movedPointer ? { movedPointer: copied.movedPointer } : {}),
      }));
      return;
    }
    console.log(
      `${pc.green("✓")} ${modelId} ${copied.copied ? "copied to" : "is already in this app's cache:"} ${copied.path} (${copied.quant})`,
    );
    if (copied.movedPointer) {
      console.log(pc.gray("The path saved with 'models use' now points at this copy."));
    }
  });

const forgetCommand = new Command("forget")
  .description("Remove the saved path of a model, so it searches and downloads again")
  .argument("<model>", `Model to forget: ${CATALOG_MODEL_IDS.join(", ")}`)
  .option("--json", "Machine-readable JSON output")
  .action(async (modelId: string, opts: { json?: boolean }) => {
    const forgotten = await deleteModelPointer(modelId);
    if (opts.json === true) {
      console.log(JSON.stringify({ model: modelId, forgotten }));
      return;
    }
    console.log(forgotten
      ? `${pc.green("✓")} ${modelId} searches and downloads again`
      : `No saved path for ${modelId}`);
  });

export const modelsCommand = new Command("models")
  .description("Find model files on this machine and point media-transcriber at them")
  .addCommand(scanCommand)
  .addCommand(useCommand)
  .addCommand(copyCommand)
  .addCommand(forgetCommand)
  .addHelpText("after", `
A run with the transcribe-cpp backend takes its model file from, in order:
--model-path or ${MODEL_PATH_ENV}, the path saved with 'models use', a copy
found in the known model locations (run 'models scan' to see them), and finally
a download. Files are used where they lie; nothing is copied unless asked.

Examples:
  $ media-transcriber models scan                      List usable model files and other speech models
  $ media-transcriber models scan --verify             Also check each file's SHA-256
  $ media-transcriber models scan --deep --path /mnt/s Crawl one folder for model files
  $ media-transcriber models use parakeet-ultra ~/models/parakeet-ultra-Q8_0.gguf
  $ media-transcriber models copy cohere-transcribe-2.0    Bring its file into this app's cache
  $ media-transcriber models forget parakeet-ultra     Remove a saved path again
`);
