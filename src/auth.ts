import puppeteer, { type Browser } from "puppeteer";
import { access, readFile, writeFile } from "fs/promises";
import path from "path";
import chalk from "chalk";
import { setupVirtualAuthenticator, loadCredential } from "./passkey.js";

const AUTH_STATE_FILE = process.env.CFX_AUTH_STATE || path.resolve(import.meta.dirname, "../auth-state.json");
const PORTAL_URL = "https://portal.cfx.re/assets/created-assets";

async function authStateExists(): Promise<boolean> {
  try {
    await access(AUTH_STATE_FILE);
    return true;
  } catch {
    return false;
  }
}

async function saveCookies(browser: Browser): Promise<void> {
  const cookies = await browser.defaultBrowserContext().cookies();
  await writeFile(AUTH_STATE_FILE, JSON.stringify(cookies, null, 2), { encoding: "utf-8", mode: 0o600 });
}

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

async function loginWithPasskey(browser: Browser): Promise<boolean> {
  const credential = await loadCredential();
  if (!credential) return false;

  console.log(chalk.gray("Attempting passkey login..."));

  const page = (await browser.pages())[0];

  try {
    await setupVirtualAuthenticator(page, credential);

    await page.goto(PORTAL_URL, { waitUntil: "load" });
    await new Promise((r) => setTimeout(r, 2000));

    await page.evaluate(() => {
      const btn = document.querySelector('button[class*="login_noWrap"]') as HTMLElement | null;
      if (btn) btn.click();
    });
    await new Promise((r) => setTimeout(r, 2000));

    // Click "Log in with a passkey" button
    await page.evaluate(() => {
      const buttons = document.querySelectorAll("button");
      for (const b of buttons) {
        if (b.textContent?.toLowerCase().includes("passkey")) {
          b.click();
          break;
        }
      }
    });

    // Wait for WebAuthn to complete
    await new Promise((r) => setTimeout(r, 5000));

    // Redirect to portal if still on forum
    if (!page.url().includes("portal.cfx.re")) {
      await page.goto(PORTAL_URL, { waitUntil: "load" });
      await new Promise((r) => setTimeout(r, 2000));
    }

    // Click "SIGN IN WITH Cfx.re" if on portal login page
    if (page.url().includes("/login")) {
      await page.evaluate(() => {
        const btn = document.querySelector('button[class*="login_noWrap"]') as HTMLElement | null;
        if (btn) btn.click();
      });
      await new Promise((r) => setTimeout(r, 3000));
    }

    await waitForPortalLoaded(page, 30_000);

    console.log(chalk.green("Passkey login successful!\n"));
    await saveCookies(browser);
    return true;
  } catch (err) {
    const url = page.url();
    const text = await page.evaluate(() => document.body.innerText.slice(0, 500)).catch(() => "N/A");
    console.log(chalk.red(`Passkey login failed (URL: ${url})`));
    console.log(chalk.red(`Page: ${text.slice(0, 300)}`));
    return false;
  }
}

// First-time setup needs a visible browser so the operator can log into the
// Cfx.re forum and click "Add passkey". Set HEADLESS=false in .env (or the
// shell) on first run; flip back to default headless once auth-state.json
// and passkey-credential.json exist.
const launchOptions = {
  headless: process.env.HEADLESS === "false" ? false : true,
  protocolTimeout: 120_000,
  args: [
    "--no-sandbox",
    "--disable-setuid-sandbox",
    "--disable-blink-features=AutomationControlled",
    "--window-size=1280,800",
  ],
  defaultViewport: { width: 1280, height: 800 },
};

// If we landed on the portal login page, walk the "Sign in with Cfx.re" SSO
// flow using whatever forum-cookie session is already attached. Returns true
// if we end up authenticated on the portal.
async function completePortalSso(page: import("puppeteer").Page): Promise<boolean> {
  if (!page.url().includes("/login")) return true;
  await page.waitForSelector("button", { timeout: 10_000 }).catch(() => undefined);
  const clicked = await page.evaluate(() => {
    const buttons = Array.from(document.querySelectorAll("button, a"));
    for (const b of buttons) {
      const cls = b.getAttribute("class") || "";
      const txt = (b as HTMLElement).innerText?.toLowerCase() || "";
      if (cls.toLowerCase().includes("login_nowrap") || txt.includes("sign in with cfx.re") || txt.includes("cfx.re")) {
        (b as HTMLElement).click();
        return true;
      }
    }
    return false;
  });
  if (!clicked) return false;
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 500));
    if (page.url().includes("portal.cfx.re") && !page.url().includes("/login")) return true;
  }
  return false;
}

export async function getAuthenticatedContext(): Promise<Browser> {
  const hasState = await authStateExists();

  if (hasState) {
    const browser = await puppeteer.launch(launchOptions);
    const page = (await browser.pages())[0];

    const raw = await readFile(AUTH_STATE_FILE, "utf-8");
    const cookies = JSON.parse(raw);
    await browser.defaultBrowserContext().setCookie(...cookies);

    await page.goto(PORTAL_URL, { waitUntil: "load" });

    // The portal redirects to /login from its own script, some time after "load"
    await page
      .waitForFunction(
        () => location.pathname.includes("/login") || document.body.innerText.includes("Created Assets"),
        { timeout: 20_000 }
      )
      .catch(() => undefined);

    // If portal kicked us to /login, try forum-SSO click before giving up.
    // Forum cookies alone are enough for SSO if they're fresh.
    if (page.url().includes("/login")) {
      await completePortalSso(page);
    }

    try {
      await waitForPortalLoaded(page, 30_000);
      console.log(chalk.green("Existing session is valid.\n"));
      // Persist any new portal cookies the SSO step issued
      await saveCookies(browser);
      return browser;
    } catch {
      console.log(chalk.yellow("Session expired, re-login required.\n"));
      await browser.close();
    }
  }

  // Login via passkey
  const browser = await puppeteer.launch(launchOptions);

  if (await loginWithPasskey(browser)) {
    return browser;
  }

  throw new Error("Login failed. Cookies are missing or expired and no passkey is registered. Run 'bun run login' to save fresh cookies (or 'bun run register-passkey' for the passkey flow).");
}
