import type { Browser } from "puppeteer";
import path from "path";
import chalk from "chalk";

const PORTAL_URL = "https://portal.cfx.re/assets/created-assets";

async function waitForPortalLoaded(page: import("puppeteer").Page, timeout = 30_000): Promise<void> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const hasCreatedAssets = await page.evaluate(() =>
      document.body.innerText.includes("Created Assets")
    ).catch(() => false);
    if (hasCreatedAssets) return;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`Portal failed to load (timeout), last URL: ${page.url()}`);
}

/** Ticks the asset's checkbox, going through the list page by page (the portal shows 25 per page). */
export async function selectAsset(page: import("puppeteer").Page, assetId: number): Promise<void> {
  const MAX_PAGES = 40;
  for (let pageNum = 1; pageNum <= MAX_PAGES; pageNum++) {
    await page.goto(`${PORTAL_URL}?page=${pageNum}&sort=asset.id&direction=desc`, { waitUntil: "load", timeout: 30_000 });
    const hasRows = await page
      // Empty placeholder rows come first, so wait for a row that starts with an ID
      .waitForFunction(
        () => Array.from(document.querySelectorAll("tr")).some((row) => /^\d+\s/.test(row.innerText.trim())),
        { timeout: 20_000 }
      )
      .then(() => true, () => false);
    if (!hasRows) break;

    const clicked = await page.evaluate((id) => {
      for (const row of Array.from(document.querySelectorAll("tr"))) {
        // The ID is the first text in the row; a name could contain the same digits
        if (row.innerText.trim().split(/\s+/)[0] !== String(id)) continue;
        const checkbox = row.querySelector('[role="checkbox"]') as HTMLElement | null;
        checkbox?.click();
        return checkbox !== null;
      }
      return false;
    }, assetId);
    if (clicked) return;
  }
  throw new Error(`Asset ID ${assetId} not found on portal.`);
}

/** Opens the "New Asset Version" dialog and returns its text. */
async function openVersionForm(page: import("puppeteer").Page, assetId: number): Promise<string> {
  const url = new URL(page.url());
  url.searchParams.set("id", String(assetId));
  url.searchParams.set("modal", "reupload");
  await page.goto(url.href, { waitUntil: "load", timeout: 30_000 });

  // The cookie notice is a dialog too, so look for this one by its title
  const text = await page.waitForFunction(
    () => {
      const dialog = Array.from(document.querySelectorAll<HTMLElement>('[role="dialog"]')).find((d) =>
        d.innerText.includes("New Asset Version")
      );
      const ready = dialog && (dialog.querySelector('input[type="file"]') || dialog.innerText.includes("maximum of"));
      return ready ? dialog.innerText : false;
    },
    { timeout: 20_000 }
  );
  return String(await text.jsonValue());
}

export async function uploadAsset(browser: Browser, assetId: number, zipPath: string, label: string): Promise<void> {
  const page = await browser.newPage();

  try {
    console.log(chalk.blue(`[${label}] Starting upload for asset ${assetId}...`));

    await page.goto(PORTAL_URL, { waitUntil: "load", timeout: 30_000 });

    try {
      await waitForPortalLoaded(page, 30_000);
    } catch {
      await page.screenshot({ path: `/tmp/debug-upload-${label}-${Date.now()}.png`, fullPage: true });
      const url = page.url();
      throw new Error(`Portal page failed to load (${label}): ${url}`);
    }

    await selectAsset(page, assetId);

    const form = await openVersionForm(page, assetId);
    if (form.includes("maximum of")) {
      throw new Error(
        `Asset ${assetId} already has the most versions the portal allows. Delete an old one on the portal, then run this again.`
      );
    }

    // The portal replaced its one-step "RE-UPLOAD" dialog with a version form. Stop here
    // instead of reporting an upload that did not happen.
    throw new Error(`The portal's new version form is not supported yet, so ${path.basename(zipPath)} was not uploaded.`);
  } catch (err) {
    // Keep page open on error for inspection
    throw err;
  }
}
