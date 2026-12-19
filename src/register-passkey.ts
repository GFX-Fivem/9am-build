import puppeteer, { type Browser, type HTTPResponse, type Page } from "puppeteer";
import chalk from "chalk";
import { readFile, writeFile } from "fs/promises";
import path from "path";
import { setupVirtualAuthenticator, getRegisteredCredentials, saveCredential } from "./passkey.js";

const FORUM_URL = "https://forum.cfx.re";
const AUTH_STATE_FILE = process.env.CFX_AUTH_STATE || path.resolve(import.meta.dirname, "../auth-state.json");
const STEP_TIMEOUT_MS = 15 * 60_000;

async function restoreCookies(browser: Browser): Promise<void> {
  try {
    const cookies = JSON.parse(await readFile(AUTH_STATE_FILE, "utf-8"));
    await browser.defaultBrowserContext().setCookie(...cookies);
  } catch {
    // No usable saved session: the operator logs in by hand instead
  }
}

async function isLoggedIn(page: Page, forumUrl: string): Promise<boolean> {
  if (!page.url().startsWith(forumUrl)) return false;
  // Fails while the page is navigating; the caller simply asks again
  return page
    .evaluate(async () => (await fetch("/session/current.json")).ok)
    .catch(() => false);
}

async function waitForLogin(browser: Browser, forumUrl: string): Promise<Page> {
  const deadline = Date.now() + STEP_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (!browser.connected) throw new Error("The browser was closed before the login finished.");
    for (const page of await browser.pages()) {
      if (await isLoggedIn(page, forumUrl)) return page;
    }
    await new Promise((r) => setTimeout(r, 1500));
  }
  throw new Error("Timed out waiting for the forum login.");
}

/** Resolves once the forum itself has accepted a new passkey. */
function waitForRegistration(browser: Browser, page: Page): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("Timed out waiting for the passkey to be added.")),
      STEP_TIMEOUT_MS
    );
    browser.once("disconnected", () => {
      clearTimeout(timer);
      reject(new Error("The browser was closed before the passkey was added."));
    });
    page.on("response", async (res: HTTPResponse) => {
      if (res.request().method() !== "POST" || !/\/register_passkey(\.json)?$/.test(new URL(res.url()).pathname)) return;
      const body = await res.json().catch(() => null);
      if (res.ok() && !body?.error && !body?.errors) {
        clearTimeout(timer);
        resolve();
        return;
      }
      const reason = body?.error ?? body?.errors?.join(", ") ?? `HTTP ${res.status()}`;
      console.log(chalk.red(`The forum rejected the passkey: ${reason}. Try again in the browser.`));
    });
  });
}

export async function registerPasskey(forumUrl = FORUM_URL): Promise<void> {
  console.log(chalk.bold("\n9am-build — Passkey Registration\n"));

  // Always visible: the operator has to log in and click "Add passkey"
  const browser = await puppeteer.launch({
    headless: false,
    protocolTimeout: 120_000,
    args: [
      "--no-sandbox",
      "--disable-setuid-sandbox",
      "--disable-blink-features=AutomationControlled",
      "--window-size=1280,800",
    ],
    defaultViewport: { width: 1280, height: 800 },
  });

  try {
    await restoreCookies(browser);
    const firstPage = (await browser.pages())[0];
    await firstPage.goto(`${forumUrl}/login`, { waitUntil: "load" });

    console.log(chalk.bold.cyan("1. If the browser asks, log into the Cfx.re forum. This continues on its own."));
    const page = await waitForLogin(browser, forumUrl);
    const cookies = await browser.defaultBrowserContext().cookies();
    await writeFile(AUTH_STATE_FILE, JSON.stringify(cookies, null, 2), { encoding: "utf-8", mode: 0o600 });
    console.log(chalk.green("   Logged in.\n"));

    // Added only after the login, so it cannot get in the way of the operator's own passkey
    const authenticatorId = await setupVirtualAuthenticator(page);
    const registered = waitForRegistration(browser, page);
    // Handled by the await below; this only avoids an unhandled rejection if goto fails first
    registered.catch(() => undefined);

    await page.bringToFront();
    // "/my/" redirects to the logged-in user's own page ("/u/me/" does not exist)
    await page.goto(`${forumUrl}/my/preferences/security`, { waitUntil: "load" });

    console.log(chalk.bold.cyan("2. In that same tab, click 'Add passkey' and confirm. This finishes on its own."));
    await registered;

    const credentials = await getRegisteredCredentials(page, authenticatorId);
    const credential = credentials.at(-1);
    if (!credential) throw new Error("The forum accepted a passkey, but it was not created in this browser.");

    await saveCredential(credential);
    console.log(chalk.green(`\nPasskey registered successfully! (rpId: ${credential.rpId})`));
    console.log(chalk.gray("Credential saved to passkey-credential.json.\n"));
  } finally {
    await browser.close().catch(() => undefined);
  }
}
