# 9am-build

Automated build & deploy pipeline for FiveM (Cfx.re) resources. Push to GitHub, get your script on the Cfx.re Portal — with AI-powered changelogs posted to Discord.

```
git push  -->  webhook  -->  build zip  -->  upload to portal  -->  changelog to Discord
```

## Quick Start

```bash
git clone <repo-url> 9am-build && cd 9am-build
bun install
cp .env.example .env         # edit with your values
bun run register-passkey      # one-time passkey setup
bun run deploy my-resource    # build + upload
```

## Requirements

- [Bun](https://bun.sh/) v1.0+
- Git
- Chromium (auto-downloaded by Puppeteer)

## Setup

### 1. Install Dependencies

```bash
bun install
```

### 2. Configure Environment

```bash
cp .env.example .env
```

Edit `.env` with your values:

```env
WEBHOOK_SECRET=your-webhook-secret
PORT=9000
DISCORD_CHANGELOG_WEBHOOK=https://discord.com/api/webhooks/...
ANTHROPIC_API_KEY=sk-ant-...
```

> **Generating a strong `WEBHOOK_SECRET`:**
>
> ```bash
> openssl rand -hex 32
> ```
>
> Use the same value in both `.env` and the GitHub webhook secret field.

### 3. Register a Passkey (One-Time)

The Cfx.re Portal login is automated via a WebAuthn passkey. You register it once, then all future logins are automatic.

> **Note:** This step requires a GUI browser, so do it on your local machine first. Transfer the credential file to your server afterwards.

1. Run `bun run register-passkey`
2. A Chromium window opens — log into the Cfx.re Forum if prompted
3. It navigates to your security preferences automatically
4. Click **"Add passkey"** on the page, name it (e.g. `9am-build`), confirm
5. Go back to the terminal and press **Enter**
6. Credentials are saved to `passkey-credential.json`

**Deploying to a remote server?** Copy the credential file:

```bash
scp passkey-credential.json user@your-server:/path/to/9am-build/
```

Session cookies are saved to `auth-state.json` and reused automatically. No GUI needed after initial registration.

### 4. Add Your Repos

Edit `repos.json` to register your FiveM resources:

```json
{
  "repos": [
    {
      "name": "my-resource",
      "githubUrl": "git@github.com:username/my-resource.git",
      "branch": "main"
    }
  ]
}
```

| Field | Description |
|-------|-------------|
| `name` | Resource name — used for CLI commands and webhook matching |
| `githubUrl` | Git clone URL (SSH or HTTPS) |
| `branch` | Branch to track (pushes to other branches are ignored) |

### 5. Add `upload-config.json` to Each Resource

Each FiveM resource needs an `upload-config.json` in its root. This tells 9am-build how to package and where to upload.

```json
{
  "name": "my-resource",
  "exclude": [
    "upload-config.json",
    ".gitignore",
    ".git/**",
    ".vscode/**"
  ],
  "frontend": {
    "dir": "web",
    "buildCommand": "bun run build",
    "buildOutput": "build"
  },
  "versions": {
    "escrow": {
      "assetId": 123456,
      "escrowIgnore": ["config.lua", "fxmanifest.lua"]
    }
  }
}
```

<details>
<summary><strong>All upload-config.json fields</strong></summary>

| Field | Required | Description |
|-------|----------|-------------|
| `name` | Yes | Resource name |
| `exclude` | Yes | Glob patterns to exclude from all zips |
| `frontend` | No | Frontend build settings |
| `frontend.dir` | Yes* | Frontend directory (e.g. `web`) |
| `frontend.buildCommand` | No | Build command (default: `bun run build`) |
| `frontend.buildOutput` | No | Output directory (default: `build`). Use `dist` for Vue/Svelte |
| `release` | No | For scripts that package themselves. 9am-build runs `release.command` in the script's folder and uploads its zips instead of building any; `versions`, `exclude` and `frontend` are then not used |
| `release.command` | Yes* | Shell command that makes the zips, e.g. `cd web && npm ci && node scripts/release.mjs --out ../.build/release` |
| `release.zips` | Yes* | `[{ "label": "pro", "assetId": 123, "zip": ".build/release/pro.zip" }]`: one entry per portal asset |
| `versions` | Yes | At least one version must be defined |
| `versions.escrow.assetId` | Yes* | Cfx.re Portal asset ID |
| `versions.escrow.escrowIgnore` | Yes* | Files to add to `fxmanifest.lua` escrow_ignore block |
| `versions.open.assetId` | Yes* | Cfx.re Portal asset ID |

*Required if parent field is defined.

</details>

<details>
<summary><strong>Escrow vs Open versions</strong></summary>

- **Escrow** — Source files excluded, only build output included. `escrowIgnore` patterns are injected into `fxmanifest.lua`.
- **Open** — All files included. `escrow_ignore { "**/*.*", "*" }` is added automatically so nothing is encrypted.

You can define one or both versions. Each gets its own zip and asset upload.

</details>

<details>
<summary><strong>Finding your Asset ID</strong></summary>

1. Go to the [Cfx.re Portal](https://portal.cfx.re/assets/created-assets)
2. Find your resource in the asset list
3. The number in the **ID** column is your `assetId`

</details>

## Commands

| Command | Description |
|---------|-------------|
| `bun run build <name>` | Build zip(s) only — no upload |
| `bun run deploy <name>` | Build + upload to Cfx.re Portal |
| `bun run server` | Start webhook server for automated deployments |
| `bun run register-passkey` | One-time passkey registration |
| `bun src/index.ts debug <name> <commit>` | Test changelog generation for a commit |

## GitHub Actions (no webhook server)

`.github/workflows/deploy.yml` is a reusable workflow that builds and uploads a script from its own repo. It runs on a self-hosted macOS runner, because Cfx.re blocks logins from unknown devices and GitHub's own machines are new every time.

On the computer that will do the uploads:

1. Save a Cfx.re session where the workflow looks for it:

   ```bash
   mkdir -p ~/.9am-build && CFX_AUTH_STATE=~/.9am-build/auth-state.json bun run login
   ```

   Repeat this if a job reports that the login failed.
2. Add a [self-hosted runner](https://docs.github.com/actions/hosting-your-own-runners) with the label `cfx-portal` to the script's repo and install it as a service.

In the script's repo:

3. Copy `examples/caller-workflow.yml` to `.github/workflows/portal.yml`.
4. In the **Actions** tab, run it with `check-login`. This uploads nothing.
5. When that passes, uncomment the `push` trigger and delete the repo's old webhook, otherwise each push is uploaded twice.

How a push becomes a release:

- The version comes from `version '...'` in `fxmanifest.lua`. If that version is already on the portal, the job uploads nothing and shows a warning, so raise it to release.
- Scripts without a version get a date version such as `2026.8.5.124916` on every push.
- Release notes are the commit subjects since the last upload, without `ci:` commits.
- The portal keeps at most 5 versions per asset. When it is full, the job permanently deletes the oldest one, after the new zip is built and just before uploading it.

Optional: `gh secret set DISCORD_DEPLOY_WEBHOOK --repo OWNER/REPO` sends a Discord message after each upload.

Anyone who can push to a repo with this runner can run code on that computer. Only add it to private repos, and never to this public one.

## Webhook Mode (CI/CD)

Automate deployments on every push. The server receives GitHub webhooks, builds, uploads, and posts a changelog to Discord.

### Setup

1. Start the server:

   ```bash
   bun run server
   ```

2. Create a webhook on GitHub (**Settings > Webhooks > Add webhook**):

   | Field | Value |
   |-------|-------|
   | Payload URL | `https://your-server:9000/webhook` |
   | Content type | `application/json` |
   | Secret | Same as `WEBHOOK_SECRET` in `.env` |
   | Events | "Just the push event" |

### How It Works

1. You push to a tracked branch
2. GitHub sends a webhook to your server
3. Server verifies the HMAC-SHA256 signature
4. Matches the repo/branch against `repos.json`
5. Enqueues the build (one at a time, latest push wins)
6. Builds zip(s) and uploads to the Cfx.re Portal
7. Generates a changelog via Claude API and posts it to Discord

### Endpoints

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/health` | Health check — returns `{ status: "ok" }` |
| `POST` | `/webhook` | GitHub push webhook receiver |

### Running with PM2

To keep the server running in the background with auto-restart:

```bash
npm install -g pm2
pm2 start bun --name 9am-build -- run server
pm2 save && pm2 startup
```

```bash
pm2 logs 9am-build      # view logs
pm2 restart 9am-build    # restart
pm2 stop 9am-build       # stop
pm2 delete 9am-build     # remove
```

## Discord Changelog

Automatically posts AI-generated changelogs to Discord after each deployment.

1. Create a webhook: **Channel Settings > Integrations > Webhooks > New Webhook**
2. Add the URL to `.env`:

   ```env
   DISCORD_CHANGELOG_WEBHOOK=https://discord.com/api/webhooks/...
   ```

- Changelogs are generated from commit diffs using **OpenRouter** (priority) or **Anthropic** (fallback)
- Written as 1-5 bullet points from the end-user's perspective
- Posted as a gold/yellow embed with the resource name
- Model is configurable via `OPENROUTER_MODEL` (default: `anthropic/claude-sonnet-4.6`)
- If `DISCORD_CHANGELOG_WEBHOOK` is not set, this step is skipped silently

## Environment Variables

| Variable | Required | Description |
|----------|----------|-------------|
| `WEBHOOK_SECRET` | Server mode | GitHub webhook HMAC secret |
| `PORT` | Server mode | HTTP server port (default: `9000`) |
| `ANTHROPIC_API_KEY` | Changelog* | Anthropic API key |
| `OPENROUTER_API_KEY` | Changelog* | OpenRouter API key (takes priority over Anthropic) |
| `OPENROUTER_MODEL` | No | OpenRouter model (default: `anthropic/claude-sonnet-4.6`) |
| `DISCORD_CHANGELOG_WEBHOOK` | No | Discord webhook URL |

*At least one API key required for changelog generation.

## Project Structure

```
9am-build/
├── src/
│   ├── index.ts            # CLI entry point & command dispatch
│   ├── config.ts           # Load & validate upload-config.json
│   ├── deploy.ts           # Build + upload orchestrator
│   ├── build.ts            # Zip creation & frontend builds
│   ├── auth.ts             # Cfx.re Portal passkey authentication
│   ├── upload.ts           # Puppeteer portal upload automation
│   ├── git.ts              # Git clone / pull / diff
│   ├── server.ts           # GitHub webhook HTTP server
│   ├── queue.ts            # Serial build queue (latest-wins)
│   ├── changelog.ts        # AI changelog generation
│   ├── discord.ts          # Discord webhook notifications
│   ├── passkey.ts          # WebAuthn virtual authenticator
│   └── register-passkey.ts # Passkey registration flow
├── repos.json              # Managed repo list
├── .env.example            # Environment template
└── package.json
```

**Auto-generated files** (gitignored):

| File | Purpose |
|------|---------|
| `auth-state.json` | Cached Cfx.re session cookies |
| `passkey-credential.json` | WebAuthn passkey credentials |
| `repos/` | Cloned repository working copies |

## License

[MIT](LICENSE)
