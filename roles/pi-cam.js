import { spawn } from "child_process";
import config from "../config.js";
import { createBroadcastServer } from "../lib/stream-utils.js";

export function startPiCam() {
  const c = config.piCam;
  const broadcast = createBroadcastServer({
    port: c.port,
    syncMode: "h264",
    tag: "pi-cam"
  });

  let proc = null;
  let restartTimer = null;
  let isShuttingDown = false;

  function startCapture() {
    if (isShuttingDown) return;

    const args = [
      "-t", "0",
      "--nopreview",
      "--codec", "h264",
      "--width", String(c.width),
      "--height", String(c.height),
      "--framerate", String(c.fps),
      "--bitrate", String(c.bitRate),
      "--shutter", String(c.shutter),
      "--inline",
      "--flush",
      "--profile", c.profile,
      "--level", String(c.level),
      "--intra", String(c.intra),
      "--denoise", c.denoise,
      "--output", "-"
    ];

    proc = spawn(c.binary, args, { stdio: ["ignore", "pipe", "pipe"] });

    proc.stdout.on("data", (chunk) => broadcast.push(chunk));

    proc.stderr.on("data", (data) => {
      const msg = data.toString().trim();
      if (msg && msg.includes("ERROR")) console.error("[pi-cam]", msg);
    });

    proc.on("close", (code) => {
      proc = null;
      if (!isShuttingDown) {
        console.error(`[pi-cam] ${c.binary} exited (${code}), restarting in 1s...`);
        restartTimer = setTimeout(startCapture, 1000);
      }
    });
  }

  startCapture();

  return {
    stop() {
      isShuttingDown = true;
      if (restartTimer) clearTimeout(restartTimer);
      if (proc) proc.kill();
      broadcast.close();
    }
  };
}