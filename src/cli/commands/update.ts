import { Command } from "commander";
import { execa } from "execa";
import pc from "picocolors";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { packageVersion } from "../../version.js";
import { ExitCode } from "../../types/index.js";
import { exitWithJson } from "../shared.js";

const PACKAGE_NAME = "media-transcriber";
const REGISTRY_URL = `https://registry.npmjs.org/${PACKAGE_NAME}/latest`;

export type InstallContext = "npx" | "npm-global" | "git" | "unknown";

/**
 * Compare two dotted version strings. Returns > 0 when a is newer, < 0 when
 * b is newer, 0 when equal. Non-numeric parts fall back to 0, which is fine
 * for dist-tags: npm's `latest` always points at a stable release.
 */
export function compareSemver(a: string, b: string): number {
  const pa = a.replace(/^[v=]/, "").split(".");
  const pb = b.replace(/^[v=]/, "").split(".");
  const length = Math.max(pa.length, pb.length);
  for (let i = 0; i < length; i++) {
    const na = Number.parseInt(pa[i] ?? "0", 10) || 0;
    const nb = Number.parseInt(pb[i] ?? "0", 10) || 0;
    if (na !== nb) return na - nb;
  }
  return 0;
}

function segmentsOf(filePath: string): string[] {
  return filePath.split(/[\\/]/).filter(Boolean);
}

/**
 * Classify how this copy of media-transcriber was installed, from the path
 * of the executing dist/index.js. `gitRootPresent` reports whether a
 * directory contains a `.git` entry (injected so this stays testable).
 */
export function detectInstallContext(
  execPath: string,
  npmGlobalRoot: string | null,
  gitRootPresent: (dir: string) => boolean,
): InstallContext {
  if (segmentsOf(execPath).includes("_npx")) {
    return "npx";
  }

  if (npmGlobalRoot && isAbsolute(npmGlobalRoot)) {
    const rel = relative(resolve(npmGlobalRoot), resolve(execPath));
    if (rel && !rel.startsWith("..") && !isAbsolute(rel)) {
      return "npm-global";
    }
  }

  let dir = dirname(resolve(execPath));
  while (true) {
    if (gitRootPresent(dir)) {
      return "git";
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  return "unknown";
}

async function fetchLatestVersion(): Promise<string | null> {
  try {
    const response = await fetch(REGISTRY_URL, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) return null;
    const payload = (await response.json()) as { version?: string };
    return typeof payload.version === "string" ? payload.version : null;
  } catch {
    return null;
  }
}

async function getNpmGlobalRoot(): Promise<string | null> {
  try {
    const result = await execa("npm", ["root", "-g"], {
      timeout: 15_000,
      reject: false,
      shell: process.platform === "win32",
    });
    const root = result.stdout.trim();
    return result.exitCode === 0 && root ? root : null;
  } catch {
    return null;
  }
}

function hasGitEntry(dir: string): boolean {
  return existsSync(join(dir, ".git"));
}

function printManualCommands(): void {
  console.log(pc.gray("Update manually with one of:"));
  console.log(pc.gray(`  npm install -g ${PACKAGE_NAME}@latest`));
  console.log(pc.gray(`  npx ${PACKAGE_NAME}@latest`));
}

export const updateCommand = new Command("update")
  .description("Update media-transcriber to the latest published version")
  .option("--check", "Only check for a new version without installing")
  .option("-y, --yes", "Skip the confirmation prompt")
  .option("--json", "Machine-readable JSON output")
  .addHelpText("after", `
Examples:
  $ media-transcriber update            Install the latest version
  $ media-transcriber update --check    Only report whether a new version exists
`)
  .action(async (opts: { check?: boolean; yes?: boolean; json?: boolean }) => {
    const jsonMode = opts.json === true;
    if (!jsonMode) {
      console.log(pc.bold(`\nmedia-transcriber update (current: v${packageVersion})\n`));
    }

    interface UpdateReport {
      current: string;
      latest: string;
      status: "up-to-date" | "newer" | "available" | "manual" | "installed" | "error";
      context: InstallContext;
      message?: string;
    }

    const manualLines = (): string[] => [
      "Update manually with one of:",
      `  npm install -g ${PACKAGE_NAME}@latest`,
      `  npx ${PACKAGE_NAME}@latest`,
    ];

    const finish = async (report: UpdateReport, code: number): Promise<never> => {
      if (jsonMode) {
        await exitWithJson({
          current: report.current,
          latest: report.latest,
          status: report.status,
          context: report.context,
          ...(report.message ? { message: report.message } : {}),
        }, code);
      }

      const manual = (): void => printManualCommands();
      switch (report.status) {
        case "error":
          console.error(pc.red(report.message ?? "Could not reach the npm registry to check the latest version."));
          manual();
          console.error("");
          break;
        case "up-to-date":
          console.log(pc.green(`Already up to date (v${report.current} is the latest published version).\n`));
          break;
        case "newer":
          console.log(pc.green(`You are running v${report.current}, which is newer than the latest published version (v${report.latest}).\n`));
          break;
        case "available":
          console.log(`Update available: v${report.current} → v${pc.green(report.latest)}`);
          console.log("");
          console.log(pc.gray("Run 'media-transcriber update' to install it."));
          console.log("");
          break;
        case "manual": {
          const lines = (report.message ?? "").split("\n");
          for (const line of lines) {
            const gray = line.startsWith("  ") || line.startsWith("Use '") || line === "Update manually with one of:";
            if (gray) console.log(pc.gray(line));
            else console.log(pc.yellow(line));
          }
          console.log("");
          break;
        }
        case "installed":
          console.log(pc.green(`\nUpdated to ${PACKAGE_NAME}@${report.latest}.`));
          console.log(pc.gray("If the version did not change yet, restart your terminal so PATH resolves the new install.\n"));
          break;
      }
      process.exit(code);
    };

    const latest = await fetchLatestVersion();
    if (!latest) {
      return await finish({
        current: packageVersion,
        latest: "",
        status: "error",
        context: "unknown",
        message: "Could not reach the npm registry to check the latest version.",
      }, ExitCode.GENERAL_ERROR);
    }

    const execPath = fileURLToPath(import.meta.url);
    const context = detectInstallContext(execPath, await getNpmGlobalRoot(), hasGitEntry);

    const comparison = compareSemver(latest!, packageVersion);
    if (comparison === 0) {
      return await finish({ current: packageVersion, latest: latest!, status: "up-to-date", context }, ExitCode.SUCCESS);
    }
    if (comparison < 0) {
      return await finish({ current: packageVersion, latest: latest!, status: "newer", context }, ExitCode.SUCCESS);
    }

    if (opts.check) {
      return await finish({ current: packageVersion, latest: latest!, status: "available", context }, ExitCode.SUCCESS);
    }

    if (context === "npx") {
      return await finish({
        current: packageVersion,
        latest: latest!,
        status: "manual",
        context,
        message: [
          "This copy was run from the npx cache, which does not update itself.",
          `Use 'npx ${PACKAGE_NAME}@latest' for a one-off run, or install globally:`,
          `  npm install -g ${PACKAGE_NAME}`,
        ].join("\n"),
      }, ExitCode.SUCCESS);
    }

    if (context === "git") {
      return await finish({
        current: packageVersion,
        latest: latest!,
        status: "manual",
        context,
        message: [
          "This copy comes from a git checkout; update it with git:",
          "  git pull && npm install && npm run build",
        ].join("\n"),
      }, ExitCode.SUCCESS);
    }

    if (context === "unknown") {
      return await finish({
        current: packageVersion,
        latest: latest!,
        status: "manual",
        context,
        message: ["Could not determine how this copy was installed.", ...manualLines()].join("\n"),
      }, ExitCode.SUCCESS);
    }

    // npm-global
    const interactive = process.stdin.isTTY === true;
    if (!opts.yes && !interactive) {
      return await finish({
        current: packageVersion,
        latest: latest!,
        status: "manual",
        context,
        message: ["Non-interactive session: skipping the installer.", ...manualLines()].join("\n"),
      }, ExitCode.SUCCESS);
    }
    if (!opts.yes) {
      // Interactive-only; lazy-loaded to keep prompt import cost off
      // non-interactive invocations (deliberate dynamic-import exception).
      const { confirm } = await import("@inquirer/prompts");
      const proceed = await confirm({
        message: `Install ${PACKAGE_NAME}@${latest} globally with npm?`,
        default: true,
      });
      if (!proceed) {
        return await finish({
          current: packageVersion,
          latest: latest!,
          status: "manual",
          context,
          message: manualLines().join("\n"),
        }, ExitCode.SUCCESS);
      }
    }

    try {
      if (jsonMode) {
        const subprocess = execa("npm", ["install", "-g", `${PACKAGE_NAME}@latest`], {
          stdio: ["ignore", "pipe", "pipe"],
          shell: process.platform === "win32",
        });
        subprocess.stdout?.on("data", chunk => process.stderr.write(chunk));
        subprocess.stderr?.on("data", chunk => process.stderr.write(chunk));
        await subprocess;
      } else {
        await execa("npm", ["install", "-g", `${PACKAGE_NAME}@latest`], {
          stdio: "inherit",
          shell: process.platform === "win32",
        });
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return await finish({
        current: packageVersion,
        latest: latest!,
        status: "error",
        context,
        message: `npm install failed: ${message}`,
      }, ExitCode.GENERAL_ERROR);
    }

    return await finish({ current: packageVersion, latest: latest!, status: "installed", context }, ExitCode.SUCCESS);
  });
