// fleapit: an MCP server any terminal AI agent (Claude Code, Gemini
// CLI, Codex, OpenCode, ...) can use to search torrents, download them via
// WebTorrent, and stream video files straight to VLC while they download.
//
// Search scrapers under src/vendor/ are from torlink (MIT, baairon/torlink).
// stdout is the MCP transport — all logging must go to stderr.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { SOURCES } from "./vendor/sources/registry";
import type { SourceGroup, TorrentResult } from "./vendor/sources/types";
import { formatBytes } from "./vendor/util/format";
import {
  addTorrent,
  destroyClient,
  fileInfo,
  getClient,
  pickVideoFile,
  requireTorrent,
  torrentStatus,
  DEFAULT_DOWNLOAD_DIR,
} from "./engine";
import { ensureStreamServer, closeStreamServer, streamUrlFor } from "./stream-server";
import { openInVlc } from "./vlc";

const SEARCH_TIMEOUT_MS = 20_000;

const CATEGORY_TO_GROUP: Record<string, SourceGroup | null> = {
  all: null,
  games: "Games",
  movies: "Movies",
  tv: "TV",
  anime: "Anime",
};

// Replaced at build time from package.json (see tsup.config.ts) so the version
// reported over MCP can't drift from the published one.
declare const __FLEAPIT_VERSION__: string;
const VERSION = typeof __FLEAPIT_VERSION__ === "string" ? __FLEAPIT_VERSION__ : "0.0.0-dev";

const server = new McpServer({ name: "fleapit", version: VERSION });

function json(data: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
}

server.registerTool(
  "search_torrents",
  {
    description:
      "Search curated torrent sources (YTS, TPB, 1337x, EZTV, Nyaa, SubsPlease, FitGirl, BitTorrented) " +
      "for a query. Returns results with name, size, seeders, source, and a magnet link ready for " +
      "download_torrent or stream_torrent. Prefer results with more seeders.",
    inputSchema: {
      query: z.string().min(1).describe("What to search for, e.g. a movie or show title"),
      category: z
        .enum(["all", "movies", "tv", "anime", "games"])
        .optional()
        .describe("Restrict to sources for one category (default: all)"),
      limit: z.number().int().min(1).max(100).optional().describe("Max results (default 30)"),
    },
  },
  async ({ query, category = "all", limit = 30 }) => {
    const group = CATEGORY_TO_GROUP[category] ?? null;
    const sources = SOURCES.filter((s) => (group ? s.groups?.includes(group) : true));
    const signal = AbortSignal.timeout(SEARCH_TIMEOUT_MS);

    const offline: string[] = [];
    const settled = await Promise.allSettled(
      sources.map(async (s) => {
        try {
          return await s.search(query, { signal });
        } catch (err) {
          offline.push(s.label);
          console.error(`[fleapit] source ${s.id} failed:`, (err as Error).message);
          return [] as TorrentResult[];
        }
      }),
    );

    const seen = new Set<string>();
    const results = settled
      .flatMap((r) => (r.status === "fulfilled" ? r.value : []))
      .filter((r) => (seen.has(r.infoHash) ? false : (seen.add(r.infoHash), true)))
      .sort((a, b) => b.seeders - a.seeders)
      .slice(0, limit)
      .map((r) => ({
        name: r.name,
        size: formatBytes(r.sizeBytes),
        seeders: r.seeders,
        leechers: r.leechers,
        source: r.source,
        magnet: r.magnet,
      }));

    return json({
      query,
      category,
      results,
      sourcesOffline: offline.length ? offline : undefined,
      note: results.length === 0 ? "No results. Try different keywords or another category." : undefined,
    });
  },
);

server.registerTool(
  "download_torrent",
  {
    description:
      "Start downloading a torrent from a magnet link or infohash. Downloads run in the background; " +
      "poll list_downloads for progress. Files land in the downloads folder unless downloadDir is given.",
    inputSchema: {
      magnet: z.string().min(1).describe("Magnet URI or bare infohash"),
      downloadDir: z.string().optional().describe(`Absolute folder to save into (default ${DEFAULT_DOWNLOAD_DIR})`),
    },
  },
  async ({ magnet, downloadDir }) => {
    const { torrent, alreadyAdded, metadataReady } = await addTorrent(magnet, downloadDir);
    return json({
      status: alreadyAdded ? "already-active" : "started",
      metadataReady,
      torrent: torrentStatus(torrent),
      files: metadataReady ? torrent.files.map(fileInfo) : "still fetching metadata",
    });
  },
);

server.registerTool(
  "stream_torrent",
  {
    description:
      "Stream a torrent's video file to VLC while it downloads. Adds the torrent, starts a local " +
      "HTTP stream server, picks the largest video file (or fileIndex), and launches VLC pointed at it. " +
      "Playback starts as soon as the first pieces arrive; the full download continues in the background.",
    inputSchema: {
      magnet: z.string().min(1).describe("Magnet URI or bare infohash"),
      fileIndex: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe("Specific file to stream (from list_files); default: largest video file"),
      openVlc: z.boolean().optional().describe("Launch VLC automatically (default true)"),
      downloadDir: z.string().optional().describe("Where the file is saved as it streams"),
    },
  },
  async ({ magnet, fileIndex, openVlc = true, downloadDir }) => {
    const { torrent, metadataReady } = await addTorrent(magnet, downloadDir);
    if (!metadataReady) {
      throw new Error(
        "Timed out fetching torrent metadata (weak swarm). The torrent stays active — retry shortly or pick a better-seeded result.",
      );
    }
    const { file, index } = pickVideoFile(torrent, fileIndex);
    file.select();
    await ensureStreamServer(torrent);
    const url = streamUrlFor(torrent.infoHash, index, file.name)!;
    const vlc = openVlc ? await openInVlc(url) : { launched: false, detail: "VLC launch skipped" };
    return json({
      streaming: fileInfo(file, index),
      streamUrl: url,
      vlc: vlc.detail,
      infoHash: torrent.infoHash,
      note: "The stream URL is loopback-only and works in any player. File keeps downloading in the background.",
    });
  },
);

server.registerTool(
  "list_files",
  {
    description: "List the files inside an active torrent, with indexes usable as stream_torrent's fileIndex.",
    inputSchema: {
      infoHash: z.string().min(1).describe("Infohash of an active torrent (see list_downloads)"),
    },
  },
  async ({ infoHash }) => {
    const torrent = await requireTorrent(infoHash);
    if (!torrent.ready) {
      return json({ note: "Metadata not fetched yet; file list unknown. Retry shortly." });
    }
    return json({ name: torrent.name, files: torrent.files.map(fileInfo) });
  },
);

server.registerTool(
  "list_downloads",
  {
    description: "Show all active torrents with progress, speeds, ETA, peers, and save location.",
    inputSchema: {},
  },
  async () => {
    const torrents = getClient().torrents.map(torrentStatus);
    return json({
      downloads: torrents,
      note: torrents.length === 0 ? "Nothing active. Downloads live only while this MCP server runs." : undefined,
    });
  },
);

server.registerTool(
  "control_torrent",
  {
    description:
      "Control an active torrent: pause, resume, remove (forget but keep files on disk), " +
      "or delete (forget AND delete its files).",
    inputSchema: {
      infoHash: z.string().min(1).describe("Infohash of an active torrent"),
      action: z.enum(["pause", "resume", "remove", "delete"]),
    },
  },
  async ({ infoHash, action }) => {
    const torrent = await requireTorrent(infoHash);
    const name = torrent.name || torrent.infoHash;
    switch (action) {
      case "pause":
        torrent.pause();
        return json({ ok: true, action, name });
      case "resume":
        torrent.resume();
        return json({ ok: true, action, name });
      case "remove":
      case "delete": {
        closeStreamServer(torrent.infoHash);
        await new Promise<void>((resolve, reject) =>
          getClient().remove(torrent.infoHash, { destroyStore: action === "delete" }, (err) =>
            err ? reject(err) : resolve(),
          ),
        );
        return json({
          ok: true,
          action,
          name,
          note: action === "delete" ? "Files deleted from disk." : "Files kept on disk.",
        });
      }
    }
  },
);

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(`[fleapit] MCP server ready (downloads → ${DEFAULT_DOWNLOAD_DIR})`);
}

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    void destroyClient().then(() => process.exit(0));
  });
}

main().catch((err) => {
  console.error("[fleapit] fatal:", err);
  process.exit(1);
});
