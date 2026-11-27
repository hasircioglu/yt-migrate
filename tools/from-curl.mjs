#!/usr/bin/env node
/**
 * Build session.json from a DevTools "Copy as cURL" dump.
 *
 * Usage:
 *   pbpaste | node tools/from-curl.mjs --out session.json
 *   node tools/from-curl.mjs --in dump.txt --out session.json --authuser 0
 *
 * The dump must be a request to /youtubei/v1/... so it carries the client
 * version and CSRF token. Cookie values are never printed.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { normalizeCookies, YOUTUBE_ORIGIN } from "../src/innertube.mjs";

const HELP = `from-curl - create a yt-migrate session file from a "Copy as cURL" dump

Usage:
  curl-or-devtools-dump | node tools/from-curl.mjs [options]
  node tools/from-curl.mjs --in dump.txt [options]

Options:
  --in <file>       Read the dump from a file instead of stdin
  --out <file>      Write session.json to this file (default: print to stdout)
  --authuser <n>    YouTube account index (default: x-goog-authuser header or 0)
  --help, -h        Show this help

How to get a dump:
  DevTools -> Network -> any request whose URL contains /youtubei/v1/
  -> right click -> Copy -> Copy as cURL

Keep the resulting file private: it contains live account cookies.
`;

async function main(argv) {
  const options = parseArgs(argv);
  if (options.help) {
    console.log(HELP);
    return 0;
  }

  const input = options.input ? await readFile(options.input, "utf8") : await readStdin();
  if (!input.trim()) {
    throw new Error("No curl command received on stdin. Pipe a DevTools \"Copy as cURL\" dump into this tool.");
  }

  const session = sessionFromCurl(input, { authUser: options.authUser });
  const json = `${JSON.stringify(session, null, 2)}\n`;

  if (options.out) {
    const target = resolve(options.out);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, json, { mode: 0o600 });
    console.error(`Session written to ${target} (${session.cookies.length} cookies).`);
    console.error("Keep this file private: it contains live account cookies.");
  } else {
    process.stdout.write(json);
  }

  return 0;
}

function sessionFromCurl(input, { authUser }) {
  const cleaned = input
    .trim()
    .replace(/^\$\s+/, "")
    .replace(/\\\r?\n/g, " ")
    .replace(/\^\r?\n/g, " ");
  const tokens = tokenize(cleaned);

  if (!tokens.length || !/(^|[\\/])curl(\.exe)?$/i.test(tokens[0])) {
    throw new Error('Input does not look like a curl command. In DevTools use "Copy" -> "Copy as cURL".');
  }

  let url = null;
  let body = null;
  let cookieString = null;
  const headers = new Map();

  for (let index = 1; index < tokens.length; ) {
    const token = tokens[index];

    const header = takeOption(tokens, index, ["-H", "--header"]);
    if (header) {
      setHeader(headers, header.value);
      index = header.next;
      continue;
    }

    const cookie = takeOption(tokens, index, ["-b", "--cookie"]);
    if (cookie) {
      cookieString = cookie.value;
      index = cookie.next;
      continue;
    }

    const data = takeOption(tokens, index, [
      "-d",
      "--data",
      "--data-raw",
      "--data-binary",
      "--data-ascii",
      "--data-urlencode",
    ]);
    if (data) {
      body = data.value;
      index = data.next;
      continue;
    }

    if (!url && /^https?:\/\//i.test(token)) {
      url = token;
      index += 1;
      continue;
    }

    index += 1;
  }

  if (!url) throw new Error("No URL found in the curl dump.");
  const parsedUrl = new URL(url);
  if (!/(^|\.)youtube\.com$/i.test(parsedUrl.hostname)) {
    throw new Error(`Expected a youtube.com URL, got ${parsedUrl.hostname}.`);
  }

  const cookieValue = cookieString ?? headers.get("cookie");
  const cookies = normalizeCookies(cookieValue);
  if (!cookies.length) {
    throw new Error("No cookies found in the curl dump. Copy a request from a signed-in YouTube tab.");
  }

  let bodyJson = null;
  if (body) {
    try {
      bodyJson = JSON.parse(body);
    } catch {
      bodyJson = null;
    }
  }

  const clientVersion = headers.get("x-youtube-client-version") ?? bodyJson?.context?.client?.clientVersion;
  if (!clientVersion) {
    throw new Error(
      "Could not find a YouTube client version. Copy an InnerTube request (its URL contains /youtubei/v1/) instead of a page load.",
    );
  }

  const xsrf = headers.get("x-goog-csrf-token");
  if (!xsrf) {
    console.error(
      "Warning: no x-goog-csrf-token header found; write requests (migrate) will likely fail. " +
        "Copy an InnerTube request instead of a page load.",
    );
  }

  const visitorData =
    headers.get("x-goog-visitor-id") ??
    bodyJson?.context?.client?.visitorData ??
    parsedUrl.searchParams.get("visitorData");

  const headerAuthUser = Number(headers.get("x-goog-authuser"));
  const sessionIndex = Number.isInteger(authUser)
    ? authUser
    : Number.isInteger(headerAuthUser) && headerAuthUser >= 0
      ? headerAuthUser
      : 0;

  const ytcfg = { INNERTUBE_CLIENT_VERSION: String(clientVersion) };
  if (xsrf) ytcfg.XSRF_TOKEN = xsrf;
  if (visitorData) ytcfg.VISITOR_DATA = String(visitorData);

  const hl = bodyJson?.context?.client?.hl;
  const gl = bodyJson?.context?.client?.gl;
  if (hl) ytcfg.hl = hl;
  if (gl) ytcfg.gl = gl;
  ytcfg.SESSION_INDEX = String(sessionIndex);

  return {
    cookies: cookies.map(({ name, value }) => ({ name, value })),
    ytcfg,
    origin: YOUTUBE_ORIGIN,
    authUser: sessionIndex,
    savedAt: new Date().toISOString(),
  };
}

function takeOption(tokens, index, names) {
  const token = tokens[index];
  for (const name of names) {
    if (token === name) {
      const value = tokens[index + 1];
      if (value === undefined) throw new Error(`Missing value for ${name}`);
      return { value, next: index + 2 };
    }
    if (token.startsWith(`${name}=`)) {
      return { value: token.slice(name.length + 1), next: index + 1 };
    }
  }
  return null;
}

function setHeader(headers, raw) {
  const colon = raw.indexOf(":");
  if (colon <= 0) throw new Error(`Malformed header in the curl dump: ${raw}`);
  headers.set(raw.slice(0, colon).trim().toLowerCase(), raw.slice(colon + 1).trim());
}

/**
 * Split a shell command into tokens. Handles '...', "..." (with backslash
 * escapes) and the $'...' ANSI-C quoting Chrome uses for JSON bodies.
 */
function tokenize(input) {
  const tokens = [];
  let current = "";
  let quote = null;
  let index = 0;

  const push = () => {
    if (current !== "") {
      tokens.push(current);
      current = "";
    }
  };

  while (index < input.length) {
    const char = input[index];

    if (quote) {
      if (char === quote) {
        quote = null;
        index += 1;
        continue;
      }
      if (char === "\\" && quote === '"' && index + 1 < input.length) {
        current += input[index + 1];
        index += 2;
        continue;
      }
      current += char;
      index += 1;
      continue;
    }

    if (char === "$" && input[index + 1] === "'") {
      quote = "'";
      index += 2;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      index += 1;
      continue;
    }
    if (char === "\\" && index + 1 < input.length) {
      current += input[index + 1];
      index += 2;
      continue;
    }
    if (/\s/.test(char)) {
      push();
      index += 1;
      continue;
    }

    current += char;
    index += 1;
  }

  push();
  return tokens;
}

function parseArgs(argv) {
  const options = { out: null, input: null, authUser: undefined, help: false };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "-h" || arg === "--help") {
      options.help = true;
      continue;
    }

    const equals = arg.startsWith("--") ? arg.indexOf("=") : -1;
    const name = equals === -1 ? arg : arg.slice(0, equals);
    const inline = equals === -1 ? undefined : arg.slice(equals + 1);

    if (name === "--out" || name === "--in" || name === "--authuser") {
      const value = inline ?? argv[(index += 1)];
      if (value === undefined || value === "") throw new Error(`${name} requires a value`);

      if (name === "--out") options.out = value;
      else if (name === "--in") options.input = value;
      else {
        const parsed = Number(value);
        if (!Number.isInteger(parsed) || parsed < 0) throw new Error("--authuser must be an integer of at least 0");
        options.authUser = parsed;
      }
      continue;
    }

    throw new Error(`Unknown option: ${arg}`);
  }

  return options;
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

main(process.argv.slice(2))
  .then((code) => {
    process.exitCode = code ?? 0;
  })
  .catch((error) => {
    process.stderr.write(`Error: ${error?.message ?? error}\n`);
    process.exitCode = 1;
  });
