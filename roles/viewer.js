import config from "../config.js";
import { createStreamViewer } from "../lib/stream-utils.js";

export function startObsViewer({ fullscreen = false } = {}) {
  return createStreamViewer({
    host: config.desktopHost,
    port: config.obsBroadcastPort,
    title: "OBS-Feed",
    mode: "h264",
    backend: config.obsViewer.backend,
    mpvPath: config.mpvPath,
    gstPath: config.obsViewer.gstPath,
    rotation: config.obsViewer.rotation,
    fullscreen
  });
}