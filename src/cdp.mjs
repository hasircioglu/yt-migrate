/**
 * Grab a live YouTube session from Chrome's DevTools protocol.
 *
 * Chrome must be started with `--remote-debugging-port=<port>` and at least one
 * youtube.com tab must be open. Cookies come from `Network.getAllCookies`, so
 * HttpOnly auth cookies are included; `document.cookie` would miss them.
 */
import { YOUTUBE_ORIGIN } from "./innertube.mjs";

/**
 * @param {{port?: number, authUser?: number, origin?: string}} options
 * @returns {Promise<{cookies: {name: string, value: string}[], ytcfg: object}>}
 */
export async function grabSession({ port = 9222, authUser, origin = YOUTUBE_ORIGIN } = {}) {
  const host = `http://127.0.0.1:${port}`;
  const version = await readVersion(host, port);
  const targets = await readTargets(host, port);
  const page = targets.find(
    (target) => target.type === "page" && target.webSocketDebuggerUrl && isYouTubeTab(target.url),
  );
  if (!page) {
    const browser = version.Browser ? ` (${version.Browser})` : "";
    throw new Error(
      `No YouTube tab found in the browser on port ${port}${browser}. ` +
        `Open ${origin} in that browser and make sure the account you want is signed in.`,
    );
  }

  const cdp = await connect(page.webSocketDebuggerUrl);
  try {
    const values = await readYtcfg(cdp);
    if (!values?.INNERTUBE_CLIENT_VERSION || !values?.XSRF_TOKEN) {
      throw new Error(
        `Could not read ytcfg from ${origin}. Reload the YouTube tab, make sure it is signed in, then try again.`,
      );
    }

    const allCookies = await readCookies(cdp);
    const cookies = selectCookies(allCookies, new URL(origin).hostname);
    if (!cookies.some((cookie) => cookie.name === "SAPISID" || cookie.name === "__Secure-3PAPISID")) {
      throw new Error(
        `No SAPISID cookie found for ${new URL(origin).hostname}. ` +
          `Sign in to ${origin} in the debugging browser and try again.`,
      );
    }

    const ytcfg = { XSRF_TOKEN: values.XSRF_TOKEN, INNERTUBE_CLIENT_VERSION: values.INNERTUBE_CLIENT_VERSION };
    if (values.VISITOR_DATA) ytcfg.VISITOR_DATA = values.VISITOR_DATA;
    if (values.hl) ytcfg.hl = values.hl;
    if (values.gl) ytcfg.gl = values.gl;

    const tabIndex = Number(values.SESSION_INDEX);
    const sessionIndex = Number.isInteger(authUser)
      ? authUser
      : Number.isInteger(tabIndex) && tabIndex >= 0
        ? tabIndex
        : 0;
    ytcfg.SESSION_INDEX = String(sessionIndex);

    return { cookies, ytcfg };
  } finally {
    cdp.close();
  }
}

async function readVersion(host, port) {
  try {
    const response = await fetch(`${host}/json/version`, { signal: AbortSignal.timeout(4000) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return await response.json();
  } catch (error) {
    throw new Error(
      `Cannot reach Chrome's DevTools endpoint on 127.0.0.1:${port} (${describe(error)}). ` +
        `Start Chrome with --remote-debugging-port=${port} and open ${YOUTUBE_ORIGIN} in a tab.`,
    );
  }
}

async function readTargets(host, port) {
  try {
    const response = await fetch(`${host}/json/list`, { signal: AbortSignal.timeout(4000) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const targets = await response.json();
    if (!Array.isArray(targets)) throw new Error("target list is not an array");
    return targets;
  } catch (error) {
    throw new Error(
      `Could not read Chrome's target list on 127.0.0.1:${port} (${describe(error)}). ` +
        `Is the debugging port really open?`,
    );
  }
}

async function readYtcfg(cdp) {
  const expression = `(() => {
    const cfg = globalThis.ytcfg;
    if (!cfg || typeof cfg.get !== "function") return null;
    const out = {};
    for (const key of ["XSRF_TOKEN", "INNERTUBE_CLIENT_VERSION", "VISITOR_DATA", "SESSION_INDEX", "INNERTUBE_CONTEXT"]) {
      try {
        const value = cfg.get(key);
        if (value !== undefined && value !== null) out[key] = value;
      } catch (error) {
        // Missing keys simply stay absent.
      }
    }
    return out;
  })()`;
  const result = await cdp.send("Runtime.evaluate", { expression, returnByValue: true });
  const value = result.result?.value;
  if (!value || typeof value !== "object") return null;
  return {
    ...value,
    hl: value.INNERTUBE_CONTEXT?.client?.hl,
    gl: value.INNERTUBE_CONTEXT?.client?.gl,
  };
}

async function readCookies(cdp) {
  try {
    const result = await cdp.send("Network.getAllCookies");
    return result.cookies ?? [];
  } catch (firstError) {
    try {
      const result = await cdp.send("Storage.getCookies");
      return result.cookies ?? [];
    } catch {
      throw new Error(`Could not read cookies from the browser: ${firstError.message ?? firstError}`);
    }
  }
}

/**
 * Keep only cookies valid for the YouTube host, de-duplicated by name. When the
 * YouTube domain has no SAPISID (some profiles keep it on google.com) the
 * google.com cookies are merged in as a fallback.
 */
function selectCookies(allCookies, hostname) {
  const host = String(hostname).toLowerCase().replace(/^www\./, "");
  const now = Date.now() / 1000;

  const usable = (Array.isArray(allCookies) ? allCookies : []).filter((cookie) => {
    if (!cookie?.name || typeof cookie.value !== "string" || !cookie.value) return false;
    if (typeof cookie.expires === "number" && cookie.expires > 0 && cookie.expires < now) return false;
    return domainMatches(cookie.domain, host);
  });

  let selected = dedupe(usable);
  if (!selected.some((cookie) => cookie.name === "SAPISID" || cookie.name === "__Secure-3PAPISID")) {
    const googleCookies = (Array.isArray(allCookies) ? allCookies : []).filter((cookie) => {
      if (!cookie?.name || typeof cookie.value !== "string" || !cookie.value) return false;
      if (typeof cookie.expires === "number" && cookie.expires > 0 && cookie.expires < now) return false;
      return domainMatches(cookie.domain, "google.com");
    });
    selected = dedupe([...selected, ...googleCookies]);
  }

  return selected.map(({ name, value }) => ({ name, value }));
}

function dedupe(cookies) {
  const ranked = [...cookies].sort(
    (a, b) => specificity(b.domain) - specificity(a.domain) || (b.expires ?? 0) - (a.expires ?? 0),
  );
  const byName = new Map();
  for (const cookie of ranked) {
    if (!byName.has(cookie.name)) byName.set(cookie.name, cookie);
  }
  return [...byName.values()];
}

function specificity(domain) {
  return String(domain ?? "").replace(/^\./, "").length;
}

function domainMatches(cookieDomain, host) {
  const clean = String(cookieDomain ?? "").replace(/^\./, "").toLowerCase();
  if (!clean || !host) return false;
  return host === clean || host.endsWith(`.${clean}`);
}

function isYouTubeTab(url) {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === "youtube.com" || host.endsWith(".youtube.com");
  } catch {
    return false;
  }
}

function describe(error) {
  if (error?.name === "TimeoutError" || error?.name === "AbortError") return "timed out";
  const cause = error?.cause?.code ? ` (${error.cause.code})` : "";
  return `${error?.message ?? String(error)}${cause}`;
}

async function connect(webSocketUrl) {
  if (typeof WebSocket === "undefined") {
    throw new Error(
      "WebSocket is not available in this Node.js runtime. Node 22+ enables it by default; " +
        "on Node 20 run with --experimental-websocket.",
    );
  }

  const socket = new WebSocket(webSocketUrl);
  await new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      socket.removeEventListener("open", onOpen);
      socket.removeEventListener("error", onError);
    };
    const timer = setTimeout(() => {
      cleanup();
      try {
        socket.close();
      } catch {
        // Already closed.
      }
      reject(new Error(`Timed out connecting to ${webSocketUrl}`));
    }, 5000);
    const onOpen = () => {
      cleanup();
      resolve();
    };
    const onError = () => {
      cleanup();
      reject(new Error(`Could not connect to ${webSocketUrl}`));
    };
    socket.addEventListener("open", onOpen, { once: true });
    socket.addEventListener("error", onError, { once: true });
  });

  return wrapSocket(socket);
}

function wrapSocket(socket) {
  let nextId = 0;
  const pending = new Map();

  socket.addEventListener("message", (event) => {
    let message;
    try {
      message = JSON.parse(String(event.data));
    } catch {
      return;
    }
    const waiter = pending.get(message.id);
    if (!waiter) return;
    pending.delete(message.id);
    clearTimeout(waiter.timer);
    if (message.error) waiter.reject(new Error(message.error.message ?? `DevTools error ${message.error.code ?? ""}`));
    else waiter.resolve(message.result ?? {});
  });

  socket.addEventListener("close", () => {
    for (const waiter of pending.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error("DevTools connection closed"));
    }
    pending.clear();
  });

  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = (nextId += 1);
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`DevTools request timed out: ${method}`));
      }, 10_000);
      pending.set(id, { resolve, reject, timer });
      try {
        socket.send(JSON.stringify({ id, method, params }));
      } catch (error) {
        clearTimeout(timer);
        pending.delete(id);
        reject(error);
      }
    });

  return {
    send,
    close: () => {
      try {
        socket.close();
      } catch {
        // Already closed.
      }
    },
  };
}
