---
name: torrents
description: Find, download, and stream torrents using the fleapit MCP tools. Use when the user wants to search for a torrent, download a magnet link, check download progress, or watch/stream a video torrent in VLC.
---

# Torrents

The fleapit MCP server provides: `search_torrents`, `download_torrent`, `stream_torrent`, `list_files`, `list_downloads`, `control_torrent`.

## Workflow

1. **Search first.** `search_torrents` with the user's query; pass `category` (movies/tv/anime/games) when obvious — it's faster and cleaner. Results are sorted by seeders.
2. **Pick sensibly.** Prefer high seeders and reasonable size. For movies, a 1–4 GB 1080p file beats a 60 GB remux unless asked. Show the user 2–3 candidates if the choice isn't obvious.
3. **Download or stream:**
   - User wants the file → `download_torrent` with the magnet.
   - User wants to *watch* it → `stream_torrent`; it picks the largest video file and opens VLC automatically. Playback starts within seconds; the download continues behind it.
   - Multi-episode torrent → `list_files` first, then `stream_torrent` with the right `fileIndex`.
4. **Progress.** `list_downloads` shows progress/speed/ETA. Don't poll in a loop unless asked to babysit a download.
5. **Cleanup.** `control_torrent` pauses/resumes; `remove` forgets but keeps files; `delete` also removes files from disk — confirm with the user before `delete`.

## Notes

- Downloads go to `~/Downloads` unless the user gives a folder (or `FLEAPIT_DIR` is set).
- Torrents live only while the MCP server runs; interrupted downloads resume from existing file data when re-added.
- If metadata fetch times out, the swarm is weak — suggest a better-seeded result instead of retrying blindly.
- A seeders count of 0 from a source that doesn't report health means "unknown", not "dead".
