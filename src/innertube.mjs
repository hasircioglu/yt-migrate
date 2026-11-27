/**
 * Minimal InnerTube client for the YouTube web app.
 *
 * All requests are authenticated with the same cookies and CSRF values the
 * browser uses, so an existing session can be reused without OAuth setup.
 */
import { createHash } from "node:crypto";

/** Public YouTube origin. Also the origin used when hashing SAPISID. */
export const YOUTUBE_ORIGIN = "https://www.youtube.com";

const API_PATH = "/youtubei/v1";
const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_RETRIES = 2;
const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

/**
 * Turn a cookie jar (header string, CDP cookie array or plain object) into a
 * de-duplicated `{name, value}[]` list. First occurrence of a name wins.
 */
export function normalizeCookies(cookies) {
  const list = [];

  if (typeof cookies === "string") {
    for (const part of cookies.split(";")) {
      const entry = part.trim();
      if (!entry) continue;
      const eq = entry.indexOf("=");
      if (eq <= 0) continue;
      list.push({ name: entry.slice(0, eq).trim(), value: entry.slice(eq + 1).trim() });
    }
  } else if (Array.isArray(cookies)) {
    for (const cookie of cookies) {
      if (!cookie?.name || cookie.value == null) continue;
      list.push({ name: String(cookie.name), value: String(cookie.value) });
    }
  } else if (cookies && typeof cookies === "object") {
    for (const [name, value] of Object.entries(cookies)) {
      if (value == null) continue;
      list.push({ name, value: String(value) });
    }
  }

  const byName = new Map();
  for (const cookie of list) {
    if (!byName.has(cookie.name)) byName.set(cookie.name, cookie);
  }
  return [...byName.values()];
}

/** Serialize a cookie jar into a `Cookie:` header value. */
export function cookieHeader(cookies) {
  return normalizeCookies(cookies)
    .map(({ name, value }) => `${name}=${value}`)
    .join("; ");
}

/** Build the `SAPISIDHASH <timestamp>_<sha1>` header value for an origin. */
export function sapisidHash(sapisid, origin = YOUTUBE_ORIGIN) {
  if (!sapisid) throw new Error("sapisidHash: missing SAPISID cookie value");
  const timestamp = Math.floor(Date.now() / 1000);
  const digest = createHash("sha1")
    .update(`${timestamp} ${sapisid} ${origin}`)
    .digest("hex");
  return `SAPISIDHASH ${timestamp}_${digest}`;
}

/** Extract a video id from a YouTube URL (or accept a bare id). */
export function videoIdFromUrl(url) {
  if (typeof url !== "string") return null;
  const input = url.trim();
  if (!input) return null;
  if (VIDEO_ID_RE.test(input)) return input;

  const candidate = input.startsWith("/")
    ? `${YOUTUBE_ORIGIN}${input}`
    : /^[a-z][a-z0-9+.-]*:\/\//i.test(input)
      ? input
      : `https://${input}`;

  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    return null;
  }

  const host = parsed.hostname.toLowerCase();
  const isYouTube =
    host === "youtube.com" ||
    host.endsWith(".youtube.com") ||
    host === "youtu.be" ||
    host.endsWith(".youtu.be") ||
    host === "youtube-nocookie.com" ||
    host.endsWith(".youtube-nocookie.com");
  if (!isYouTube) return null;

  let id = null;
  if (host === "youtu.be" || host.endsWith(".youtu.be")) {
    id = parsed.pathname.split("/").filter(Boolean)[0] ?? null;
  } else if (parsed.pathname === "/watch" || parsed.pathname === "/watch/") {
    id = parsed.searchParams.get("v");
  } else {
    const match = parsed.pathname.match(/^\/(?:shorts|embed|live|v)\/([A-Za-z0-9_-]{11})(?:\/|$)/);
    id = match ? match[1] : parsed.searchParams.get("v");
  }

  return id && VIDEO_ID_RE.test(id) ? id : null;
}

/**
 * Create an InnerTube client.
 *
 * `getAuth` may return fresh `{cookies, ytcfg}` (for example when the session
 * file is reloaded); when omitted the constructor values are used every time.
 */
export function createClient({ cookies, ytcfg = {}, origin = YOUTUBE_ORIGIN, authUser = 0, getAuth } = {}) {
  const baseOrigin = String(origin || YOUTUBE_ORIGIN).replace(/\/+$/, "");

  const resolveAuth = () => {
    if (typeof getAuth !== "function") return { cookies, ytcfg };
    const fresh = getAuth() ?? {};
    return { cookies: fresh.cookies ?? cookies, ytcfg: { ...ytcfg, ...(fresh.ytcfg ?? {}) } };
  };

  const call = async (endpoint, body = {}, opts = {}) => {
    const retries = Number.isInteger(opts.retries) ? Math.max(0, opts.retries) : DEFAULT_RETRIES;
    const timeout = Number.isFinite(opts.timeout) ? opts.timeout : DEFAULT_TIMEOUT_MS;
    let result;

    for (let attempt = 0; attempt <= retries; attempt += 1) {
      result = await requestOnce(endpoint, body, { timeout, authUser }, resolveAuth(), baseOrigin);
      if (result.ok || !isRetryable(result) || attempt === retries) break;
      await sleep(400 * 2 ** attempt);
    }
    return result;
  };

  /** GET a regular YouTube page (HTML) with the same authenticated headers. */
  const fetchPage = async (path, opts = {}) => {
    const retries = Number.isInteger(opts.retries) ? Math.max(0, opts.retries) : DEFAULT_RETRIES;
    const timeout = Number.isFinite(opts.timeout) ? opts.timeout : DEFAULT_TIMEOUT_MS;
    const url = /^https?:\/\//i.test(path)
      ? path
      : `${baseOrigin}${path.startsWith("/") ? "" : "/"}${path}`;
    let result;

    for (let attempt = 0; attempt <= retries; attempt += 1) {
      const headers = buildHeaders(resolveAuth(), baseOrigin, authUser);
      delete headers["content-type"];
      headers.accept = "text/html,application/xhtml+xml";

      let response;
      try {
        response = await fetch(url, { method: "GET", headers, signal: AbortSignal.timeout(timeout) });
      } catch (error) {
        const reason =
          error?.name === "TimeoutError" || error?.name === "AbortError"
            ? `request timed out after ${timeout} ms`
            : `${error?.message ?? String(error)}${error?.cause?.code ? ` (${error.cause.code})` : ""}`;
        result = { ok: false, httpStatus: 0, text: "", error: `Network error: ${reason}` };
      }

      if (response) {
        const text = await response.text().catch(() => "");
        let error;
        if (!response.ok) {
          error = `HTTP ${response.status} ${response.statusText}`.trim();
          if (response.status === 401 || response.status === 403) {
            error += " (session cookies may have expired; create a new session)";
          }
        }
        result = { ok: response.ok, httpStatus: response.status, text, error };
      }

      if (result.ok || !isRetryable(result) || attempt === retries) break;
      await sleep(400 * 2 ** attempt);
    }
    return result;
  };

  return { call, fetchPage, origin: baseOrigin, authUser };
}

function buildHeaders(auth, origin, authUser) {
  const cfg = auth.ytcfg ?? {};
  if (!cfg.INNERTUBE_CLIENT_VERSION) {
    throw new Error("INNERTUBE_CLIENT_VERSION is missing; create a new session file before calling the API.");
  }

  const jar = normalizeCookies(auth.cookies);
  const sapisid = findSapisid(jar);
  const sessionIndex = cfg.SESSION_INDEX ?? authUser ?? 0;

  const headers = {
    "content-type": "application/json",
    "accept-language": "en-US,en;q=0.9",
    "user-agent": USER_AGENT,
    origin,
    "x-youtube-client-name": "1",
    "x-youtube-client-version": cfg.INNERTUBE_CLIENT_VERSION,
    "x-goog-authuser": String(sessionIndex),
    connection: "close",
  };
  const cookieValue = cookieHeader(jar);
  if (cookieValue) headers.cookie = cookieValue;
  if (cfg.XSRF_TOKEN) headers["x-goog-csrf-token"] = cfg.XSRF_TOKEN;
  if (sapisid) headers.authorization = sapisidHash(sapisid, origin);
  return headers;
}

/** One HTTP round trip. Retries and throttling are the caller's business. */
async function requestOnce(endpoint, body, { timeout, authUser }, auth, origin) {
  const cfg = auth.ytcfg ?? {};
  const headers = buildHeaders(auth, origin, authUser);
  const payload = {
    context: {
      client: {
        clientName: "WEB",
        clientVersion: cfg.INNERTUBE_CLIENT_VERSION,
        hl: cfg.hl || "en",
        gl: cfg.gl || "US",
        ...(cfg.VISITOR_DATA ? { visitorData: cfg.VISITOR_DATA } : {}),
      },
      user: { lockedSafetyMode: false },
      request: { useSsl: true },
    },
    ...body,
  };

  const url = `${origin}${API_PATH}/${String(endpoint).replace(/^\/+/, "")}?prettyPrint=false`;
  let response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeout),
    });
  } catch (error) {
    const reason =
      error?.name === "TimeoutError" || error?.name === "AbortError"
        ? `request timed out after ${timeout} ms`
        : `${error?.message ?? String(error)}${error?.cause?.code ? ` (${error.cause.code})` : ""}`;
    return { ok: false, httpStatus: 0, status: "NETWORK_ERROR", json: null, error: `Network error: ${reason}` };
  }

  const text = await response.text().catch(() => "");
  let json = null;
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      // YouTube occasionally answers with an HTML error page.
    }
  }

  const playability = typeof json?.playabilityStatus?.status === "string" ? json.playabilityStatus.status : null;
  const innerStatus = typeof json?.status === "string" ? json.status : null;
  const apiStatus = typeof json?.error?.status === "string" ? json.error.status : null;
  const failedStatus =
    playability !== null
      ? ["ERROR", "FAILED", "STATUS_FAILED", "LOGIN_REQUIRED"].includes(playability)
      : false;
  const ok = response.ok && !json?.error && !failedStatus && innerStatus !== "STATUS_FAILED";

  let error;
  if (!ok) {
    if (json?.error?.message) error = json.error.message;
    else if (json?.playabilityStatus?.reason) error = json.playabilityStatus.reason;
    else if (!response.ok) error = `HTTP ${response.status} ${response.statusText}`.trim();
    else error = `Unexpected response status${playability ?? innerStatus ? `: ${playability ?? innerStatus}` : ""}`;
    if (response.status === 401 || response.status === 403) {
      error += " (session cookies may have expired; create a new session)";
    }
  }

  return {
    ok,
    httpStatus: response.status,
    status: playability ?? innerStatus ?? apiStatus ?? (response.ok ? "OK" : undefined),
    json,
    error,
  };
}

function findSapisid(jar) {
  for (const name of ["SAPISID", "__Secure-3PAPISID", "__Secure-1PAPISID"]) {
    const hit = jar.find((cookie) => cookie.name === name && cookie.value);
    if (hit) return hit.value;
  }
  return null;
}

function isRetryable(result) {
  return result.httpStatus === 0 || result.httpStatus === 429 || result.httpStatus >= 500;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
