// Per-torrent HTTP server with Range support, so VLC (or any player) can
// stream a file while it downloads. WebTorrent marks the pieces behind each
// read stream as critical, so playback position drives piece priority.
// Implemented by hand against file.createReadStream rather than webtorrent's
// bundled server helper, so it doesn't depend on that API surviving upgrades.
import http from "node:http";
import path from "node:path";
import type { Torrent } from "webtorrent";

const MIME: Record<string, string> = {
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".mkv": "video/x-matroska",
  ".webm": "video/webm",
  ".avi": "video/x-msvideo",
  ".mov": "video/quicktime",
  ".wmv": "video/x-ms-wmv",
  ".flv": "video/x-flv",
  ".mpg": "video/mpeg",
  ".mpeg": "video/mpeg",
  ".ts": "video/mp2t",
  ".m2ts": "video/mp2t",
  ".mp3": "audio/mpeg",
  ".flac": "audio/flac",
  ".srt": "text/plain",
};

// One server per torrent, keyed by infohash, on an ephemeral loopback port.
const servers = new Map<string, { server: http.Server; port: number }>();

export async function ensureStreamServer(torrent: Torrent): Promise<number> {
  const existing = servers.get(torrent.infoHash);
  if (existing) return existing.port;

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const index = Number(url.pathname.slice(1).split("/")[0]);
    const file = Number.isInteger(index) ? torrent.files[index] : undefined;
    if (!file || (req.method !== "GET" && req.method !== "HEAD")) {
      res.writeHead(404).end();
      return;
    }

    const total = file.length;
    const type = MIME[path.extname(file.name).toLowerCase()] ?? "application/octet-stream";
    const range = parseRange(req.headers.range, total);

    const headers: http.OutgoingHttpHeaders = {
      "Content-Type": type,
      "Accept-Ranges": "bytes",
    };

    let status = 200;
    let start = 0;
    let end = total - 1;
    if (range) {
      status = 206;
      ({ start, end } = range);
      headers["Content-Range"] = `bytes ${start}-${end}/${total}`;
    }
    headers["Content-Length"] = end - start + 1;
    res.writeHead(status, headers);

    if (req.method === "HEAD") {
      res.end();
      return;
    }

    const stream = file.createReadStream({ start, end });
    stream.pipe(res);
    // A player seeking mid-file aborts the old request; kill its stream so
    // webtorrent stops prioritizing pieces nobody is watching.
    res.on("close", () => stream.destroy());
    stream.on("error", () => res.destroy());
  });

  const port = await new Promise<number>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (addr && typeof addr === "object") resolve(addr.port);
      else reject(new Error("stream server failed to bind"));
    });
  });

  servers.set(torrent.infoHash, { server, port });
  torrent.once("close", () => closeStreamServer(torrent.infoHash));
  return port;
}

export function closeStreamServer(infoHash: string): void {
  const entry = servers.get(infoHash);
  if (!entry) return;
  servers.delete(infoHash);
  entry.server.close();
  entry.server.closeAllConnections();
}

export function streamUrlFor(infoHash: string, fileIndex: number, fileName: string): string | null {
  const entry = servers.get(infoHash);
  if (!entry) return null;
  // The filename suffix is cosmetic but helps VLC pick demuxers and titles.
  return `http://127.0.0.1:${entry.port}/${fileIndex}/${encodeURIComponent(fileName)}`;
}

function parseRange(
  header: string | undefined,
  total: number,
): { start: number; end: number } | null {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m) return null;
  const [, rawStart, rawEnd] = m;
  if (rawStart === "" && rawEnd === "") return null;
  // Suffix form "bytes=-N": the final N bytes (players probe file tails).
  if (rawStart === "") {
    const suffix = Math.min(Number(rawEnd), total);
    return { start: total - suffix, end: total - 1 };
  }
  const start = Number(rawStart);
  const end = rawEnd === "" ? total - 1 : Math.min(Number(rawEnd), total - 1);
  if (start > end || start >= total) return null;
  return { start, end };
}
