#!/usr/bin/env node
/**
 * yt-migrate command line interface.
 *
 * Argument parsing is hand-rolled on purpose: the package has zero runtime
 * dependencies and only needs a handful of flags.
 */
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { createClient, YOUTUBE_ORIGIN } from "./innertube.mjs";
import { grabSession } from "./cdp.mjs";
import { collectAccount } from "./collect.mjs";
import { migrate } from "./migrate.mjs";

const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));

const BOOLEAN_FLAGS = new Set(["help", "version", "dry-run", "skip-existing"]);
const VALUE_FLAGS = new Set(["session", "out", "from", "what", "rate", "authuser", "port"]);

const HELP = `yt-migrate ${pkg.version} - move a YouTube library between Google accounts

Usage:
  yt-migrate <command> [options]

Commands:
  session   Read cookies and ytcfg from a running Chrome tab (DevTools protocol)
  collect   Collect subscriptions, Watch Later, liked videos and playlists
  migrate   Copy collected data into the account behind a session file

Examples:
  yt-migrate session --port 9222 --authuser 0 --out session.json
  yt-migrate collect --session session.json --out source.json
  yt-migrate migrate --session session.json --from source.json --what subs,wl,playlists,likes

Options:
  --session <file>   Session file created by "session" or tools/from-curl.mjs
  --out <file>       Output file for "session" and "collect"
  --from <file>      Source data file created by "collect"
  --what <list>      Comma-separated sections: subs, wl, playlists, likes
                     (default: all four)
  --rate <ms>        Delay between write requests in milliseconds (default: 600)
  --dry-run          Show what would change; no write requests are sent
  --skip-existing    Skip items already present in the destination account
  --authuser <n>     YouTube account index (0, 1, ...); default: session value
  --port <n>         Chrome remote debugging port (default: 9222)
  --help, -h         Show this help
  --version, -V      Show the version

Workflow:
  1. Start Chrome with --remote-debugging-port=9222, signed in to the source
     account, and open https://www.youtube.com.
  2. Run "yt-migrate session --out source-session.json".
  3. Run "yt-migrate collect --session source-session.json --out source.json".
  4. Switch the browser to the destination account, open youtube.com again and
     create a second session: "yt-migrate session --out destination-session.json".
  5. Run "yt-migrate migrate --session destination-session.json --from source.json".

  Without a debugging port, copy any youtubei request from DevTools
  (Network -> right click -> Copy -> Copy as cURL) and run:
    pbpaste | node tools/from-curl.mjs --out session.json

Privacy:
  Session files contain live account cookies. Keep them private and never
  commit them to version control.
`;

class UsageError extends Error {}
class CliError extends Error {}

async function main(argv) {
  const flags = parseArgs(argv);

  if (flags.booleans.has("version")) {
    console.log(`yt-migrate ${pkg.version}`);
    return 0;
  }
  if (flags.booleans.has("help")) {
    console.log(HELP);
    return 0;
  }

  const command = flags.positional[0];
  if (!command) {
    console.log(HELP);
    return 0;
  }
  if (flags.positional.length > 1) throw usageError(`Unexpected argument: ${flags.positional[1]}`);

  switch (command) {
    case "session":
      return runSession(flags);
    case "collect":
      return runCollect(flags);
    case "migrate":
      return runMigrate(flags);
    default:
      throw usageError(`Unknown command: ${command}`);
  }
}

async function runSession(flags) {
  const port = integerOption(flags, "port", 9222, 1);
  if (port > 65535) throw usageError("--port must be 65535 or lower");
  const out = requireOption(flags, "out");
  const authUser = optionalInteger(flags, "authuser", 0);

  log(`Connecting to Chrome DevTools on 127.0.0.1:${port}...`);
  const { cookies, ytcfg } = await grabSession({ port, authUser, origin: YOUTUBE_ORIGIN });
  const session = {
    cookies,
    ytcfg,
    origin: YOUTUBE_ORIGIN,
    authUser: Number(ytcfg.SESSION_INDEX ?? authUser ?? 0),
    savedAt: new Date().toISOString(),
  };

  await writeJson(out, session);
  log(`Saved ${cookies.length} cookies for account index ${session.authUser} to ${resolve(out)}`);
  log("Keep this file private: it contains live account cookies.");
  return 0;
}

async function runCollect(flags) {
  const sessionPath = requireOption(flags, "session");
  const out = requireOption(flags, "out");
  const session = await loadSession(sessionPath);
  const authUser = optionalInteger(flags, "authuser", 0);
  const client = createClient({ ...session, authUser: authUser ?? session.authUser });

  const data = await collectAccount(client, { onProgress: progressReporter() });
  await writeJson(out, data);
  printCollectSummary(data, out);
  return 0;
}

async function runMigrate(flags) {
  const sessionPath = requireOption(flags, "session");
  const from = requireOption(flags, "from");
  const rate = numberOption(flags, "rate", 600, 0);
  const dryRun = flags.booleans.has("dry-run");
  const skipExisting = flags.booleans.has("skip-existing");
  const authUser = optionalInteger(flags, "authuser", 0);

  const session = await loadSession(sessionPath);
  const data = await loadSource(from);
  const client = createClient({ ...session, authUser: authUser ?? session.authUser });

  if (!dryRun && !session.ytcfg.XSRF_TOKEN) {
    warn("Warning: the session has no XSRF token; write requests will most likely fail. Create a new session.");
  }

  const whatValues = (flags.values.get("what") ?? [])
    .flatMap((value) => String(value).split(","))
    .map((value) => value.trim())
    .filter(Boolean);

  const result = await migrate(client, data, {
    what: whatValues.length ? whatValues : undefined,
    rate,
    dryRun,
    skipExisting,
    onProgress: progressReporter(),
  });

  printMigrateSummary(result);
  return result.failed > 0 ? 1 : 0;
}

async function loadSession(file) {
  const data = await readJson(file, {
    label: "Session file",
    missingHint:
      `Create one with "yt-migrate session --out ${file}" ` +
      `or "curl ... | node tools/from-curl.mjs --out ${file}".`,
  });

  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new CliError(`Session file has an unexpected shape: ${file}`);
  }
  if (!data.cookies || (typeof data.cookies !== "object" && typeof data.cookies !== "string")) {
    throw new CliError(`Session file is missing cookies: ${file}`);
  }
  if (!data.ytcfg || typeof data.ytcfg !== "object" || !data.ytcfg.INNERTUBE_CLIENT_VERSION) {
    throw new CliError(`Session file is missing ytcfg.INNERTUBE_CLIENT_VERSION: ${file}`);
  }

  const fromYtcfg = Number(data.ytcfg.SESSION_INDEX);
  const authUser =
    Number.isInteger(data.authUser) && data.authUser >= 0
      ? data.authUser
      : Number.isInteger(fromYtcfg) && fromYtcfg >= 0
        ? fromYtcfg
        : 0;

  return {
    cookies: data.cookies,
    ytcfg: data.ytcfg,
    origin: typeof data.origin === "string" ? data.origin : YOUTUBE_ORIGIN,
    authUser,
  };
}

async function loadSource(file) {
  const data = await readJson(file, {
    label: "Source file",
    missingHint: `Create it with "yt-migrate collect --session <session> --out ${file}".`,
  });
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new CliError(`Source file has an unexpected shape: ${file}`);
  }
  return data;
}

async function readJson(file, { label, missingHint }) {
  let raw;
  try {
    raw = await readFile(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") throw new CliError(`${label} not found: ${file}\n${missingHint}`);
    throw new CliError(`Cannot read ${label.toLowerCase()} ${file}: ${error.message}`);
  }
  try {
    return JSON.parse(raw);
  } catch {
    throw new CliError(`${label} is not valid JSON: ${file}`);
  }
}

async function writeJson(file, value) {
  const target = resolve(file);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
}

function printCollectSummary(data, out) {
  const counts = data.counts ?? {};
  console.log("\nCollected data");
  printTable(["Section", "Items"], [
    ["Subscriptions", counts.subscriptions ?? 0],
    ["Playlists", counts.playlists ?? 0],
    ["Playlist videos", counts.playlistVideos ?? 0],
    ["Watch Later", counts.watchLater ?? 0],
    ["Liked videos", counts.liked ?? 0],
  ]);
  console.log(`\nSaved to ${resolve(out)}`);
  if (data.warnings?.length) {
    console.log(`Warnings: ${data.warnings.length} (see the "warnings" array in the file)`);
  }
}

function printMigrateSummary(result) {
  const rows = [];
  const add = (scope, label) =>
    rows.push([label, result.added[scope] ?? 0, result.skipped[scope] ?? 0, failedFor(result.errors, scope)]);

  if (result.what.includes("subs")) add("subscriptions", "Subscriptions");
  if (result.what.includes("wl")) add("watchLater", "Watch Later");
  if (result.what.includes("likes")) add("likes", "Liked videos");
  if (result.what.includes("playlists")) {
    add("playlists", "Playlists");
    add("playlistVideos", "Playlist videos");
  }

  const sum = (key) => Object.values(result[key]).reduce((total, value) => total + value, 0);
  rows.push(["Total", sum("added"), sum("skipped"), result.failed]);

  console.log(`\nMigration summary${result.dryRun ? " (dry run - no write requests sent)" : ""}`);
  printTable(["Category", "Added", "Skipped", "Failed"], rows);
  console.log(`\nWarnings: ${result.warnings.length}`);
  if (result.errors.length) {
    console.error(`\nErrors (${result.failed} item${result.failed === 1 ? "" : "s"}):`);
    for (const error of result.errors.slice(0, 20)) {
      console.error(`- ${error.scope} ${error.target}: ${error.message}`);
    }
    if (result.errors.length > 20) console.error(`- ... and ${result.errors.length - 20} more`);
  }
}

function printTable(headers, rows) {
  const widths = headers.map((header, index) =>
    Math.max(header.length, ...rows.map((row) => String(row[index] ?? "").length)),
  );
  const format = (cells) =>
    cells
      .map((cell, index) => (index === 0 ? String(cell).padEnd(widths[index]) : String(cell).padStart(widths[index])))
      .join("  ");

  console.log(format(headers));
  console.log(widths.map((width) => "-".repeat(width)).join("  "));
  for (const row of rows) console.log(format(row));
}

function failedFor(errors, scope) {
  return errors.filter((error) => error.scope === scope).reduce((sum, error) => sum + (error.count ?? 1), 0);
}

function progressReporter() {
  let lastPhase = "";
  let lastAt = 0;
  return (event) => {
    if (!event?.message) return;
    const now = Date.now();
    if (event.phase !== lastPhase) {
      lastPhase = event.phase;
      lastAt = now;
      process.stderr.write(`${event.message}\n`);
      return;
    }
    if (now - lastAt < 800) return;
    lastAt = now;
    process.stderr.write(`${event.message}\n`);
  };
}

function parseArgs(argv) {
  const values = new Map();
  const booleans = new Set();
  const positional = [];

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--") {
      positional.push(...argv.slice(index + 1));
      break;
    }
    if (arg === "-h") {
      booleans.add("help");
      continue;
    }
    if (arg === "-V") {
      booleans.add("version");
      continue;
    }
    if (arg.startsWith("--")) {
      const equals = arg.indexOf("=");
      const name = equals === -1 ? arg.slice(2) : arg.slice(2, equals);
      const inline = equals === -1 ? undefined : arg.slice(equals + 1);

      if (BOOLEAN_FLAGS.has(name)) {
        if (inline !== undefined) throw usageError(`--${name} does not take a value`);
        booleans.add(name);
        continue;
      }
      if (VALUE_FLAGS.has(name)) {
        const value = inline ?? argv[(index += 1)];
        if (value === undefined || value === "") throw usageError(`--${name} requires a value`);
        if (!values.has(name)) values.set(name, []);
        values.get(name).push(value);
        continue;
      }
      throw usageError(`Unknown option: --${name}`);
    }
    if (arg.startsWith("-") && arg !== "-") throw usageError(`Unknown option: ${arg}`);
    positional.push(arg);
  }

  return { values, booleans, positional };
}

function requireOption(flags, name) {
  const value = flags.values.get(name)?.at(-1);
  if (!value) throw usageError(`Missing required option --${name}`);
  return value;
}

function optionalInteger(flags, name, minimum) {
  if (!flags.values.has(name)) return undefined;
  return integerOption(flags, name, minimum, minimum);
}

function integerOption(flags, name, fallback, minimum) {
  const raw = flags.values.get(name)?.at(-1);
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < minimum) {
    throw usageError(`--${name} must be an integer of at least ${minimum}`);
  }
  return value;
}

function numberOption(flags, name, fallback, minimum) {
  const raw = flags.values.get(name)?.at(-1);
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < minimum) {
    throw usageError(`--${name} must be a number of at least ${minimum}`);
  }
  return value;
}

function usageError(message) {
  return new UsageError(message);
}

function log(message) {
  console.log(message);
}

function warn(message) {
  console.error(message);
}

main(process.argv.slice(2))
  .then((code) => {
    process.exitCode = code ?? 0;
  })
  .catch((error) => {
    if (error instanceof UsageError) {
      process.stderr.write(`Error: ${error.message}\nTry "yt-migrate --help".\n`);
      process.exitCode = 2;
    } else {
      process.stderr.write(`Error: ${error?.message ?? error}\n`);
      process.exitCode = 1;
    }
  });
