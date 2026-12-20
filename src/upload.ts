import type { Browser, Page } from "puppeteer";
import path from "path";
import chalk from "chalk";

const PORTAL_URL = "https://portal.cfx.re/assets/created-assets";
const API_URL = "https://portal-api.cfx.re/v1/assets";

/** The portal refuses another version once an asset has this many. */
const MAX_VERSIONS = 5;

const REJECTED_STATES = ["invalid", "failed_review"];

export interface AssetVersion {
  id: number;
  version: string;
  state: string;
  created_at: string;
}

export interface PortalAsset {
  id: number;
  name: string;
  versions: AssetVersion[];
}

export async function openPortal(browser: Browser): Promise<Page> {
  const page = await browser.newPage();
  await page.goto(PORTAL_URL, { waitUntil: "load", timeout: 30_000 });
  return page;
}

export async function getAsset(page: Page, assetId: number): Promise<PortalAsset> {
  const { status, body } = await page.evaluate(async (url) => {
    const res = await fetch(url, { credentials: "include" });
    return { status: res.status, body: await res.text() };
  }, `${API_URL}/${assetId}`);

  if (status === 404) throw new Error(`Asset ID ${assetId} not found on portal.`);
  if (status !== 200) throw new Error(`The portal answered HTTP ${status} for asset ${assetId}.`);

  const asset = JSON.parse(body);
  return { id: asset.id, name: asset.name, versions: asset.versions ?? [] };
}

/**
 * Permanently deletes the oldest version if the asset is full. Call it only once the
 * new zip is ready, so that a failed build never costs a version.
 */
export async function makeRoom(page: Page, assetId: number, label: string): Promise<void> {
  const { name, versions } = await getAsset(page, assetId);
  if (versions.length < MAX_VERSIONS) return;

  const oldest = versions.reduce((a, b) => (Date.parse(b.created_at) < Date.parse(a.created_at) ? b : a));
  console.log(chalk.yellow(`[${label}] "${name}" is full, deleting its oldest version ${oldest.version} (${oldest.created_at})...`));

  const status = await page.evaluate(
    async (url) => (await fetch(url, { method: "DELETE", credentials: "include" })).status,
    `${API_URL}/${assetId}/versions/${oldest.id}`
  );
  if (status < 200 || status > 299) {
    throw new Error(`The portal did not delete ${oldest.version} of asset ${assetId} (HTTP ${status}). Nothing was uploaded to it.`);
  }

  const left = (await getAsset(page, assetId)).versions;
  if (left.some((v) => v.id === oldest.id)) {
    throw new Error(`${oldest.version} of asset ${assetId} is still there after deleting it. Nothing was uploaded to it.`);
  }
}

/** Text of the "New Asset Version" dialog, or null once it is closed. */
function dialogText(page: Page): Promise<string | null> {
  return page.evaluate(() => {
    // The cookie notice is a dialog too, so look for this one by its title
    const dialog = Array.from(document.querySelectorAll<HTMLElement>('[role="dialog"]')).find((d) =>
      d.innerText.includes("New Asset Version")
    );
    return dialog ? dialog.innerText.replace(/\s+/g, " ").trim() : null;
  });
}

async function clickDialogButton(page: Page, label: string): Promise<void> {
  const clicked = await page
    .waitForFunction(
      (text) => {
        const dialog = Array.from(document.querySelectorAll<HTMLElement>('[role="dialog"]')).find((d) =>
          d.innerText.includes("New Asset Version")
        );
        const button = Array.from(dialog?.querySelectorAll("button") ?? []).find(
          (b) => b.textContent?.trim() === text && !b.disabled
        );
        button?.click();
        return Boolean(button);
      },
      { timeout: 30_000 },
      label
    )
    .then(() => true, () => false);

  if (!clicked) {
    throw new Error(`The portal's "${label}" button did not become available. The form says: ${await dialogText(page)}`);
  }
}

/** The zip can hold several manifests; the portal preselects the first version it finds. */
async function selectVersion(page: Page, version: string): Promise<void> {
  const menu = '[role="dialog"] button[aria-haspopup="menu"]';
  // While it reads the zip, the form already says "Version is required", so only time can tell
  const detected = await page
    .waitForFunction((selector) => {
      const button = document.querySelector<HTMLButtonElement>(selector);
      return button && !button.disabled ? button.innerText.trim() : false;
    }, { timeout: 60_000 }, menu)
    .then(async (handle) => String(await handle.jsonValue()), () => null);

  if (detected === null) {
    throw new Error(`The portal found no version in the zip. The form says: ${await dialogText(page)}`);
  }
  if (detected === version) return;

  await page.click(menu);
  const picked = await page
    .waitForFunction((wanted) => {
      const item = Array.from(document.querySelectorAll<HTMLElement>('[role^="menuitem"]')).find(
        (i) => i.innerText.trim() === wanted
      );
      item?.click();
      return Boolean(item);
    }, { timeout: 10_000 }, version)
    .then(() => true, () => false);
  if (!picked) throw new Error(`The portal read version "${detected}" from the zip instead of "${version}".`);
}

async function writeReleaseNotes(page: Page, notes: string): Promise<void> {
  const field = await page.waitForSelector('[role="dialog"] textarea', { visible: true, timeout: 30_000 });
  if (!field) throw new Error("The portal's release notes field did not appear.");
  if (!notes) return;

  // Entered like keyboard input: the portal ignores text that a script assigns to the field,
  // which is what Puppeteer's fill() does with longer texts
  await field.focus();
  await page.keyboard.sendCharacter(notes);
  const written = await field.evaluate((element) => (element as HTMLTextAreaElement).value);
  if (written !== notes) throw new Error("The portal's form did not take the release notes. Nothing was uploaded.");
}

export async function uploadVersion(
  page: Page,
  asset: PortalAsset,
  zipPath: string,
  version: string,
  releaseNotes: string,
  label: string
): Promise<void> {
  console.log(chalk.blue(`[${label}] Uploading ${version} to "${asset.name}" (${asset.id})...`));

  const url = new URL(PORTAL_URL);
  url.searchParams.set("id", String(asset.id));
  url.searchParams.set("name", asset.name);
  url.searchParams.set("modal", "reupload");
  await page.goto(url.href, { waitUntil: "load", timeout: 30_000 });

  const input = await page
    .waitForSelector('[role="dialog"] input[type="file"]', { timeout: 30_000 })
    .catch(() => null);
  if (!input) throw new Error(`The portal's upload form did not open. It says: ${await dialogText(page)}`);
  await (input as import("puppeteer").ElementHandle<HTMLInputElement>).uploadFile(path.resolve(zipPath));

  await selectVersion(page, version);
  await clickDialogButton(page, "Next");

  await writeReleaseNotes(page, releaseNotes);
  await clickDialogButton(page, "Upload File");

  await waitForUpload(page);
  await waitUntilActive(page, asset.id, version, label);
}

/** The form turns into a success message once the portal has accepted every part of the file. */
async function waitForUpload(page: Page): Promise<void> {
  // Asks again and again: Puppeteer aborts any single wait after its protocolTimeout (2 minutes)
  const deadline = Date.now() + 15 * 60_000;
  let text: string | null = null;
  while (Date.now() < deadline) {
    text = await dialogText(page);
    if (text?.includes("uploaded successfully")) return;
    if (text === null) throw new Error("The upload form closed before the portal confirmed the upload.");
    const error = text.match(/(Failed to upload|Version "[^"]*" already exists|This asset has reached the maximum).*?(?= BACK | CANCEL |$)/i);
    if (error) throw new Error(`The portal refused the upload: ${error[0]}`);
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`The upload did not finish within 15 minutes. The form says: ${text}`);
}

/** The portal checks the file after the upload, so the success message is not proof yet. */
async function waitUntilActive(page: Page, assetId: number, version: string, label: string): Promise<void> {
  const deadline = Date.now() + 5 * 60_000;
  let state = "missing";
  while (Date.now() < deadline) {
    state = (await getAsset(page, assetId)).versions.find((v) => v.version === version)?.state ?? "missing";
    if (state === "active") {
      console.log(chalk.green(`[${label}] ${version} is active on asset ${assetId}.\n`));
      return;
    }
    if (REJECTED_STATES.includes(state)) {
      throw new Error(`The portal rejected ${version} of asset ${assetId} (${state}).`);
    }
    await new Promise((r) => setTimeout(r, 3000));
  }
  throw new Error(`${version} of asset ${assetId} was sent, but after 5 minutes its state is still "${state}".`);
}
