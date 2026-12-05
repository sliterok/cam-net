import { startDesktopHub } from "./roles/desktop-hub.js";
import { startObsRelay } from "./roles/obs-relay.js";
import { startPiCam } from "./roles/pi-cam.js";
import { startUsbCam } from "./roles/usb-cam.js";
import { startLaptopCam } from "./roles/laptop-cam.js";
import { startObsViewer } from "./roles/viewer.js";

const role = process.argv[2];
const fullscreen = process.argv.includes("--fs");

const roles = {
  desktop: () => startDesktopHub(),
  "obs-relay": () => startObsRelay(),
  "pi-cam": () => startPiCam(),
  "usb-cam": () => startUsbCam(),
  "laptop-cam": () => startLaptopCam(),
  "watch-obs": () => startObsViewer({ fullscreen })
};

if (!roles[role]) {
  console.error(`Usage: node index.js <${Object.keys(roles).join("|")}> [--fs]`);
  process.exit(1);
}

const instance = roles[role]();

function shutdown() {
  instance?.stop?.();
  process.exit(0);
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);