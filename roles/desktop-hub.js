import config from "../config.js";
import { createMpvViewer } from "../lib/stream-utils.js";
import { startObsRelay } from "./obs-relay.js";

export function startDesktopHub() {
  const relay = startObsRelay();

  const viewers = config.desktopViews.map((cam) =>
    createMpvViewer({
      host: cam.host,
      port: cam.port,
      title: cam.name,
      mode: cam.mode,
      mpvPath: config.mpvPath
    })
  );

  return {
    stop() {
      for (const v of viewers) v.stop();
      relay.stop();
    }
  };
}