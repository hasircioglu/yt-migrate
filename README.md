![yt-migrate — move your YouTube library between accounts](docs/banner.svg)

# yt-migrate

Move your YouTube subscriptions, Watch Later list, playlists, and likes between accounts using a local browser session.

[![Node.js >= 20](https://img.shields.io/badge/node-%3E%3D20-339933?logo=nodedotjs&logoColor=white)](https://nodejs.org/)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Dependencies: 0](https://img.shields.io/badge/dependencies-0-brightgreen.svg)](#requirements)

## Why

Switching YouTube accounts means leaving years of curation behind. YouTube has no export button for your library: subscriptions, Watch Later, playlists, and likes are tied to the account that created them.

yt-migrate reads the library you can already see in a signed-in browser and replays the same actions on a second account. It uses the web client's own endpoints, not the official Data API, so there is no OAuth client to register and no API quota to manage.

## How it works

```mermaid
flowchart LR
    A["Chrome<br/>remote debugging"] -->|CDP| B["session.json<br/>cookies + ytcfg"]
    B --> C["collect<br/>page the source library"]
    C --> D["source.json"]
    D --> E["migrate<br/>rate-limited writes"]
    E --> F["YouTube<br/>target account"]
```

1. **Session** — connects to Chrome over the DevTools Protocol and saves the cookies plus `ytcfg` values needed to sign requests.
2. **Collect** — pages through the source account's library with YouTube's `browse` endpoint and writes a portable JSON file.
3. **Migrate** — switches to the target account's session and replays adds, creates, subscribes, and likes, one request at a time.

Nothing runs on a server. The only network calls go to YouTube and to Chrome on localhost. If your Markdown viewer does not render Mermaid, see the static version in [docs/flow.svg](docs/flow.svg).

## Requirements

- **Node.js 22 or newer is recommended.** Node.js 20 also works when started with `--experimental-websocket`. The CLI uses the built-in global `fetch` and `WebSocket`, so it has no npm dependencies.
- **Google Chrome or Chromium**, signed in to YouTube, started with remote debugging enabled.
- **A stable network path to YouTube.** Corporate proxies or VPNs may interfere with YouTube requests.
- **Accounts you own.** Both the source and the target account must be able to perform normal writes (subscribe, like, create playlists).

On Node.js 20, invoke the script through `node` so the flag is applied:

```bash
node --experimental-websocket src/cli.mjs session --port 9222 --authuser 0 --out session.json
```

The `yt-migrate` shim cannot enable the flag for you. Node.js 22 and newer have WebSocket enabled by default.

Chrome must stay open while the `session` command runs. If Chrome is already running without the flag, quit it and start it again with remote debugging:

```bash
# macOS
open -a "Google Chrome" --args --remote-debugging-port=9222

# Linux
google-chrome --remote-debugging-port=9222
```

## Install

Clone the repository, then register the command locally:

```bash
cd yt-migrate
npm link
```

`npm link` only creates the `yt-migrate` shim; it installs no packages. If you prefer not to link, run the CLI directly:

```bash
node src/cli.mjs --help
```

### Without the npm registry

You do not need an npm account or a published package. Install straight from GitHub:

```bash
npx --yes github:hasircioglu/yt-migrate --help
npm i -g github:hasircioglu/yt-migrate
```

Or install the packaged tarball attached to the release:

```bash
npm i -g https://github.com/hasircioglu/yt-migrate/releases/download/v0.1.0/yt-migrate-0.1.0.tgz
```

## Quick start

The migration uses two sessions: one for reading the source account, one for writing to the target. Take the first session while the **source** account is active, then switch accounts in Chrome and take a fresh session before migrating.

```bash
# 1. Signed in to the source account
yt-migrate session --port 9222 --authuser 0 --out session.json
yt-migrate collect --session session.json --out source.json

# 2. Switch Chrome to the target account, then refresh the session
yt-migrate session --port 9222 --authuser 0 --out session.json

# 3. Preview the writes, then run them
yt-migrate migrate --session session.json --from source.json --dry-run
yt-migrate migrate --session session.json --from source.json --what subs,wl,playlists,likes
```

Reusing `session.json` overwrites the source session. That is safe once `source.json` has been collected. Use a different filename if you want to keep both sessions.

`--authuser` is the account index in the active browser profile: `0` for the first account, `1` for the second, and so on. If the wrong account is picked up, check the value and try again.

Example output, abridged:

```text
$ yt-migrate collect --session session.json --out source.json
Collected data
Section           Items
----------------  -----
Subscriptions     45
Playlists         12
Playlist videos   120
Watch Later       80
Liked videos      43

Saved to /path/to/source.json

$ yt-migrate migrate --session session.json --from source.json --dry-run
Migration summary (dry run - no write requests sent)
Category          Added  Skipped  Failed
----------------  -----  -------  ------
Subscriptions        45        0       0
Watch Later          80        0       0
Liked videos         43        0       0
Playlists            12        0       0
Playlist videos     120        0       0
Total               300        0       0

Warnings: 0
```

A real run prints the same summary without the `(dry run - no write requests sent)` suffix. Errors, if any, are written to stderr as `- <scope> <target>: <message>`.

## Commands

| Command | Option | Description |
| --- | --- | --- |
| `session` | `--port <port>` | DevTools Protocol port exposed by Chrome, for example `9222`. |
| | `--authuser <n>` | YouTube account index in the browser profile, for example `0`. |
| | `--out <file>` | Session file to write, for example `session.json`. |
| `collect` | `--session <file>` | Session file produced by `session`. |
| | `--out <file>` | Library JSON to write, for example `source.json`. |
| `migrate` | `--session <file>` | Session for the **target** account. |
| | `--from <file>` | Library JSON produced by `collect`. |
| | `--what <list>` | Comma-separated sections: `subs`, `wl`, `playlists`, `likes`. Omit to migrate all four. |
| | `--rate <ms>` | Delay between write requests in milliseconds. Default: `600`. |
| | `--dry-run` | Print the plan without sending any write request. |
| | `--skip-existing` | Skip items that already exist on the target. |
| _(global)_ | `--help` | Print usage. |
| | `--version` | Print the version. |

## What can be migrated

| Section | `--what` key | What happens |
| --- | --- | --- |
| Subscriptions | `subs` | Subscribes the target account to the same channels. Subscriber counts are not transferred, only your subscriptions. |
| Watch Later | `wl` | Adds the same videos to the target account's Watch Later playlist. |
| Playlists | `playlists` | Recreates each playlist as a **private** playlist and adds its videos in their collected order. Descriptions and cover images are not carried over. |
| Likes | `likes` | Likes the same videos on the target account. |

Items that no longer exist, are private, or are blocked in your region cannot be read from the source, so they cannot be migrated.

## What cannot be migrated

- **Watch history.** yt-migrate does not read or write it; history is account activity rather than a portable library.
- **Comments, posts, and community activity.**
- **Account data.** Profile, email, channel ownership, branding, settings, monetization, memberships, and purchases stay where they are.
- **Recommendation state.** "Not interested" feedback, watch progress, and personalized recommendations do not transfer.
- **Playlist metadata** beyond name and videos, such as descriptions, cover art, and collaboration settings.
- **Private, deleted, or region-blocked videos** that the source account cannot access.
- **Downloads and offline copies.**

## Safety & rate limits

Writes are sequential and spaced by `--rate`, which defaults to **600 ms** between requests. That keeps a run slow on purpose: a large library can take a while, and rushing it is the fastest way to trigger throttling or an account restriction.

- `--dry-run` sends **zero** write requests. It resolves what would be added and prints the plan, so use it first on any new account pair.
- `--rate` changes the gap between writes. Values below the default increase the risk of HTTP 429 responses and account restrictions; they do not make a run safer.
- A request that returns HTTP `401` or a `STATUS_FAILED` status is retried twice with backoff. If it still fails, the item is recorded in the error list, reported at the end, and the run continues.
- If every request starts returning `401`, the session is stale or belongs to the wrong account. Stop the run, sign in again, and take a new session instead of retrying.
- Google may restrict accounts that perform unusually large bursts of automated actions. Migrate one section at a time, keep the default rate, and avoid running multiple migrations concurrently.
- Use yt-migrate only with accounts you own and in line with YouTube's Terms of Service. Automated writes can carry account risk; you accept that risk by running the tool.

## Privacy

- **Cookies stay local.** `session.json` contains live YouTube cookies; treat it like a password. It is written only to the path you choose and is never uploaded by the CLI.
- **Session files are ignored by git.** `.gitignore` covers `session.json` and `*.session.json`. For extra safety, run `chmod 600 session.json` and never paste its contents into an issue.
- **Collected data is personal.** `source.json` contains video IDs, titles, playlist names, and channel names. Keep it out of commits; writing outputs under `data/` is ignored by default.
- **No telemetry.** There is no analytics, crash reporting, or phone-home request. The only outbound traffic goes to YouTube endpoints, plus DevTools traffic to Chrome on localhost.
- **Easy to revoke.** Delete the session file, or sign out of YouTube in Chrome, when you are done.

## Limitations

- **Undocumented API.** The CLI uses YouTube's private InnerTube endpoints, the same ones the web player uses. They can change without notice and break collection or migration; there is no compatibility guarantee.
- **Best-effort duplicate detection.** `--skip-existing` avoids obvious repeats, but same-name playlists and partially migrated runs can still produce duplicates. Review the target account after a run.
- **No resume checkpoint.** An interrupted run is restarted from the beginning; combine it with `--skip-existing` to reduce repeated work.
- **Playlists are created private.** You can change their visibility manually after migration.
- **One target per run.** There is no batch mode for several source or target accounts, and no scheduling.
- **Browser session required.** There is no OAuth flow by design. A headless-only setup without a signed-in Chrome profile will not work.

## License

Released under the [MIT License](LICENSE). Contributions are welcome; see [CONTRIBUTING.md](CONTRIBUTING.md).

yt-migrate is an independent project and is not affiliated with, endorsed by, or sponsored by Google or YouTube.
