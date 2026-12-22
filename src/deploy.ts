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

/** One portal asset to upload to: an edition of a standard build, or a zip of a release command. */
interface Target {
  label: string;
  assetId: number;
}

function targetsOf(config: UploadConfig): Target[] {
  if (config.release) return config.release.zips.map(({ label, assetId }) => ({ label, assetId }));
  return (["escrow", "open"] as const).flatMap((edition) => {
    const target = config.versions[edition];
    return target ? [{ label: edition, assetId: target.assetId }] : [];
  });
}

function warn(message: string): void {
  // GitHub Actions shows "::warning::" lines on the run's summary page
  console.log(process.env.GITHUB_ACTIONS ? `::warning::${message}` : chalk.yellow(message));
}

/** Runs the script's own release command and returns its zips by label. */
async function runRelease(dir: string, config: UploadConfig, labels: string[]): Promise<Record<string, string>> {
  const release = config.release!;
  console.log(chalk.gray(`Release command: ${release.command}`));
  const run = Bun.spawnSync(["sh", "-c", release.command], { cwd: dir, stdio: ["ignore", "inherit", "inherit"] });
  if (run.exitCode !== 0) throw new Error(`The release command failed (exit ${run.exitCode}). Nothing was uploaded.`);

  const zips: Record<string, string> = {};
  for (const { label, zip } of release.zips.filter((z) => labels.includes(z.label))) {
    const file = path.resolve(dir, zip);
    if (!(await Bun.file(file).exists())) throw new Error(`The release command did not make ${zip}. Nothing was uploaded.`);
    console.log(chalk.green(`${label} zip: ${file}`));
    zips[label] = file;
  }
  return zips;
}

/** Makes the zips for the given labels. */
async function buildAll(dir: string, config: UploadConfig, outputDir: string, version: string, labels: string[]) {
  console.log(chalk.gray("Creating zip files..."));
  await mkdir(outputDir, { recursive: true });
  if (config.release) {
    const zips = await runRelease(dir, config, labels);
    console.log();
    return zips;
  }

  const versions = Object.fromEntries(labels.map((l) => [l, config.versions[l as "escrow" | "open"]]));
  const built = await buildVersions(dir, { ...config, versions }, outputDir, version);
  const zips: Record<string, string> = {};
  if (built.escrowZip) zips.escrow = built.escrowZip;
  if (built.openZip) zips.open = built.openZip;
  if (built.escrowZip) console.log(chalk.green(`Escrow zip: ${built.escrowZip}`));
  if (built.openZip) console.log(chalk.green(`Open source zip: ${built.openZip}`));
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

  const pending: { label: string; asset: PortalAsset }[] = [];
  for (const { label, assetId } of targetsOf(config)) {
    const asset = await getAsset(page, assetId);
    if (asset.versions.some((v) => v.version === version)) {
      warn(`${config.name} ${version} is already on the portal (${label}). Raise the version in fxmanifest.lua to release again.`);
    } else {
      pending.push({ label, asset });
    }
  }
  if (pending.length === 0) return false;

  const zips = await buildAll(dir, config, outputDir, version, pending.map((p) => p.label));

  for (const { label, asset } of pending) {
    const zip = zips[label];
    if (!zip) throw new Error(`The ${label} zip was not built.`);
    const lastUpload = asset.versions.map((v) => v.created_at).sort().at(-1);
    await makeRoom(page, asset.id, label.toUpperCase());
    await uploadVersion(page, asset, zip, version, getReleaseNotes(dir, lastUpload), label.toUpperCase());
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
  console.log(chalk.green(`Editions: ${targetsOf(config).map((t) => t.label).join(", ")}\n`));

  const outputDir = path.join(resolvedDir, ".build");

  if (options.buildOnly) {
    await buildAll(resolvedDir, config, outputDir, version, targetsOf(config).map((t) => t.label));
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
