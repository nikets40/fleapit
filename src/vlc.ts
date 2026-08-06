// Launch VLC pointed at a stream URL. Best-effort: streaming still succeeds
// if VLC isn't installed — the caller just gets the URL to open elsewhere.
import { spawn } from "node:child_process";

export async function openInVlc(url: string): Promise<{ launched: boolean; detail: string }> {
  const custom = process.env.VLC_PATH;
  try {
    if (custom) {
      return await launch(custom, [url], `VLC at ${custom}`);
    }
    switch (process.platform) {
      case "darwin":
        return await launch("open", ["-a", "VLC", url], "VLC");
      case "win32":
        return await launch("cmd", ["/c", "start", "", "vlc", url], "VLC");
      default:
        return await launch("vlc", [url], "VLC");
    }
  } catch (err) {
    return {
      launched: false,
      detail: `Could not launch VLC (${(err as Error).message}). Open the stream URL manually.`,
    };
  }
}

function launch(cmd: string, args: string[], label: string): Promise<{ launched: boolean; detail: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { detached: true, stdio: "ignore" });
    child.on("error", reject);
    // `open`/`start` exit immediately; a real player process just detaches.
    const timer = setTimeout(() => {
      child.unref();
      resolve({ launched: true, detail: `${label} launched` });
    }, 1500);
    child.on("exit", (code) => {
      clearTimeout(timer);
      if (code === 0 || code === null) {
        resolve({ launched: true, detail: `${label} launched` });
      } else {
        resolve({ launched: false, detail: `${label} exited with code ${code} — is it installed?` });
      }
    });
  });
}
