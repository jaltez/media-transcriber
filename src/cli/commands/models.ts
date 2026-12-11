import { Command } from "commander";
import pc from "picocolors";
import { ExitCode } from "../../types/index.js";
import { CATALOG_MODEL_IDS, catalogModel, GGUF_QUANTS, type GgufQuant } from "../../models/catalog.js";
import { scanModels, type FoundModel, type ScanResult } from "../../models/scan.js";
import {
  copyModelToCache,
  deleteModelPointer,
  downloadCatalogModel,
  locateModel,
  MODEL_PATH_ENV,
  modelPointersFile,
  readModelPointers,
  removeCachedModel,
  saveModelPointer,
} from "../../models/resolve.js";
import { formatBytes } from "../../tui/pure/queue.js";
import { createModelTransferProgressHandler, exitWithJson, failCli } from "../shared.js";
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
  .option("--path <dir>", "Scan this directory for model files (repeatable; does not require --deep)", (value: string, previous: string[]) => [...previous, value], [])
  .option("--verify", "Hash every candidate and compare it with the official file")
  .option("--json", "Machine-readable JSON output")
  .action(async (opts: ScanOptions) => {
    const customPaths = opts.path && opts.path.length > 0 ? opts.path : undefined;
    if (!opts.json) {
      if (opts.deep) {
        console.error(pc.gray("Deep scan: crawling folders, this can take minutes…"));
      } else if (customPaths) {
        console.error(pc.gray(`Scanning ${customPaths.length} custom path(s)…`));
      }
    }
    const scan = await scanModels({ deep: opts.deep === true, paths: customPaths, verify: opts.verify === true });

    if (opts.json) {
      const pointers = await readModelPointers();
      return await exitWithJson(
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
        ExitCode.SUCCESS,
        true,
      );
    }
    printScan(scan);
  });

const useCommand = new Command("use")
  .description("Always take a model from a file that already exists, instead of searching or downloading")
  .argument("<model>", `Model to point at the file: ${CATALOG_MODEL_IDS.join(", ")}`)
  .argument("<file>", "GGUF model file")
  .option("--json", "Machine-readable JSON output")
  .action(async (modelId: string, file: string, opts: { json?: boolean }) => {
    const jsonMode = opts.json === true;
    let located;
    try {
      located = await locateModel(modelId, { explicitPath: file });
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      return await failCli(jsonMode, "config_error", message, ExitCode.CONFIG_ERROR);
    }
    await saveModelPointer(modelId, located.path);

    if (jsonMode) {
      return await exitWithJson({ model: modelId, path: located.path, quant: located.quant }, ExitCode.SUCCESS);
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
    const jsonMode = opts.json === true;
    if (!catalogModel(modelId)) {
      return await failCli(
        jsonMode,
        "config_error",
        `Unknown model '${modelId}'. Supported models: ${CATALOG_MODEL_IDS.join(", ")}`,
        ExitCode.CONFIG_ERROR,
      );
    }
    const progress = createModelTransferProgressHandler(jsonMode);
    let copied;
    try {
      copied = await copyModelToCache(modelId, { source: file, onProgress: progress.onProgress });
    } catch (error: unknown) {
      progress.finish();
      const message = error instanceof Error ? error.message : String(error);
      return await failCli(jsonMode, "general_error", message, ExitCode.GENERAL_ERROR);
    } finally {
      progress.finish();
    }

    if (jsonMode) {
      return await exitWithJson({
        model: copied.model.id,
        path: copied.path,
        quant: copied.quant,
        copied: copied.copied,
        ...(copied.from ? { from: copied.from } : {}),
        ...(copied.movedPointer ? { movedPointer: copied.movedPointer } : {}),
      }, ExitCode.SUCCESS);
    }
    console.log(
      `${pc.green("✓")} ${modelId} ${copied.copied ? "copied to" : "is already in this app's cache:"} ${copied.path} (${copied.quant})`,
    );
    if (copied.movedPointer) {
      console.log(pc.gray("The path saved with 'models use' now points at this copy."));
    }
  });

const downloadCommand = new Command("download")
  .description("Download a catalog model into media-transcriber's own cache")
  .argument("<model>", `Model to download: ${CATALOG_MODEL_IDS.join(", ")}`)
  .option("--quant <quant>", `Quantization to download (${GGUF_QUANTS.join(", ")}; default: model default)`)
  .option("--json", "Machine-readable JSON output")
  .action(async (modelId: string, opts: { quant?: string; json?: boolean }) => {
    const jsonMode = opts.json === true;
    const model = catalogModel(modelId);
    if (!model) {
      return await failCli(
        jsonMode,
        "config_error",
        `Unknown model '${modelId}'. Supported models: ${CATALOG_MODEL_IDS.join(", ")}`,
        ExitCode.CONFIG_ERROR,
      );
    }

    let quant: GgufQuant | undefined;
    if (opts.quant !== undefined) {
      const requested = opts.quant.trim().toLowerCase();
      const matched = GGUF_QUANTS.find((candidate) => candidate.toLowerCase() === requested);
      if (!matched || !model.artifacts.some((artifact) => artifact.quant === matched)) {
        const available = model.artifacts.map((artifact) => artifact.quant).join(", ");
        return await failCli(
          jsonMode,
          "config_error",
          `Quantization '${opts.quant}' is not available for '${model.id}'. Available: ${available}`,
          ExitCode.CONFIG_ERROR,
        );
      }
      quant = matched;
    }

    const progress = createModelTransferProgressHandler(jsonMode);
    let resolved;
    try {
      resolved = await downloadCatalogModel(model.id, { quant, onProgress: progress.onProgress });
    } catch (error: unknown) {
      progress.finish();
      const message = error instanceof Error ? error.message : String(error);
      return await failCli(jsonMode, "general_error", message, ExitCode.GENERAL_ERROR);
    } finally {
      progress.finish();
    }

    if (jsonMode) {
      return await exitWithJson({
        model: resolved.model.id,
        quant: resolved.quant,
        path: resolved.path,
        bytes: resolved.bytes,
        source: resolved.source,
        status: resolved.status,
      }, ExitCode.SUCCESS);
    }
    const verb = resolved.source === "own cache" ? "is already cached at" : "downloaded to";
    console.log(
      `${pc.green("✓")} ${resolved.model.id} (${resolved.quant}, ${formatBytes(resolved.bytes)}) ${verb} ${resolved.path}`,
    );
  });

const removeCommand = new Command("remove")
  .description("Remove cached files for a model from media-transcriber's own cache")
  .argument("<model>", `Model to remove: ${CATALOG_MODEL_IDS.join(", ")}`)
  .option("--json", "Machine-readable JSON output")
  .action(async (modelId: string, opts: { json?: boolean }) => {
    const jsonMode = opts.json === true;
    if (!catalogModel(modelId)) {
      return await failCli(
        jsonMode,
        "config_error",
        `Unknown model '${modelId}'. Supported models: ${CATALOG_MODEL_IDS.join(", ")}`,
        ExitCode.CONFIG_ERROR,
      );
    }

    let result;
    try {
      result = await removeCachedModel(modelId);
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      return await failCli(jsonMode, "general_error", message, ExitCode.GENERAL_ERROR);
    }

    if (jsonMode) {
      return await exitWithJson(result, ExitCode.SUCCESS);
    }
    if (result.removed.length === 0 && !result.pointerCleared) {
      console.log(`No cached files found for ${modelId}.`);
      return;
    }
    if (result.removed.length > 0) {
      console.log(
        `${pc.green("✓")} Removed ${result.removed.length} cached file(s) for ${modelId} (freed ${formatBytes(result.bytesFreed)})`,
      );
      for (const path of result.removed) {
        console.log(pc.gray(`  ${path}`));
      }
    }
    if (result.pointerCleared) {
      console.log(pc.gray(`Cleared saved model path for ${modelId}.`));
    }
  });

const forgetCommand = new Command("forget")
  .description("Remove the saved path of a model, so it searches and downloads again")
  .argument("<model>", `Model to forget: ${CATALOG_MODEL_IDS.join(", ")}`)
  .option("--json", "Machine-readable JSON output")
  .action(async (modelId: string, opts: { json?: boolean }) => {
    const jsonMode = opts.json === true;
    const pointers = await readModelPointers();
    if (!catalogModel(modelId) && !(modelId in pointers)) {
      return await failCli(
        jsonMode,
        "config_error",
        `Unknown model '${modelId}'. Supported models: ${CATALOG_MODEL_IDS.join(", ")}`,
        ExitCode.CONFIG_ERROR,
      );
    }
    let forgotten: boolean;
    try {
      forgotten = await deleteModelPointer(modelId);
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      return await failCli(jsonMode, "general_error", message, ExitCode.GENERAL_ERROR);
    }
    if (jsonMode) {
      return await exitWithJson({ model: modelId, forgotten }, ExitCode.SUCCESS);
    }
    console.log(forgotten
      ? `${pc.green("✓")} ${modelId} searches and downloads again`
      : `No saved path for ${modelId}`);
  });

export const modelsCommand = new Command("models")
  .description("Find, download, copy, or remove model files on this machine")
  .addCommand(scanCommand)
  .addCommand(downloadCommand)
  .addCommand(useCommand)
  .addCommand(copyCommand)
  .addCommand(removeCommand)
  .addCommand(forgetCommand)
  .addHelpText("after", `
A run with the transcribe-cpp backend takes its model file from, in order:
--model-path or ${MODEL_PATH_ENV}, the path saved with 'models use', a copy
found in the known model locations (run 'models scan' to see them), and finally
a download. Files are used where they lie; nothing is copied unless asked.

Examples:
  $ media-transcriber models scan                      List usable model files and other speech models
  $ media-transcriber models scan --verify             Also check each file's SHA-256
  $ media-transcriber models scan --path /mnt/s        Scan one folder for model files
  $ media-transcriber models download parakeet-ultra   Pre-download a model into this app's cache
  $ media-transcriber models use parakeet-ultra ~/models/parakeet-ultra-Q8_0.gguf
  $ media-transcriber models copy cohere-transcribe-2.0    Bring its file into this app's cache
  $ media-transcriber models remove parakeet-ultra     Delete cached files for a model
  $ media-transcriber models forget parakeet-ultra     Remove a saved path again
`);
