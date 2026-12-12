import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { release as osRelease } from "node:os";

const READY_TIMEOUT_MS = 4_000;
// Uygulama bazlı ses yakalama (process loopback) Windows 10 build 20348 / Windows 11 ile geldi.
const PROCESS_LOOPBACK_MIN_BUILD = 20_348;

/**
 * Yayın sesi yardımcısını yönetir. Tüm ekran paylaşılırken Nexus süreç ağacı hariç sistem
 * sesini, bir pencere paylaşılırken yalnız o pencerenin uygulamasının sesini yakalar ve
 * 48 kHz / stereo / 16 bit PCM'i "share-audio:data" ile renderer'a akıtır.
 */
export function createShareAudioController(resolveHelperPath) {
  let current = null;

  function supported() {
    if (process.platform !== "win32") return false;
    const build = Number(osRelease().split(".")[2]);
    return Number.isFinite(build) && build >= PROCESS_LOOPBACK_MIN_BUILD && existsSync(resolveHelperPath());
  }

  function stop() {
    const session = current;
    current = null;
    if (!session) return;
    try {
      session.child.stdin.end();
    } catch {
      // Süreç zaten kapanmış olabilir.
    }
    setTimeout(() => {
      if (session.child.exitCode === null) session.child.kill();
    }, 500);
  }

  function start(sender, sourceId) {
    stop();
    if (!supported()) return Promise.resolve(false);
    let args;
    if (sourceId.startsWith("window:")) {
      const handle = Number(sourceId.split(":")[1]);
      if (!Number.isSafeInteger(handle) || handle <= 0) return Promise.resolve(false);
      args = ["window", String(handle)];
    } else {
      args = ["exclude", String(process.pid)];
    }
    return new Promise((resolve) => {
      let settled = false;
      const settle = (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      };
      const child = spawn(resolveHelperPath(), args, {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
      const session = { child };
      current = session;
      const timer = setTimeout(() => {
        if (current === session) stop();
        settle(false);
      }, READY_TIMEOUT_MS);
      let remainder = Buffer.alloc(0);
      child.stdout.on("data", (chunk) => {
        if (current !== session || sender.isDestroyed()) return;
        // Kanal sınırları kaymasın diye yalnız tam kareler (4 bayt) gönderilir.
        const data = remainder.length ? Buffer.concat([remainder, chunk]) : chunk;
        const usable = data.length - (data.length % 4);
        remainder = data.subarray(usable);
        if (usable > 0) sender.send("share-audio:data", data.subarray(0, usable));
      });
      let stderr = "";
      child.stderr.on("data", (chunk) => {
        stderr = (stderr + chunk.toString("utf8")).slice(-2_000);
        if (stderr.includes("NEXUS_AUDIO_READY")) settle(true);
      });
      child.on("error", () => {
        if (current === session) current = null;
        settle(false);
      });
      child.on("exit", () => {
        if (current === session) {
          current = null;
          if (!sender.isDestroyed()) sender.send("share-audio:ended");
        }
        settle(false);
      });
      sender.once("destroyed", () => {
        if (current === session) stop();
      });
    });
  }

  return { supported, start, stop };
}
