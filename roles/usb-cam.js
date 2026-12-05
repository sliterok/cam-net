import fs from "fs";
import path from "path";
import { spawn, spawnSync } from "child_process";
import config from "../config.js";
import { createBroadcastServer } from "../lib/stream-utils.js";

const DEFAULTS = {
  port: 8081,
  device: null,
  inputFormat: "mjpeg",
  width: 1280,
  height: 720,
  fps: 30,
  videoBitrate: "6M",
  bufsize: "1M",
  intra: 30,
  videoCodec: "h264_v4l2m2m",
  preset: "ultrafast",
  v4l2Controls: null
};

function findUsbVideoDevice() {
  const byIdDir = "/dev/v4l/by-id";
  if (fs.existsSync(byIdDir)) {
    const entries = fs.readdirSync(byIdDir).sort();
    const primary = entries.find((e) => /-video-index0$/.test(e))
      || entries.find((e) => !/-video-index\d+$/.test(e));
    if (primary) return path.join(byIdDir, primary);
  }

  const sysDir = "/sys/class/video4linux";
  if (!fs.existsSync(sysDir)) return null;

  const nodes = fs.readdirSync(sysDir)
    .filter((n) => /^video\d+$/.test(n))
    .sort((a, b) => Number(a.slice(5)) - Number(b.slice(5)));

  for (const node of nodes) {
    try {
      const name = fs.readFileSync(path.join(sysDir, node, "name"), "utf8").trim();
      const index = fs.readFileSync(path.join(sysDir, node, "index"), "utf8").trim();
      if (/^(bcm2835|rpi-)/i.test(name) || index !== "0") continue;
      return `/dev/${node}`;
    } catch {
      // Ignore unreadable sysfs entries
    }
  }

  return null;
}

function applyV4l2Controls(device, controls) {
  if (!controls || typeof controls !== "object") return;
  const pairs = Object.entries(controls)
    .filter(([, v]) => v != null)
    .map(([k, v]) => `${k}=${v}`);
  if (pairs.length === 0) return;

  const res = spawnSync("v4l2-ctl", ["-d", device, "-c", pairs.join(",")], {
    encoding: "utf8"
  });
  if (res.status !== 0) {
    const err = (res.stderr || res.error?.message || "").trim();
    console.warn(`[usb-cam] v4l2-ctl failed (${device}): ${err || `exit ${res.status}`}`);
  }
}

function buildFfmpegArgs(c, device) {
  const intra = String(c.intra ?? c.fps);
  const encArgs = c.videoCodec === "libx264"
    ? [
        "-c:v", "libx264",
        "-preset", c.preset,
        "-tune", "zerolatency",
        "-pix_fmt", "yuv420p",
        "-b:v", String(c.videoBitrate),
        "-maxrate", String(c.videoBitrate),
        "-bufsize", String(c.bufsize),
        "-g", intra,
        "-x264-params", `keyint=${intra}:min-keyint=${intra}:scenecut=0:repeat-headers=1`
      ]
    : [
        "-c:v", c.videoCodec,
        "-pix_fmt", "yuv420p",
        "-b:v", String(c.videoBitrate),
        "-g", intra
      ];

  return [
    "-hide_banner",
    "-loglevel", "warning",
    "-nostdin",
    "-fflags", "nobuffer",
    "-flags", "low_delay",
    "-probesize", "32",
    "-analyzeduration", "0",
    "-thread_queue_size", "2",
    "-f", "v4l2",
    ...(c.inputFormat ? ["-input_format", c.inputFormat] : []),
    "-video_size", `${c.width}x${c.height}`,
    "-framerate", String(c.fps),
    "-i", device,
    "-fps_mode", "passthrough",
    "-sws_flags", "fast_bilinear",
    ...encArgs,
    "-an",
    "-f", "h264",
    "-flush_packets", "1",
    "pipe:1"
  ];
}

export function startUsbCam() {
  const c = { ...DEFAULTS, ...config.usbCam };
  const broadcast = createBroadcastServer({
    port: c.port,
    syncMode: "h264",
    maxSocketBuffer: 256 * 1024,
    tag: "usb-cam"
  });

  let proc = null;
  let restartTimer = null;
  let isShuttingDown = false;

  function scheduleRestart(delayMs) {
    if (isShuttingDown || restartTimer) return;
    restartTimer = setTimeout(() => {
      restartTimer = null;
      startCapture();
    }, delayMs);
  }

  function startCapture() {
    if (isShuttingDown) return;

    const device = c.device || findUsbVideoDevice();
    if (!device) {
      console.error("[usb-cam] No USB V4L2 camera found, retrying in 2s...");
      scheduleRestart(2000);
      return;
    }

    applyV4l2Controls(device, c.v4l2Controls);
    console.log(
      `[usb-cam] Using ${device} (${c.width}x${c.height}@${c.fps} ${c.inputFormat || "auto"} -> ${c.videoCodec} ${c.videoBitrate})`
    );

    proc = spawn("ffmpeg", buildFfmpegArgs(c, device), {
      stdio: ["ignore", "pipe", "pipe"]
    });

    proc.stdout.on("data", (chunk) => broadcast.push(chunk));

    proc.stderr.on("data", (data) => {
      const msg = data.toString().trim();
      if (msg) console.error("[usb-cam:ffmpeg]", msg);
    });

    proc.on("error", (err) => {
      console.error("[usb-cam] Failed to spawn ffmpeg:", err.message);
    });

    proc.on("close", (code) => {
      proc = null;
      if (!isShuttingDown) {
        console.error(`[usb-cam] ffmpeg exited (${code}), restarting in 1s...`);
        scheduleRestart(1000);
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
