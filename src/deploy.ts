import path from "path";
import { mkdir, readFile, rm } from "fs/promises";
import chalk from "chalk";
import type { Browser } from "puppeteer";
import { loadConfig, type UploadConfig } from "./config.js";
import { buildVersions } from "./build.js";
import { getAuthenticatedContext } from "./auth.js";
import { getReleaseNotes } from "./git.js";
import { getAsset, makeRoom, openPortal, uploadVersion, type PortalAsset } from "./upload.js";
import { dateVersion, readManifestVersion } from "./version.js";

interface DeployOptions {
  buildOnly?: boolean;
}

type Edition = "escrow" | "open";

function warn(message: string): void {
  // GitHub Actions shows "::warning::" lines on the run's summary page
  console.log(process.env.GITHUB_ACTIONS ? `::warning::${message}` : chalk.yellow(message));
}

async function buildAll(dir: string, config: UploadConfig, outputDir: string, version: string) {
  console.log(chalk.gray("Creating zip files..."));
  await mkdir(outputDir, { recursive: true });
  const zips = await buildVersions(dir, config, outputDir, version);
  if (zips.escrowZip) console.log(chalk.green(`Escrow zip: ${zips.escrowZip}`));
  if (zips.openZip) console.log(chalk.green(`Open source zip: ${zips.openZip}`));
  console.log();
  return zips;
}

/** Uploads every edition that does not have this version yet. Returns false if there were none. */
async function uploadAll(
  browser: Browser,
  dir: string,
  config: UploadConfig,
  outputDir: string,
  version: string
): Promise<boolean> {
  const page = await openPortal(browser);

  const pending: { edition: Edition; asset: PortalAsset }[] = [];
  for (const edition of ["escrow", "open"] as const) {
    const target = config.versions[edition];
    if (!target) continue;
    const asset = await getAsset(page, target.assetId);
    if (asset.versions.some((v) => v.version === version)) {
      warn(`${config.name} ${version} is already on the portal (${edition}). Raise the version in fxmanifest.lua to release again.`);
    } else {
      pending.push({ edition, asset });
    }
  }
  if (pending.length === 0) return false;

  const versions = Object.fromEntries(pending.map(({ edition }) => [edition, config.versions[edition]]));
  const zips = await buildAll(dir, { ...config, versions }, outputDir, version);

  for (const { edition, asset } of pending) {
    const zip = edition === "escrow" ? zips.escrowZip : zips.openZip;
    if (!zip) throw new Error(`The ${edition} zip was not built.`);
    const lastUpload = asset.versions.map((v) => v.created_at).sort().at(-1);
    await makeRoom(page, asset.id, edition.toUpperCase());
    await uploadVersion(page, asset, zip, version, getReleaseNotes(dir, lastUpload), edition.toUpperCase());
  }
  return true;
}

/** Returns true if something was uploaded. */
export async function deployScript(scriptDir: string, options: DeployOptions = {}): Promise<boolean> {
  const resolvedDir = path.resolve(scriptDir);
  console.log(chalk.bold(`\n9am-build — ${resolvedDir}\n`));

  // 1. Load config
  console.log(chalk.gray("Loading config..."));
  const config = await loadConfig(resolvedDir);
  const manifest = await readFile(path.join(resolvedDir, "fxmanifest.lua"), "utf-8");
  const version = readManifestVersion(manifest) ?? dateVersion();
  console.log(chalk.green(`Script: ${config.name} ${version}`));
  console.log(chalk.green(`Editions: ${Object.keys(config.versions).join(", ")}\n`));

  const outputDir = path.join(resolvedDir, ".build");

  if (options.buildOnly) {
    await buildAll(resolvedDir, config, outputDir, version);
    console.log(chalk.bold.green("Zips ready! (.build/ directory)\n"));
    return false;
  }

  // 2. Auth
  console.log(chalk.gray("Checking portal auth..."));
  const context = await getAuthenticatedContext();

  // 3. Check the portal, build, upload
  let uploaded: boolean;
  try {
    uploaded = await uploadAll(context, resolvedDir, config, outputDir, version);
    await context.close();
  } catch (err) {
    // Nobody can look at or close a headless browser, so waiting on it would hang forever
    if (process.env.HEADLESS !== "false") {
      await context.close().catch(() => undefined);
      throw err;
    }
    console.log(chalk.red("Upload error — keeping browser open for inspection."));
    console.log(chalk.yellow("Process will exit when you close the browser."));
    // Wait until browser is closed
    await new Promise<void>((resolve) => {
      context.on("disconnected", resolve);
    });
    throw err;
  }

  if (uploaded) console.log(chalk.bold.green("All editions uploaded successfully!"));

  // 4. Cleanup
  await rm(outputDir, { recursive: true, force: true });
  console.log(chalk.gray("Temporary files cleaned up.\n"));
  return uploaded;
}
