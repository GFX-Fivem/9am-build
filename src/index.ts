import chalk from "chalk";
import { cloneOrPull, getRepoDir, getGitDiff } from "./git.js";
import { deployScript } from "./deploy.js";
import { getAuthenticatedContext } from "./auth.js";
import { startServer, loadReposConfig } from "./server.js";
import { registerPasskey } from "./register-passkey.js";
import { loginAndSaveCookies } from "./login.js";
import { listAssets } from "./list-assets.js";
import { generateChangelog } from "./changelog.js";
import { sendDiscordChangelog, sendDiscordDeployPing } from "./discord.js";

/** In GitHub Actions, reports the upload to Discord the way the webhook server does. */
async function pingFromActions(): Promise<void> {
  const { GITHUB_ACTIONS, GITHUB_REPOSITORY, GITHUB_SHA, GITHUB_REF_NAME, COMMIT_MESSAGE, COMPARE_URL } = process.env;
  if (!GITHUB_ACTIONS || !GITHUB_REPOSITORY) return;

  try {
    await sendDiscordDeployPing({
      repoName: GITHUB_REPOSITORY.split("/").pop() ?? GITHUB_REPOSITORY,
      commitSha: GITHUB_SHA ?? "",
      commitMessage: COMMIT_MESSAGE || "(manual run)",
      branch: GITHUB_REF_NAME ?? "",
      compareUrl: COMPARE_URL || undefined,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(chalk.yellow(`[Discord] Ping failed (non-fatal): ${message}`));
  }
}

async function main() {
  const command = process.argv[2];

  if (!command) {
    console.error(chalk.red("Usage:"));
    console.error(chalk.red("  bun run deploy <script-name>    Build + upload"));
    console.error(chalk.red("  bun run build <script-name>     Build only (no upload)"));
    console.error(chalk.red("  bun src/index.ts upload <path>  Upload zips from an earlier build"));
    console.error(chalk.red("  bun src/index.ts check-login    Test the portal login (uploads nothing)"));
    console.error(chalk.red("  bun run server                  Start webhook server"));
    console.error(chalk.red("  bun run login                   Save Cfx.re forum cookies (no passkey)"));
    console.error(chalk.red("  bun run register-passkey        Register forum passkey (optional)"));
    console.error(chalk.red("  bun src/index.ts debug <repo> <commit-id>  Changelog test"));
    process.exit(1);
  }

  // Server mode
  if (command === "server" || command === "serve") {
    await startServer();
    return;
  }

  // Cookies-only login (no passkey)
  if (command === "login") {
    await loginAndSaveCookies();
    return;
  }

  // Portal login test: changes nothing on the portal
  if (command === "check-login") {
    const browser = await getAuthenticatedContext();
    await browser.close();
    console.log(chalk.bold.green("Portal login works."));
    return;
  }

  // Upload-only mode, so CI can build without the portal credential in reach
  if (command === "upload") {
    const dir = process.argv[3];
    if (!dir) {
      console.error(chalk.red("Usage: bun src/index.ts upload <path>"));
      process.exit(1);
    }
    await deployScript(dir, { uploadOnly: true });
    await pingFromActions();
    return;
  }

  // Scrape Cfx.re portal asset list (writes assets.json)
  if (command === "list-assets") {
    await listAssets();
    return;
  }

  if (command === "portal-explore") {
    const { exploreCreateFlow } = await import("./portal-explore.js");
    await exploreCreateFlow();
    return;
  }

  // Create a new asset on the portal: bun src/index.ts create-asset "<asset-name>" "<zip-path>"
  if (command === "create-asset") {
    const assetName = process.argv[3];
    const zipPath = process.argv[4];
    if (!assetName || !zipPath) {
      console.error(chalk.red('Usage: bun src/index.ts create-asset "<asset-name>" "<absolute-zip-path>"'));
      process.exit(1);
    }
    const { createAsset } = await import("./create-asset.js");
    const result = await createAsset({ assetName, zipPath });
    console.log("\nResult:", JSON.stringify(result, null, 2));
    return;
  }

  // Passkey registration mode (optional)
  if (command === "register-passkey") {
    await registerPasskey();
    return;
  }

  // Debug mode: "debug <repo-name> <commit-id>"
  if (command === "debug") {
    const repoName = process.argv[3];
    const commitId = process.argv[4];

    if (!repoName || !commitId) {
      console.error(chalk.red("Usage: bun src/index.ts debug <repo-name> <commit-id>"));
      process.exit(1);
    }

    const repoDir = getRepoDir(repoName);
    console.log(chalk.bold(`\n9am-build — Debug Changelog\n`));

    // Get commit info
    const logResult = Bun.spawnSync(
      ["git", "log", commitId, "-1", "--pretty=format:%s"],
      { cwd: repoDir, stdio: ["pipe", "pipe", "pipe"] }
    );
    const commitMessage = logResult.stdout.toString().trim();

    const filesResult = Bun.spawnSync(
      ["git", "diff-tree", "--no-commit-id", "-r", "--name-status", commitId],
      { cwd: repoDir, stdio: ["pipe", "pipe", "pipe"] }
    );
    const filesRaw = filesResult.stdout.toString().trim();

    const added: string[] = [];
    const removed: string[] = [];
    const modified: string[] = [];
    for (const line of filesRaw.split("\n").filter(Boolean)) {
      const [status, file] = line.split("\t");
      if (status === "A") added.push(file);
      else if (status === "D") removed.push(file);
      else modified.push(file);
    }

    // Get diff (commit vs parent)
    const diff = getGitDiff(repoDir, `${commitId}~1`, commitId);

    console.log(chalk.gray(`Commit: ${commitMessage}`));
    console.log(chalk.gray(`Files: +${added.length} -${removed.length} ~${modified.length}\n`));

    // Generate changelog
    const changelog = await generateChangelog({
      repoName,
      commits: [{ message: commitMessage, added, removed, modified }],
      diff,
    });

    console.log(chalk.green(`Changelog:\n${changelog}\n`));

    // Send to Discord
    await sendDiscordChangelog({ repoName, changelog });
    return;
  }

  // Build-only mode: "build <script-name>"
  const buildOnly = command === "build";
  const scriptName = buildOnly ? process.argv[3] : command;

  if (!scriptName) {
    console.error(chalk.red("Script name not specified."));
    process.exit(1);
  }

  const config = await loadReposConfig();
  const repo = config.repos.find((r) => r.name === scriptName);

  if (!repo) {
    console.log(chalk.yellow(`[${scriptName}] Not found in repos.json, trying as direct path...`));
    await deployScript(scriptName, { buildOnly });
    return;
  }

  const repoDir = await cloneOrPull(repo.name, repo.githubUrl, repo.branch ?? "main");
  await deployScript(repoDir, { buildOnly });
}

main().catch((err) => {
  console.error(chalk.red(`\nError: ${err.message}`));
  process.exit(1);
});
