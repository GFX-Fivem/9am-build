import { readFile } from "fs/promises";
import path from "path";

export interface VersionConfig {
  assetId: number;
  escrowIgnore?: string[];
}

export interface FrontendConfig {
  dir: string;
  buildCommand?: string;
  buildOutput?: string;
}

export interface ReleaseZip {
  /** Shown in the log, e.g. "pro" */
  label: string;
  assetId: number;
  /** Path of the zip the command makes, relative to the script's folder */
  zip: string;
}

/** For scripts that package themselves: 9am-build runs their command and uploads its zips. */
export interface ReleaseConfig {
  /** Shell command run in the script's folder */
  command: string;
  zips: ReleaseZip[];
}

export interface UploadConfig {
  name: string;
  exclude: string[];
  frontend?: FrontendConfig;
  versions: {
    escrow?: VersionConfig;
    open?: VersionConfig;
  };
  release?: ReleaseConfig;
}

const CONFIG_FILENAME = "upload-config.json";

export async function loadConfig(scriptDir: string): Promise<UploadConfig> {
  const configPath = path.resolve(scriptDir, CONFIG_FILENAME);
  const raw = await readFile(configPath, "utf-8");
  const config: UploadConfig = JSON.parse(raw);

  if (!config.name) {
    throw new Error("Config is missing 'name' field.");
  }

  if (config.release) {
    const { command, zips } = config.release;
    if (!command) throw new Error("'release.command' is missing.");
    if (!Array.isArray(zips) || zips.length === 0) throw new Error("'release.zips' cannot be empty.");
    for (const z of zips) {
      if (!z.label || !z.zip || typeof z.assetId !== "number") {
        throw new Error("Every 'release.zips' entry needs 'label', 'assetId' and 'zip'.");
      }
    }
    if (new Set(zips.map((z) => z.label)).size !== zips.length) throw new Error("'release.zips' labels must differ.");
    config.versions = {};
    return config;
  }

  if (!config.versions || (!config.versions.escrow && !config.versions.open)) {
    throw new Error("Config must define at least one version (escrow or open).");
  }

  if (config.versions.escrow && config.versions.escrow.assetId == null) {
    throw new Error("Escrow version is missing 'assetId'.");
  }

  if (config.versions.open && config.versions.open.assetId == null) {
    throw new Error("Open source version is missing 'assetId'.");
  }

  if (config.versions.escrow && (!config.versions.escrow.escrowIgnore || config.versions.escrow.escrowIgnore.length === 0)) {
    throw new Error("Escrow version 'escrowIgnore' list cannot be empty.");
  }

  return config;
}
