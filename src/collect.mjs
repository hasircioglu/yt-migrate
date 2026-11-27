/**
 * Read a YouTube account's library through the InnerTube browse endpoint.
 *
 * Responses change often, so data is extracted by walking the JSON tree for
 * renderer objects instead of following a fixed path. Any request failure keeps
 * the data collected so far and records a warning.
 */
import { videoIdFromUrl } from "./innertube.mjs";

const VIDEO_RENDERER_KEYS = [
  "playlistVideoRenderer",
  "gridVideoRenderer",
  "compactVideoRenderer",
  "videoRenderer",
];
const MAX_PAGES = 200;
const DURATION_RE = /^\d{1,2}(?::\d{2}){1,2}$/;
const METADATA_NOISE_RE = /(?:^|\s)(?:views?|watching|ago|streamed|premieres?|updated|no views)(?:\s|$)/i;
const SYSTEM_PLAYLIST_IDS = new Set(["WL", "LL"]);

/**
 * @param {ReturnType<import("./innertube.mjs").createClient>} client
 * @param {{onProgress?: (event: {phase: string, message: string}) => void}} [options]
 */
export async function collectAccount(client, { onProgress } = {}) {
  const warnings = [];
  const report = (phase, message) => onProgress?.({ phase, message });

  report("subscriptions", "Collecting subscriptions...");
  const subscriptions = await collectSubscriptions(client, { warnings, onProgress });

  report("playlists", "Collecting playlists...");
  const playlists = await collectPlaylists(client, { warnings, onProgress });

  report("watch-later", "Collecting Watch Later...");
  const watchLater = await collectWatchLater(client, { warnings, onProgress });

  report("liked", "Collecting liked videos...");
  const liked = await collectLiked(client, { warnings, onProgress });

  const playlistVideos = playlists.reduce((total, playlist) => total + playlist.videos.length, 0);
  report(
    "done",
    `Collected ${subscriptions.length} subscriptions, ${playlists.length} playlists (${playlistVideos} videos), ` +
      `${watchLater.length} Watch Later and ${liked.length} liked videos.`,
  );

  return {
    account: { authUser: client.authUser ?? 0, collectedAt: new Date().toISOString() },
    watchLater,
    liked,
    playlists,
    subscriptions,
    counts: {
      subscriptions: subscriptions.length,
      playlists: playlists.length,
      playlistVideos,
      watchLater: watchLater.length,
      liked: liked.length,
    },
    warnings,
  };
}

/** Watch Later ("VLWL"). */
export async function collectWatchLater(client, options = {}) {
  return collectVideoList(client, {
    browseId: "VLWL",
    scope: "Watch Later",
    phase: "watch-later",
    warnings: options.warnings ?? [],
    onProgress: options.onProgress,
  });
}

/** Liked videos ("VLLL"). */
export async function collectLiked(client, options = {}) {
  return collectVideoList(client, {
    browseId: "VLLL",
    scope: "Liked videos",
    phase: "liked",
    warnings: options.warnings ?? [],
    onProgress: options.onProgress,
  });
}

/** Subscriptions ("FEchannels"). */
export async function collectSubscriptions(client, { onProgress, warnings = [] } = {}) {
  const subscriptions = [];
  const seen = new Set();

  await browsePaged(client, { browseId: "FEchannels" }, {
    scope: "Subscriptions",
    warnings,
    onPage: (json) => {
      for (const node of walk(json)) {
        const renderer = node.channelRenderer ?? node.gridChannelRenderer;
        if (!renderer?.channelId || seen.has(renderer.channelId)) continue;
        seen.add(renderer.channelId);

        const canonical = renderer.navigationEndpoint?.browseEndpoint?.canonicalBaseUrl ?? "";
        subscriptions.push({
          name: textOf(renderer.title) || "(unnamed channel)",
          handle: canonical.startsWith("/@") ? canonical.slice(1) : "",
          url: `https://www.youtube.com${canonical || `/channel/${renderer.channelId}`}`,
          subscribers: textOf(renderer.subscriberCountText),
          channelId: renderer.channelId,
        });
      }
      onProgress?.({
        phase: "subscriptions",
        message: `Subscriptions: ${subscriptions.length} channels`,
        count: subscriptions.length,
      });
    },
  });

  return subscriptions;
}

/** Playlist index: /feed/playlists HTML first (includes saved lists), then FElibrary. */
export async function collectPlaylistIndex(client, { onProgress, warnings = [] } = {}) {
  const fromFeed = await collectPlaylistsFromFeed(client, { onProgress, warnings });
  if (fromFeed.length) return fromFeed;

  const playlists = [];
  const seen = new Set();

  await browsePaged(client, { browseId: "FElibrary" }, {
    scope: "Playlists",
    warnings,
    onPage: (json) => {
      for (const item of playlistsFromPage(json)) {
        if (seen.has(item.id)) continue;
        seen.add(item.id);
        playlists.push({
          name: item.name || "(untitled playlist)",
          id: item.id,
          url: `https://www.youtube.com/playlist?list=${item.id}`,
        });
      }
      onProgress?.({ phase: "playlists", message: `Playlists: ${playlists.length} found`, count: playlists.length });
    },
  });

  return playlists;
}

/** Parse ytInitialData from the library page; saved playlists only appear there. */
async function collectPlaylistsFromFeed(client, { onProgress, warnings }) {
  if (typeof client.fetchPage !== "function") return [];

  const response = await client.fetchPage("/feed/playlists");
  if (!response.ok) {
    warnings.push({ scope: "Playlists", message: response.error ?? "could not load /feed/playlists" });
    return [];
  }

  const initialData = parseYtInitialData(response.text);
  if (!initialData) {
    warnings.push({ scope: "Playlists", message: "/feed/playlists did not contain ytInitialData" });
    return [];
  }

  const playlists = [];
  const seen = new Set();
  for (const item of playlistsFromPage(initialData)) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    playlists.push({
      name: item.name || "(untitled playlist)",
      id: item.id,
      url: `https://www.youtube.com/playlist?list=${item.id}`,
    });
  }

  if (playlists.length) {
    onProgress?.({ phase: "playlists", message: `Playlists: ${playlists.length} found`, count: playlists.length });
  }
  return playlists;
}

/** Locate and parse `ytInitialData = {...};` in a YouTube HTML page. */
function parseYtInitialData(html) {
  if (typeof html !== "string") return null;
  const marker = /ytInitialData\s*=\s*/.exec(html);
  if (!marker) return null;

  const start = html.indexOf("{", marker.index + marker[0].length);
  if (start === -1) return null;
  const json = sliceBalancedJson(html, start);
  if (!json) return null;

  try {
    return JSON.parse(json);
  } catch {
    return null;
  }
}

/** Return the complete `{...}` substring starting at `start`, string-aware. */
function sliceBalancedJson(text, start) {
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let index = start; index < text.length; index += 1) {
    const char = text[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
      continue;
    }
    if (char === "{") depth += 1;
    else if (char === "}") {
      depth -= 1;
      if (depth === 0) return text.slice(start, index + 1);
    }
  }
  return null;
}

/** Videos of one playlist ("VL<id>"), paged to the end. */
export async function collectPlaylistVideos(client, playlistId, { name, onProgress, warnings = [] } = {}) {
  const id = normalizePlaylistId(playlistId);
  if (!id) {
    warnings.push({ scope: "Playlist", message: `Invalid playlist id: ${playlistId}` });
    return [];
  }

  const label = name ? `Playlist "${name}"` : `Playlist ${id}`;
  const videos = [];
  const seen = new Set();

  await browsePaged(client, { browseId: `VL${id}` }, {
    scope: label,
    warnings,
    onPage: (json) => {
      for (const video of pageVideos(json)) {
        if (seen.has(video.videoId)) continue;
        seen.add(video.videoId);
        videos.push(video);
      }
      onProgress?.({ phase: "playlist-videos", message: `${label}: ${videos.length} videos`, count: videos.length });
    },
  });

  return videos;
}

/** Playlists with their videos. */
export async function collectPlaylists(client, { videos = true, onProgress, warnings = [] } = {}) {
  const index = await collectPlaylistIndex(client, { onProgress, warnings });
  const playlists = [];

  for (const [position, item] of index.entries()) {
    const playlist = { name: item.name, id: item.id, url: item.url, videos: [] };
    if (videos) {
      playlist.videos = await collectPlaylistVideos(client, item.id, { name: item.name, warnings });
    }
    playlists.push(playlist);
    onProgress?.({
      phase: "playlists",
      message: `Playlists: ${position + 1}/${index.length} collected`,
      count: playlists.length,
    });
  }

  return playlists;
}

async function collectVideoList(client, { browseId, scope, phase, onProgress, warnings }) {
  const videos = [];
  const seen = new Set();

  await browsePaged(client, { browseId }, {
    scope,
    warnings,
    onPage: (json) => {
      for (const video of pageVideos(json)) {
        if (seen.has(video.videoId)) continue;
        seen.add(video.videoId);
        videos.push(video);
      }
      onProgress?.({ phase, message: `${scope}: ${videos.length} videos`, count: videos.length });
    },
  });

  return videos;
}

/** Request the first page and follow continuation tokens until they stop. */
async function browsePaged(client, firstBody, { scope, warnings, onPage, maxPages = MAX_PAGES }) {
  const seenTokens = new Set();
  let continuation = null;

  for (let page = 1; page <= maxPages; page += 1) {
    const response = await client.call("browse", continuation ? { continuation } : firstBody);
    if (!response.ok) {
      warnings.push({ scope, message: response.error ?? "browse request failed" });
      return;
    }

    onPage(response.json);
    continuation = findContinuationToken(response.json, seenTokens);
    if (!continuation) return;
  }

  warnings.push({ scope, message: `Stopped after ${maxPages} pages` });
}

function findContinuationToken(json, seen) {
  for (const node of walk(json)) {
    const token = node.continuationCommand?.token ?? node.continuationEndpoint?.continuationCommand?.token;
    if (token && !seen.has(token)) {
      seen.add(token);
      return token;
    }
  }
  return null;
}

/**
 * New YouTube pages return `lockupViewModel` items instead of the legacy
 * `playlistVideoRenderer` objects. Normalize both shapes into the same record.
 */
function* pageVideos(json) {
  for (const node of walk(json)) {
    let renderer = null;
    for (const key of VIDEO_RENDERER_KEYS) {
      if (node[key]) {
        renderer = node[key];
        break;
      }
    }
    if (renderer) {
      const video = videoFromRenderer(renderer);
      if (video) yield video;
      continue;
    }
    if (node.shortsLockupViewModel) {
      const video = videoFromShortsLockup(node.shortsLockupViewModel);
      if (video) yield video;
      continue;
    }
    if (node.reelItemRenderer) {
      const video = videoFromReelItem(node.reelItemRenderer);
      if (video) yield video;
      continue;
    }
    if (node.lockupViewModel) {
      const video = videoFromLockup(node.lockupViewModel);
      if (video) yield video;
    }
  }
}

/** Shorts shelves use their own view model with a reelWatchEndpoint. */
function videoFromShortsLockup(lockup) {
  const videoId = findReelVideoId(lockup.onTap) ?? findReelVideoId(lockup);
  if (!videoId) return null;

  return {
    title: textOf(lockup.overlayMetadata?.primaryText) || textOf(lockup.headline) || "(untitled video)",
    // The secondary overlay line is a view count, not the channel.
    channel: "",
    url: `https://www.youtube.com/watch?v=${videoId}`,
    duration: "",
    videoId,
  };
}

function videoFromReelItem(renderer) {
  const videoId = videoIdFromUrl(renderer.videoId) ?? findVideoIdInCommand(renderer);
  if (!videoId) return null;

  return {
    title: textOf(renderer.headline) || textOf(renderer.title) || "(untitled video)",
    channel: textOf(renderer.shortBylineText) || textOf(renderer.longBylineText) || "",
    url: `https://www.youtube.com/watch?v=${videoId}`,
    duration: textOf(renderer.lengthText),
    videoId,
  };
}

function findVideoIdInCommand(command) {
  if (!command) return null;
  for (const node of walk(command)) {
    const id = node.reelWatchEndpoint?.videoId ?? node.watchEndpoint?.videoId;
    if (videoIdFromUrl(id)) return id;
  }
  return null;
}

function findReelVideoId(command) {
  if (!command) return null;
  for (const node of walk(command)) {
    const id = node.reelWatchEndpoint?.videoId;
    if (videoIdFromUrl(id)) return id;
  }
  return null;
}

function videoFromRenderer(renderer) {
  const rawId =
    renderer.videoId ??
    renderer.navigationEndpoint?.watchEndpoint?.videoId ??
    renderer.navigationEndpoint?.commandMetadata?.webCommandMetadata?.url;
  const videoId = videoIdFromUrl(rawId);
  if (!videoId) return null;

  return {
    title: textOf(renderer.title) || textOf(renderer.headline) || "(untitled video)",
    channel: textOf(renderer.shortBylineText) || textOf(renderer.longBylineText) || textOf(renderer.ownerText),
    url: `https://www.youtube.com/watch?v=${videoId}`,
    duration: textOf(renderer.lengthText),
    videoId,
  };
}

function videoFromLockup(lockup) {
  if (/playlist/i.test(String(lockup.contentType ?? ""))) return null;
  const videoId = lockupVideoId(lockup);
  if (!videoId) return null;

  return {
    title: textOf(lockup.metadata?.lockupMetadataViewModel?.title) || "(untitled video)",
    channel: lockupChannel(lockup),
    url: `https://www.youtube.com/watch?v=${videoId}`,
    duration: lockupDuration(lockup),
    videoId,
  };
}

function lockupVideoId(lockup) {
  const direct = videoIdFromUrl(lockup.contentId);
  if (direct) return direct;
  if (!lockup.rendererContext) return null;

  for (const node of walk(lockup.rendererContext)) {
    const id = node.watchEndpoint?.videoId;
    if (videoIdFromUrl(id)) return id;
  }
  return null;
}

function lockupMetadataRows(lockup) {
  const rows = lockup.metadata?.lockupMetadataViewModel?.metadata?.contentMetadataViewModel?.metadataRows;
  return Array.isArray(rows) ? rows : [];
}

/** Channel name: prefer a metadata part that links to a channel, else first label. */
function lockupChannel(lockup) {
  let fallback = "";
  for (const row of lockupMetadataRows(lockup)) {
    for (const part of row?.metadataParts ?? []) {
      const value = (part?.text?.content ?? textOf(part?.text)).trim();
      if (!value || DURATION_RE.test(value)) continue;
      if (isChannelCommand(part?.text?.command ?? part?.text?.commandRuns)) return value;
      if (!fallback && !METADATA_NOISE_RE.test(value) && !/^\d[\d.,]*\s*[KMB]?$/i.test(value)) fallback = value;
    }
  }
  return fallback;
}

function isChannelCommand(command) {
  if (!command) return false;
  for (const node of walk(command)) {
    const browse = node.browseEndpoint;
    if (!browse) continue;
    if (typeof browse.browseId === "string" && browse.browseId.startsWith("UC")) return true;
    if (typeof browse.canonicalBaseUrl === "string" && browse.canonicalBaseUrl.startsWith("/@")) return true;
  }
  return false;
}

/** Duration badge lives in the thumbnail overlays and is optional. */
function lockupDuration(lockup) {
  for (const node of walk(lockup.contentImage ?? lockup)) {
    for (const key of ["text", "simpleText", "content"]) {
      const value = node?.[key];
      if (typeof value === "string" && DURATION_RE.test(value.trim())) return value.trim();
    }
    if (Array.isArray(node?.runs)) {
      const joined = textOf(node).trim();
      if (DURATION_RE.test(joined)) return joined;
    }
  }
  return "";
}

function playlistsFromPage(json) {
  const found = [];

  for (const node of walk(json)) {
    const renderer = node.gridPlaylistRenderer ?? node.playlistRenderer;
    if (renderer) {
      const id = normalizePlaylistId(renderer.playlistId);
      if (id && !SYSTEM_PLAYLIST_IDS.has(id)) found.push({ name: textOf(renderer.title), id });
      continue;
    }

    const lockup = node.lockupViewModel;
    if (!lockup) continue;
    const type = String(lockup.contentType ?? "");
    const id = normalizePlaylistId(lockup.contentId);
    if (!id || SYSTEM_PLAYLIST_IDS.has(id)) continue;
    if (!/playlist/i.test(type) && !/^(PL|UU|LL|FL|OL|RD)/.test(id)) continue;
    found.push({ name: textOf(lockup.metadata?.lockupMetadataViewModel?.title), id });
  }

  return found;
}

function normalizePlaylistId(value) {
  if (typeof value !== "string") return null;
  const id = value.startsWith("VL") && value.length > 2 ? value.slice(2) : value;
  return /^[A-Za-z0-9_-]{2,}$/.test(id) ? id : null;
}

function textOf(node) {
  if (!node) return "";
  if (typeof node === "string") return node;
  if (typeof node.simpleText === "string") return node.simpleText;
  if (typeof node.content === "string") return node.content;
  if (Array.isArray(node.runs)) return node.runs.map((run) => run?.text ?? "").join("");
  return "";
}

/** Depth-first walk over every object in the JSON tree, in document order. */
function* walk(node) {
  if (!node || typeof node !== "object") return;
  yield node;
  for (const key of Object.keys(node)) {
    const value = node[key];
    if (value && typeof value === "object") yield* walk(value);
  }
}
