// Same pattern the portal uses to read a version out of fxmanifest.lua
const MANIFEST_VERSION = /^\s*versions?[\s(]+['"]([^'"]*)['"]/m;
const VALID_VERSION = /^[0-9A-Za-z.+-]+$/;

export function readManifestVersion(manifest: string): string | null {
  const version = manifest.match(MANIFEST_VERSION)?.[1];
  if (!version) return null;
  if (!VALID_VERSION.test(version)) {
    throw new Error(
      `fxmanifest.lua has version "${version}", but the portal only accepts letters, numbers, dots, plus signs and hyphens.`
    );
  }
  return version;
}

/** Version for scripts whose manifest has none, e.g. "2026.8.5.124916" (UTC). */
export function dateVersion(now = new Date()): string {
  const time = now.toISOString().slice(11, 19).replaceAll(":", "");
  return `${now.getUTCFullYear()}.${now.getUTCMonth() + 1}.${now.getUTCDate()}.${time}`;
}
