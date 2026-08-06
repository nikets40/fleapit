// The torrent engine: one lazy WebTorrent client shared by every tool call.
// Wraps add/status/control and knows which file in a torrent is "the video".
import os from "node:os";
import path from "node:path";
import WebTorrent, { type Torrent, type TorrentFile } from "webtorrent";
import { parseInput, TRACKERS } from "./vendor/sources/magnet";
import { formatBytes, formatBytesPerSec, formatEtaShort } from "./vendor/util/format";

export const DEFAULT_DOWNLOAD_DIR =
  process.env.FLEAPIT_DIR ?? path.join(os.homedir(), "Downloads");

const METADATA_TIMEOUT_MS = 60_000;

const VIDEO_EXTS = new Set([
  ".mp4", ".mkv", ".avi", ".webm", ".mov", ".m4v", ".wmv",
  ".flv", ".mpg", ".mpeg", ".ts", ".m2ts",
]);

let client: WebTorrent | null = null;

export function getClient(): WebTorrent {
  if (!client) {
    client = new WebTorrent();
    // A tracker or DHT hiccup must not take down the MCP server.
    client.on("error", (err) => {
      console.error("[fleapit] client error:", err);
    });
  }
  return client;
}

export function destroyClient(): Promise<void> {
  return new Promise((resolve) => {
    if (!client) return resolve();
    client.destroy(() => resolve());
    client = null;
  });
}

/** Accepts a magnet URI or bare infohash; returns a normalized magnet. */
export function normalizeInput(input: string): { magnet: string; infoHash: string } {
  const parsed = parseInput(input.trim());
  if (!parsed) {
    throw new Error(
      "Not a valid magnet link or info hash. Expected a magnet: URI or a 40-char hex / 32-char base32 hash.",
    );
  }
  return { magnet: parsed.magnet, infoHash: parsed.infoHash };
}

/**
 * Add a torrent (deduping on infohash) and wait until its metadata is known,
 * so callers can immediately see the file list. Well-seeded torrents resolve
 * in a few seconds; a dead swarm times out with the torrent still added.
 */
export async function addTorrent(
  input: string,
  downloadDir?: string,
): Promise<{ torrent: Torrent; alreadyAdded: boolean; metadataReady: boolean }> {
  const { magnet, infoHash } = normalizeInput(input);
  const c = getClient();

  // webtorrent 2.x: client.get() is async — forgetting the await makes the
  // truthy pending Promise look like an existing torrent.
  const existing = await c.get(infoHash);
  if (existing) {
    return { torrent: existing, alreadyAdded: true, metadataReady: existing.ready };
  }

  // announce is merged with whatever trackers the magnet already carries, so a
  // bare "magnet:?xt=..." still finds peers instead of waiting on DHT alone.
  const torrent = c.add(magnet, {
    path: downloadDir ?? DEFAULT_DOWNLOAD_DIR,
    announce: [...TRACKERS],
  });
  const metadataReady = await new Promise<boolean>((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      resolve(false); // still downloading metadata; not an error
    }, METADATA_TIMEOUT_MS);
    const onReady = () => {
      cleanup();
      resolve(true);
    };
    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };
    const cleanup = () => {
      clearTimeout(timer);
      torrent.off("ready", onReady);
      torrent.off("error", onError);
    };
    torrent.on("ready", onReady);
    torrent.on("error", onError);
    if (torrent.ready) onReady();
  });

  return { torrent, alreadyAdded: false, metadataReady };
}

export async function requireTorrent(infoHash: string): Promise<Torrent> {
  const t = await getClient().get(infoHash.toLowerCase());
  if (!t) {
    throw new Error(
      `No active torrent with infohash ${infoHash}. Use list_downloads to see what's active.`,
    );
  }
  return t;
}

export function isVideoFile(file: TorrentFile): boolean {
  return VIDEO_EXTS.has(path.extname(file.name).toLowerCase());
}

/**
 * Pick the file to stream: an explicit index wins; otherwise the largest
 * video file (skips samples/extras, which are dwarfed by the feature).
 */
export function pickVideoFile(
  torrent: Torrent,
  fileIndex?: number,
): { file: TorrentFile; index: number } {
  if (fileIndex !== undefined) {
    const file = torrent.files[fileIndex];
    if (!file) {
      throw new Error(
        `fileIndex ${fileIndex} is out of range (torrent has ${torrent.files.length} files). Use list_files to inspect.`,
      );
    }
    return { file, index: fileIndex };
  }
  let best: { file: TorrentFile; index: number } | null = null;
  torrent.files.forEach((file, index) => {
    if (!isVideoFile(file)) return;
    if (!best || file.length > best.file.length) best = { file, index };
  });
  if (!best) {
    const listing = torrent.files.map((f, i) => `${i}: ${f.name}`).join(", ");
    throw new Error(`No video file found in this torrent. Files: ${listing || "(metadata not ready)"}`);
  }
  return best;
}

export function fileInfo(file: TorrentFile, index: number) {
  return {
    index,
    name: file.name,
    size: formatBytes(file.length),
    sizeBytes: file.length,
    isVideo: isVideoFile(file),
    progress: Math.round(file.progress * 100) + "%",
  };
}

export function torrentStatus(t: Torrent) {
  return {
    infoHash: t.infoHash,
    name: t.name || "(fetching metadata)",
    state: t.paused ? "paused" : t.done ? "done" : t.ready ? "downloading" : "fetching-metadata",
    progress: Math.round(t.progress * 100) + "%",
    downloaded: formatBytes(t.downloaded),
    size: t.length ? formatBytes(t.length) : "unknown",
    downloadSpeed: formatBytesPerSec(t.downloadSpeed),
    uploadSpeed: formatBytesPerSec(t.uploadSpeed),
    eta: t.done ? "-" : formatEtaShort(t.timeRemaining / 1000),
    peers: t.numPeers,
    savedTo: t.path,
    files: t.ready ? t.files.length : undefined,
  };
}
