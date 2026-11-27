/**
 * Copy collected library data into the account behind `client`.
 *
 * Write requests are paced (--rate), retried twice with backoff, and never sent
 * when `dryRun` is set. Existing items are only consulted with `skipExisting`;
 * playlist names always reuse a matching destination playlist to stay
 * idempotent across runs.
 */
import { videoIdFromUrl } from "./innertube.mjs";
import { collectAccount, collectPlaylistIndex } from "./collect.mjs";

const DEFAULT_WHAT = ["subs", "wl", "playlists", "likes"];
const WHAT_ALIASES = new Map([
  ["subs", "subs"],
  ["subscriptions", "subs"],
  ["subscription", "subs"],
  ["wl", "wl"],
  ["watchlater", "wl"],
  ["watch-later", "wl"],
  ["watch_later", "wl"],
  ["likes", "likes"],
  ["like", "likes"],
  ["liked", "likes"],
  ["playlists", "playlists"],
  ["playlist", "playlists"],
]);
const SUBSCRIBE_BATCH_SIZE = 10;

/** Normalize and validate a `what` list ("subs,wl,playlists,likes"). */
export function normalizeWhat(what) {
  if (what == null || what === "") return [...DEFAULT_WHAT];
  const values = Array.isArray(what) ? what : String(what).split(",");
  const result = [];

  for (const raw of values) {
    const key = String(raw).trim().toLowerCase();
    if (!key) continue;
    const normalized = WHAT_ALIASES.get(key);
    if (!normalized) {
      throw new Error(
        `Unknown --what value "${raw}". Use a comma-separated list of: subs, wl, playlists, likes.`,
      );
    }
    if (!result.includes(normalized)) result.push(normalized);
  }

  return result.length ? result : [...DEFAULT_WHAT];
}

/**
 * @param {ReturnType<import("./innertube.mjs").createClient>} client destination account
 * @param {object} data output of collectAccount() for the source account
 * @param {object} [options]
 * @returns {Promise<object>} counters, errors and warnings
 */
export async function migrate(client, data, options = {}) {
  if (!client || typeof client.call !== "function") throw new Error("migrate: a client with call() is required");
  if (!data || typeof data !== "object") throw new Error('migrate: source data is required. Run "yt-migrate collect" first.');

  const {
    what,
    rate = 600,
    dryRun = false,
    skipExisting = false,
    onProgress,
  } = options;

  if (!Number.isFinite(rate) || rate < 0) throw new Error("migrate: rate must be a non-negative number of milliseconds");

  const wanted = normalizeWhat(what);
  const want = new Set(wanted);
  const added = emptyCounts();
  const skipped = emptyCounts();
  const errors = [];
  const warnings = [];

  const totalFailed = () => errors.reduce((sum, error) => sum + (error.count ?? 1), 0);
  const report = (phase, message) =>
    onProgress?.({ phase, message, added: { ...added }, skipped: { ...skipped }, failed: totalFailed() });

  // Existing destination data is needed for --skip-existing and for playlist
  // name matching. Reading is also safe in dry-run mode: only writes are skipped.
  let existing = null;
  if (skipExisting) {
    report("destination", "Reading destination account (--skip-existing)...");
    const current = await collectAccount(client, { onProgress });
    warnings.push(...(current.warnings ?? []));
    existing = {
      watchLater: new Set(current.watchLater.map((video) => video.videoId).filter(Boolean)),
      liked: new Set(current.liked.map((video) => video.videoId).filter(Boolean)),
      channels: new Set(current.subscriptions.map((sub) => sub.channelId).filter(Boolean)),
      playlists: new Map(),
    };
    for (const playlist of current.playlists) {
      const key = normalizeName(playlist.name);
      if (!existing.playlists.has(key)) {
        existing.playlists.set(key, {
          id: playlist.id,
          videos: new Set(playlist.videos.map((video) => video.videoId).filter(Boolean)),
        });
      }
    }
  }

  let targetPlaylists = existing?.playlists ?? null;
  if (want.has("playlists") && !targetPlaylists) {
    report("playlists", "Reading destination playlist names...");
    targetPlaylists = new Map();
    for (const playlist of await collectPlaylistIndex(client, { warnings, onProgress })) {
      const key = normalizeName(playlist.name);
      if (!targetPlaylists.has(key)) targetPlaylists.set(key, { id: playlist.id, videos: null });
    }
  }

  // Paced, retried write helper. `count` marks batch failures in the summary.
  let lastWriteAt = 0;
  const write = async (scope, target, endpoint, body, count = 1) => {
    for (let attempt = 0; ; attempt += 1) {
      const gap = rate - (Date.now() - lastWriteAt);
      if (gap > 0) await sleep(gap);

      let result;
      try {
        result = await client.call(endpoint, body, { retries: 0 });
      } catch (error) {
        result = { ok: false, httpStatus: 0, error: error?.message ?? String(error) };
      }
      lastWriteAt = Date.now();
      if (result.ok) return result;
      if (attempt >= 2) {
        errors.push({ scope, target, message: result.error ?? "request failed", ...(count > 1 ? { count } : {}) });
        return result;
      }
      await sleep(700 * (attempt + 1));
    }
  };

  /** Resolve both collector output ({videoId}) and hand-written ({url}) entries. */
  const resolveVideoId = (item) => videoIdFromUrl(item?.videoId) ?? videoIdFromUrl(item?.url);

  if (want.has("wl")) {
    const videos = readList(data, "watchLater");
    const seen = new Set();
    report("watch-later", `Watch Later: 0/${videos.length}`);
    for (const [position, item] of videos.entries()) {
      const videoId = resolveVideoId(item);
      if (!videoId) {
        errors.push({ scope: "watchLater", target: item?.title ?? "unknown video", message: "No usable video id" });
        continue;
      }
      if (seen.has(videoId)) continue;
      seen.add(videoId);

      if (skipExisting && existing.watchLater.has(videoId)) {
        skipped.watchLater += 1;
      } else if (dryRun) {
        added.watchLater += 1;
      } else {
        const result = await write("watchLater", videoId, "browse/edit_playlist", {
          playlistId: "WL",
          actions: [{ action: "ACTION_ADD_VIDEO", addedVideoId: videoId }],
        });
        if (result.ok) added.watchLater += 1;
      }

      if ((position + 1) % 10 === 0) {
        report(
          "watch-later",
          `Watch Later: ${position + 1}/${videos.length} (added ${added.watchLater}, skipped ${skipped.watchLater}, failed ${failedFor(errors, "watchLater")})`,
        );
      }
    }
    report("watch-later", `Watch Later: ${videos.length}/${videos.length} processed`);
  }

  if (want.has("likes")) {
    const videos = readList(data, "liked");
    const seen = new Set();
    report("liked", `Liked videos: 0/${videos.length}`);
    for (const [position, item] of videos.entries()) {
      const videoId = resolveVideoId(item);
      if (!videoId) {
        errors.push({ scope: "likes", target: item?.title ?? "unknown video", message: "No usable video id" });
        continue;
      }
      if (seen.has(videoId)) continue;
      seen.add(videoId);

      if (skipExisting && existing.liked.has(videoId)) {
        skipped.likes += 1;
      } else if (dryRun) {
        added.likes += 1;
      } else {
        const result = await write("likes", videoId, "like/like", { target: { videoId } });
        if (result.ok) added.likes += 1;
      }

      if ((position + 1) % 10 === 0) {
        report(
          "liked",
          `Liked videos: ${position + 1}/${videos.length} (added ${added.likes}, skipped ${skipped.likes}, failed ${failedFor(errors, "likes")})`,
        );
      }
    }
    report("liked", `Liked videos: ${videos.length}/${videos.length} processed`);
  }

  if (want.has("subs")) {
    const subscriptions = readList(data, "subscriptions");
    const seen = new Set();
    const pending = [];

    for (const subscription of subscriptions) {
      const channelId = typeof subscription?.channelId === "string" ? subscription.channelId : null;
      if (!channelId) {
        errors.push({ scope: "subscriptions", target: subscription?.name ?? "unknown channel", message: "No channelId" });
        continue;
      }
      if (seen.has(channelId)) continue;
      seen.add(channelId);

      if (skipExisting && existing.channels.has(channelId)) skipped.subscriptions += 1;
      else pending.push({ channelId, name: subscription.name ?? "" });
    }

    if (dryRun) {
      added.subscriptions += pending.length;
    } else {
      for (let index = 0; index < pending.length; index += SUBSCRIBE_BATCH_SIZE) {
        const batch = pending.slice(index, index + SUBSCRIBE_BATCH_SIZE);
        const label =
          batch.length === 1
            ? batch[0].name || batch[0].channelId
            : `${batch[0].name || batch[0].channelId} +${batch.length - 1} more`;
        const result = await write("subscriptions", label, "subscription/subscribe", {
          channelIds: batch.map((item) => item.channelId),
        }, batch.length);
        if (result.ok) added.subscriptions += batch.length;
        report(
          "subscriptions",
          `Subscriptions: ${Math.min(index + batch.length, pending.length)}/${pending.length} (added ${added.subscriptions})`,
        );
      }
    }
    report("subscriptions", `Subscriptions: ${pending.length} queued, ${added.subscriptions} added`);
  }

  if (want.has("playlists")) {
    const playlists = readList(data, "playlists");

    for (const [position, playlist] of playlists.entries()) {
      const name = String(playlist?.name ?? "").trim();
      const videos = Array.isArray(playlist?.videos) ? playlist.videos : [];
      if (!name) {
        errors.push({ scope: "playlists", target: "unknown playlist", message: "Playlist has no name" });
        continue;
      }

      const key = normalizeName(name);
      const existingEntry = targetPlaylists.get(key);
      let playlistId = existingEntry?.id ?? null;
      let videoSet = existingEntry?.videos ?? null;

      if (existingEntry) {
        skipped.playlists += 1;
      } else if (dryRun) {
        added.playlists += 1;
        targetPlaylists.set(key, { id: null, videos: null });
      } else {
        const result = await write("playlists", name, "playlist/create", { title: name, privacy: "PRIVATE" });
        playlistId = typeof result.json?.playlistId === "string" ? result.json.playlistId : null;
        if (!result.ok || !playlistId) {
          if (result.ok) {
            errors.push({ scope: "playlists", target: name, message: "playlist/create returned no playlistId" });
          }
          if (videos.length) {
            errors.push({
              scope: "playlistVideos",
              target: name,
              message: `Skipped ${videos.length} videos because the playlist could not be created`,
              count: videos.length,
            });
          }
          continue;
        }
        added.playlists += 1;
        const created = { id: playlistId, videos: new Set() };
        targetPlaylists.set(key, created);
        videoSet = created.videos;
      }

      const seen = new Set();
      for (const [videoPosition, video] of videos.entries()) {
        const videoId = resolveVideoId(video);
        if (!videoId) {
          errors.push({
            scope: "playlistVideos",
            target: `${name}: ${video?.title ?? "unknown video"}`,
            message: "No usable video id",
          });
          continue;
        }
        if (seen.has(videoId)) continue;
        seen.add(videoId);

        if (skipExisting && videoSet?.has(videoId)) {
          skipped.playlistVideos += 1;
        } else if (dryRun) {
          added.playlistVideos += 1;
          videoSet?.add(videoId);
        } else if (!playlistId) {
          errors.push({
            scope: "playlistVideos",
            target: `${name}: ${videoId}`,
            message: "Playlist id is missing",
          });
        } else {
          const result = await write("playlistVideos", `${name} / ${videoId}`, "browse/edit_playlist", {
            playlistId,
            actions: [{ action: "ACTION_ADD_VIDEO", addedVideoId: videoId }],
          });
          if (result.ok) {
            added.playlistVideos += 1;
            videoSet?.add(videoId);
          }
        }

        if ((videoPosition + 1) % 10 === 0) {
          report(
            "playlists",
            `Playlist "${name}": ${videoPosition + 1}/${videos.length} (added ${added.playlistVideos}, skipped ${skipped.playlistVideos})`,
          );
        }
      }

      report("playlists", `Playlists: ${position + 1}/${playlists.length} processed`);
    }
  }

  return {
    what: wanted,
    added,
    skipped,
    failed: totalFailed(),
    errors,
    warnings,
    dryRun,
  };
}

function readList(data, key) {
  const value = data?.[key];
  if (!Array.isArray(value)) {
    throw new Error(`Source data is missing the "${key}" array. Run "yt-migrate collect" for the source account first.`);
  }
  return value;
}

function normalizeName(name) {
  return String(name ?? "").trim().toLowerCase();
}

function emptyCounts() {
  return { subscriptions: 0, watchLater: 0, likes: 0, playlists: 0, playlistVideos: 0 };
}

function failedFor(errors, scope) {
  return errors.filter((error) => error.scope === scope).reduce((sum, error) => sum + (error.count ?? 1), 0);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
