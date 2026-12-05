import { spawn, spawnSync } from "child_process";
import config from "../config.js";
import { createBroadcastServer } from "../lib/stream-utils.js";

function detectDshowDevices() {
  const res = spawnSync("ffmpeg", [
    "-hide_banner", "-list_devices", "true", "-f", "dshow", "-i", "dummy"
  ], { encoding: "utf8" });

  const lines = (res.stderr || "").split(/\r?\n/);
  const video = [];
  const audio = [];
  let section = null;

  for (const line of lines) {
    if (/DirectShow video devices/i.test(line)) { section = "video"; continue; }
    if (/DirectShow audio devices/i.test(line)) { section = "audio"; continue; }
    if (/Alternative name/i.test(line)) continue;

    const modern = line.match(/"([^"]+)"\s+\((video|audio)\)/i);
    if (modern) {
      (modern[2].toLowerCase() === "video" ? video : audio).push(modern[1]);
      continue;
    }

    const legacy = line.match(/\]\s+"([^"]+)"\s*$/);
    if (legacy && section) {
      (section === "video" ? video : audio).push(legacy[1]);
    }
  }

  return { video, audio };
}

export function startLaptopCam() {
  const c = config.laptopCam;
  const detected = detectDshowDevices();
  console.log("[laptop-cam] Detected cameras:", detected.video);
  console.log("[laptop-cam] Detected microphones:", detected.audio);

  const videoDevice = c.videoDevice || detected.video[0];
  const audioDevice = c.audioDevice || detected.audio[0];

  if (!videoDevice || !audioDevice) {
    console.error("[laptop-cam] Missing camera or microphone.");
    process.exit(1);
  }

  console.log(`[laptop-cam] Using video="${videoDevice}", audio="${audioDevice}"`);

  const broadcast = createBroadcastServer({
    port: c.port,
    syncMode: "mpegts",
    maxSocketBuffer: 512 * 1024,
    tag: "laptop-cam"
  });

  let proc = null;
  let restartTimer = null;
  let isShuttingDown = false;

  function startCapture() {
    if (isShuttingDown) return;

    const videoEncArgs =
      c.videoCodec === "libx264"
        ? ["-c:v", "libx264", "-preset", "ultrafast", "-tune", "zerolatency"]
        : ["-c:v", c.videoCodec];

    proc = spawn("ffmpeg", [
      "-hide_banner",
      "-loglevel", "warning",
      "-fflags", "nobuffer",
      "-f", "dshow",
      "-rtbufsize", "100M",
      "-audio_buffer_size", "20",
      "-video_size", `${c.width}x${c.height}`,
      "-framerate", String(c.fps),
      "-i", `video=${videoDevice}:audio=${audioDevice}`,
      ...videoEncArgs,
      "-pix_fmt", "yuv420p",
      "-b:v", c.videoBitrate,
      "-maxrate", c.videoBitrate,
      "-bufsize", "2M",
      "-g", String(Math.max(15, Math.round(c.fps / 2))),
      "-c:a", "aac",
      "-b:a", "128k",
      "-ar", "48000",
      "-ac", "2",
      "-f", "mpegts",
      "-muxdelay", "0",
      "-muxpreload", "0",
      "-max_delay", "0",
      "-mpegts_flags", "+resend_headers",
      "-pat_period", "0.2",
      "-flush_packets", "1",
      "pipe:1"
    ], { stdio: ["ignore", "pipe", "pipe"] });

    proc.stdout.on("data", (chunk) => broadcast.push(chunk));

    proc.stderr.on("data", (data) => {
      const msg = data.toString().trim();
      if (msg) console.error("[laptop-cam:ffmpeg]", msg);
    });

    proc.on("close", (code) => {
      proc = null;
      if (!isShuttingDown) {
        console.error(`[laptop-cam] Capture exited (${code}), restarting in 1s...`);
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