import { spawn } from "child_process";
import config from "../config.js";
import { createBroadcastServer } from "../lib/stream-utils.js";

export function startObsRelay() {
  const { obsBroadcastPort, obsIngest } = config;
  const broadcast = createBroadcastServer({
    port: obsBroadcastPort,
    syncMode: "h264",
    tag: "obs-relay"
  });

  let ff = null;
  let restartTimer = null;
  let isShuttingDown = false;

  function buildFfmpegArgs() {
    const commonIn = [
      "-hide_banner",
      "-loglevel", "warning",
      "-fflags", "nobuffer+flush_packets",
      "-flags", "low_delay",
      "-avioflags", "direct",
      "-probesize", "32768",
      "-analyzeduration", "100000"
    ];

    if (obsIngest.protocol === "srt") {
      return [
        ...commonIn,
        "-i", obsIngest.srtUrl,
        "-c:v", "copy",
        "-an",
        "-f", "h264",
        "-flush_packets", "1",
        "pipe:1"
      ];
    }

    // Default: local RTMP
    return [
      ...commonIn,
      "-f", "flv",
      "-listen", "1",
      "-i", obsIngest.rtmpUrl,
      "-c:v", "copy",
      "-bsf:v", "h264_mp4toannexb",
      "-an",
      "-f", "h264",
      "-flush_packets", "1",
      "pipe:1"
    ];
  }

  function startIngest() {
    if (isShuttingDown) return;

    const target = obsIngest.protocol === "srt" ? obsIngest.srtUrl : obsIngest.rtmpUrl;
    console.log(`[obs-relay] Listening for OBS on ${target}`);

    ff = spawn("ffmpeg", buildFfmpegArgs(), {
      stdio: ["ignore", "pipe", "pipe"]
    });

    ff.stdout.on("data", (chunk) => broadcast.push(chunk));

    ff.stderr.on("data", (data) => {
      const msg = data.toString().trim();
      if (msg) console.error("[obs-relay:ffmpeg]", msg);
    });

    ff.on("close", (code) => {
      ff = null;
      if (!isShuttingDown) {
        console.log(`[obs-relay] OBS disconnected (code ${code}), re-listening...`);
        restartTimer = setTimeout(startIngest, 300);
      }
    });
  }

  startIngest();

  return {
    stop() {
      isShuttingDown = true;
      if (restartTimer) clearTimeout(restartTimer);
      if (ff) ff.kill();
      broadcast.close();
    }
  };
}