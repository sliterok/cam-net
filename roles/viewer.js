import config from "../config.js";
import { createMpvViewer } from "../lib/stream-utils.js";

export function startObsViewer({ fullscreen = false } = {}) {
  return createMpvViewer({
    host: config.desktopHost,
    port: config.obsBroadcastPort,
    title: "OBS-Feed",
    mode: "h264",
    mpvPath: config.mpvPath,
    fullscreen
  });
}