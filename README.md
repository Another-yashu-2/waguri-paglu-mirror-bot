# Waguri Paglu Mirror Bot — Cloud Mirror & Leech Engine

A serverless Telegram Cloud Mirror & Leech bot built on **Cloudflare Workers** (with **Durable Objects** + KV state) and **GitHub Actions** (`ubuntu-latest`). It resolves and transfers files directly on ephemeral GitHub Actions runners (`Aria2c`, `rclone`, `yt-dlp`, `FFmpeg`, `Kurigram MTProto`, `gh` CLI) without requiring any always-on VPS.

```mermaid
flowchart LR
    U["Telegram User / Group"] -->|"Webhook"| CF["Cloudflare Worker + StateDO"]
    CF -->|"workflow_dispatch"| GA["GitHub Actions Runner (ubuntu-latest)"]
    GA -->|"Progress / State RPC"| CF
    GA -->|"Downloads"| SRC["HTTP / GDrive / Telegram / yt-dlp / Gofile / Pixeldrain / SourceForge"]
    GA -->|"Uploads"| DST["Google Drive / Telegram Leech / Gofile / GitHub Releases"]
```

---

## Key Features

### Multi-Destination Uploads
- **Google Drive (`/login`)**
  - OAuth2 personal Drive connection working across both DMs and authorized groups.
  - Server-side Drive API v3 copy/folder cloning when transferring Drive → Drive without using runner bandwidth.
  - Duplicate policy selection (`Rename`, `Overwrite`, `Skip`), auto-share link toggle, and interactive Drive folder browser (`/setdldir`).
  - Automatic IPv4 direct chunked resumable Drive upload fallback if `rclone` encounters Google `HTTP 429` rate limits.
  - **Shared Group Temp Storage (`GC_Temp_5Days`):** Guest users in approved groups can mirror without linking personal Drive; uploads expire automatically after **5 days**, with one-click owner approval for permanent storage (`<= 50 GiB`).
- **Telegram Leech (`/l`, `/leech`)**
  - High-speed MTProto uploads via **Kurigram** (`kuricrypt` + `uvloop` + pooled DC media sessions + concurrent part pre-uploading).
  - Supports **Media** mode (auto-extracted FFmpeg duration, dimensions, and thumbnails with streaming playback) and **Document** mode.
  - Automatically splits files `>= 2000 MiB` into `1950 MiB` 7z volumes.
  - Includes a `Delete Now` / `Delete File(s)` control (and 30-minute auto-delete scheduling in private DMs).
- **Gofile (Temp)**
  - Guest uploads requiring no account login (`100 GB` download quota / `10 days` idle retention).
- **GitHub Releases (`/ghlogin`)**
  - Connects via user GitHub PAT, lets you pick a repository inline, configure release Tag/Title/Notes/Draft/Prerelease, and publishes assets via `gh` CLI (splitting assets `>= 2000 MiB` into `1950 MiB` 7z volumes).

### Supported Sources
- **Direct Links & Batches:** Multi-connection `Aria2c v1.37.0` (`-x16 -s16`) with geo-CDN `sourceUrl` fallback recovery, HTTP redirect unwrapping, and `.txt` / multi-URL batch queues (up to `50` links).
- **yt-dlp + gallery-dl Social Media (`youtube.com`, `youtu.be`, Instagram, Facebook, TikTok, X/Twitter, Twitch, Vimeo, Reddit, SoundCloud, etc.):**
  - **YouTube Long Videos & Playlists:** Warm-runner pre-probing (`ytdl_probe` mode) fetches live format variants (`4K` / `2K` / `1080p` / `720p` / `480p` / `240p` + `FLAC` / `320kbps MP3`), exact/estimated sizes, channel & description preview, and clean 16:9 fill-cropped thumbnails — plus trim ranges, subtitles, SponsorBlock removal, metadata embedding, and automatic **5-hour slicing + FFmpeg concat merge** for VODs longer than 5 hours.
  - **YouTube Shorts & Other Streaming Platforms:** Automatically bypasses the options menu and launches immediately, uploading `< 2000 MiB` files straight to **Telegram Leech (Media)** and `>= 2000 MiB` files to **Gofile** (unless explicitly triggered with `/leech`).
  - **Instagram & TikTok Posts (Reels, Videos, Photos, Carousels & Slideshows):** Uses `yt-dlp` and `gallery-dl` (with `.webp` → `.jpg` conversion via FFmpeg) so both video reels and multi-photo Instagram `/p/...` carousels or TikTok `/photo/...` slideshows are downloaded and sent as viewable Telegram media.
- **Google Drive Links:** Single files and recursive folders, including public fallback downloads when unauthenticated.
- **Telegram Media & `t.me` Posts:** Forwarded/replied files up to **4 GB** downloaded over MTProto via Kurigram.
- **Gofile:** Files and recursive folders via Gofile API with `1 MiB` chunked multi-try streaming.
- **Mega.nz:** Public files (`/file/<id>#<key>` & legacy `#!`) and folders (`/folder/<id>#<key>` & `#F!`, including subfolder and `/folder/.../file/<nodeId>` links) with Cloudflare Web Crypto metadata inspection (`g.api.mega.co.nz/cs`) and `megatools` CLI + Python AES-CTR fallback downloading.
- **Pixeldrain:** Files (`/u/`), lists (`/l/`), and filesystems (`/d/`) across all 7 official domains (`pixeldrain.com`, `pixeldrain.net`, `pixeldra.in`, `pixeldrain.nl`, `pixeldrain.biz`, `pixeldrain.tech`, `pixeldrain.dev`) with automatic `.net` → `.com` fallback, SHA-256 checks, and optional API key support (`-x4` guest / `-x8` authenticated).
- **SourceForge:** Direct files, `/latest`, folders, and Cloudflare-challenged mirror pages via cookie-jar fallback resolution.

### Archive Processing & Live Telemetry
- **Extract & Create ZIP:** Extract `.zip`, `.7z`, `.rar`, `.tar.*` (with password & file filter selection) or package single/batch items into `.zip` archives on the runner before upload.
- **Live Status Card:** Coalesced non-blocking updates showing progress bar, bytes processed, speed, ETA, active engine, CPU/RAM/disk usage, runner network Rx/Tx, and `/cancel_<job_id>`.

---

## Bot Commands

| Command | Scope | Description |
| :--- | :--- | :--- |
| `/start` | DM / Group | Open welcome screen & account status |
| `/help` | DM / Group | Display interactive command & storage guide |
| `/m <url>` / `/mirror` | DM / Group | Mirror URLs, batches, Drive/Gofile/Pixeldrain/SourceForge links, or replied TG media |
| `/l <url>` / `/leech` | DM / Group | Leech links or replied media directly to Telegram |
| `/yt <url>` / `/ytdl` | DM / Group | Download media/playlists with `yt-dlp` |
| `/login` / `/logout` | DM / Group | Connect or unlink personal Google Drive via OAuth2 |
| `/ghlogin` / `/ghlogout` | DM | Connect or unlink a GitHub PAT for GitHub Release uploads |
| `/setdldir` | DM / Group | Browse and set your default Google Drive upload folder |
| `/settings` | DM / Group | Configure default destination, Leech mode, ButtonMode, Auto Share, duplicates & `yt-dlp` presets |
| `/tasks` / `/status` | DM / Group | View active jobs (`/status @user` in DM gives Owner telemetry) |
| `/history` | DM / Group | View recent completed transfers |
| `/clear` | DM / Group | Delete tracked bot messages in the current chat |
| `/reqgroup` | Admin / Group | Request Owner approval for a group or channel |
| `/leave [id \| @user \| name]` | Admin / Group | Make the bot leave a specific group or channel (or open interactive DM picker) |
| `/admin`, `/auth`, `/unauth`, `/authorize` | Owner | Manage admins and approved groups/channels |

> **Group Behavior:** Bare links sent in approved groups trigger a **Download This / Ignore** prompt (or run immediately with `/m`, `/l`, or `/yt`). Plain forwarded media without `/m` / `/l` (unless its caption contains a link) is ignored, while in private DMs bare URLs and forwarded Telegram files start automatically.

---

## Repository Structure

```text
.
├── .github/workflows/mirror.yml   # GitHub Actions workflow (ubuntu-latest, tool setup, dispatch inputs)
├── runner/mirror_runner.py        # Python runner engine (downloads, archives, uploads, telemetry)
└── worker/
    ├── index.js                   # Cloudflare Worker webhook, UI menus, OAuth, API endpoints & cron jobs
    └── wrangler.toml              # Wrangler config (Durable Object StateDO, KV binding, cron triggers)
```

---

## Setup & Configuration

### 1. Cloudflare Worker (`worker/wrangler.toml`)
Configure your KV namespace (`SETTINGS_KV`), Durable Object (`StateDO`), and `[vars]` (`GITHUB_OWNER`, `GITHUB_REPO`, `GITHUB_WORKFLOW`, `WORKER_URL`), then set the required Worker secrets via Wrangler:

| Secret | Purpose |
| :--- | :--- |
| `TELEGRAM_BOT_TOKEN` | Telegram Bot API token from `@BotFather` |
| `OWNER_ID` | Telegram numeric user ID of the bot owner |
| `JOB_SECRET` | Shared Bearer secret authenticating runner ↔ Worker calls |
| `GOOGLE_CLIENT_ID` | Google Cloud OAuth2 Client ID (Drive API enabled) |
| `GOOGLE_CLIENT_SECRET` | Google Cloud OAuth2 Client Secret |
| `GITHUB_PAT` | GitHub PAT with `repo` + `workflow` scope to trigger and clean up runs |

Deploy the Worker and register your Telegram webhook to `<WORKER_URL>`:

```bash
npx wrangler deploy
```

**Automated Worker Crons (defined in `worker/wrangler.toml`):**
- `0 */6 * * *` — Cleans up expired 5-day temporary group Drive uploads.
- `30 18 * * *` — Cleans up old completed/cancelled GitHub Actions workflow runs daily.

### 2. GitHub Actions Repository Secrets
Add the following secrets under **Settings → Secrets and variables → Actions**:

| Secret | Required | Purpose |
| :--- | :--- | :--- |
| `JOB_SECRET` | Yes | Must match the Worker `JOB_SECRET` |
| `TELEGRAM_BOT_TOKEN` | Yes | Used by runner status updates and Kurigram uploads |
| `TELEGRAM_API_ID` | Yes | Telegram API ID for Kurigram MTProto transfers |
| `TELEGRAM_API_HASH` | Yes | Telegram API Hash for Kurigram MTProto transfers |
| `YTDL_COOKIES` | Optional | Netscape or JSON cookies (plain or base64) for `yt-dlp` authentication |
| `PIXELDRAIN_API_KEY` | Optional | Enables `8x` connections and user quota on Pixeldrain downloads |

---

## Security Notes
- No credentials or OAuth tokens are stored in this repository.
- User tokens are isolated inside Cloudflare Durable Object / KV storage; Google access tokens are minted on demand and exposed only to an ephemeral local loopback endpoint for `rclone` during the job.
- Runner logs automatically mask all injected tokens, secrets, passwords, cookies, and API keys via `::add-mask::` and output redaction.
