import net from "net";
import { spawn } from "child_process";

const H264_SOI = Buffer.from([0x00, 0x00, 0x00, 0x01]);

export function findH264StartFrame(buffer, i = -1) {
  while ((i = buffer.indexOf(H264_SOI, i + 1)) !== -1) {
    if (i + 4 < buffer.length && (buffer[i + 4] & 0x1f) === 7) return i; // NAL type 7 (SPS)
  }
  return -1;
}

export function findTsSync(buf) {
  for (let i = 0; i <= buf.length - 189; i++) {
    if (buf[i] === 0x47 && buf[i + 188] === 0x47) return i;
  }
  return -1;
}

export function findTsKeySync(buf) {
  const ts = findTsSync(buf);
  if (ts === -1) return -1;
  const sps = findH264StartFrame(buf, ts - 1);
  if (sps === -1) return -1;

  let lastPat = -1;
  for (let p = ts; p <= sps && p + 4 <= buf.length; p += 188) {
    if (buf[p] === 0x47 && (buf[p + 1] & 0x5f) === 0x40 && buf[p + 2] === 0x00) {
      lastPat = p;
    }
  }
  return lastPat !== -1 ? lastPat : ts;
}

/**
 * Reusable zero-copy TCP fan-out broadcaster with per-client backpressure protection
 * and automatic frame/packet boundary resync.
 */
export function createBroadcastServer({
  port,
  syncMode = "h264", // "h264" | "mpegts"
  maxSocketBuffer = 512 * 1024,
  tag = "broadcast"
}) {
  const clients = new Set();
  const findSync = syncMode === "h264" ? findH264StartFrame : findTsKeySync;

  const server = net.createServer((socket) => {
    const addr = socket.remoteAddress;
    console.log(`[${tag}] Client connected: ${addr}`);

    socket.setNoDelay(true);
    socket.setKeepAlive(true, 2000);
    socket.waitingForSync = true;
    clients.add(socket);

    socket.on("close", () => {
      console.log(`[${tag}] Client disconnected: ${addr}`);
      clients.delete(socket);
    });

    socket.on("error", (err) => {
      console.error(`[${tag}] Client error (${addr}):`, err.message);
      clients.delete(socket);
    });
  });

  function push(chunk) {
    if (clients.size === 0) return;

    for (const client of clients) {
      if (client.destroyed || !client.writable) continue;

      if (client.writableLength > maxSocketBuffer) {
        client.waitingForSync = true;
        continue;
      }

      if (client.waitingForSync) {
        const idx = findSync(chunk);
        if (idx !== -1) {
          client.write(chunk.subarray(idx));
          client.waitingForSync = false;
        }
      } else {
        client.write(chunk);
      }
    }
  }

  server.listen(port, "0.0.0.0", () => {
    console.log(`[${tag}] Listening on tcp://0.0.0.0:${port} (${syncMode})`);
  });

  function close() {
    for (const client of clients) client.destroy();
    clients.clear();
    server.close();
  }

  return { server, push, close, clients };
}

/**
 * Unified low-latency TCP bridge supporting:
 *  - backend: "mpv"     (Windows desktop/laptop; supports "h264" and "mpegts-av")
 *  - backend: "gst-kms" (Raspberry Pi hardware DMABUF decode directly to KMS; "h264" only)
 */
export function createStreamViewer({
  host,
  port,
  title,
  mode = "h264", // "h264" | "mpegts-av"
  backend = "mpv", // "mpv" | "gst-kms"
  mpvPath = "mpv",
  gstPath = "gst-launch-1.0",
  fullscreen = false,
  rotation = null, // Optional kmssink rotation bitmask (null = OBS handles rotation)
  stallTimeoutMs = 3000,
  reconnectDelayMs = 1000,
  maxPipeBuffer = mode === "h264" ? 128 * 1024 : 512 * 1024
}) {
  const findSync = mode === "h264" ? findH264StartFrame : findTsKeySync;

  let player = null;
  let socket = null;
  let reconnectTimer = null;
  let respawnTimer = null;
  let isShuttingDown = false;
  let waitingForSync = true;

  function buildMpvArgs() {
    const base = [
      "--no-cache",
      "--no-demuxer-thread",
      "--demuxer-readahead-secs=0",
      "--profile=low-latency",
      "--no-border",
      `--title=${title}`
    ];

    if (fullscreen) base.push("--fs");

    if (mode === "h264") {
      base.push(
        "--hwdec=auto-safe",
        "--untimed",
        "--no-audio",
        "--demuxer-max-bytes=128KiB",
        "--demuxer-lavf-format=h264",
        "--demuxer-lavf-probesize=32768",
        "--demuxer-lavf-analyzeduration=0"
      );
    } else {
      base.push(
        "--hwdec=no",
        "--demuxer-max-bytes=2MiB",
        "--demuxer-lavf-format=mpegts",
        "--demuxer-lavf-probe-info=yes",
        "--demuxer-lavf-probesize=524288",
        "--demuxer-lavf-analyzeduration=1.0",
        "--video-sync=audio",
        "--framedrop=vo",
        "--audio-buffer=0.02"
      );
    }

    base.push("-");
    return base;
  }

  function buildGstArgs() {
    const args = [
      "-q",
      "fdsrc", "fd=0", "blocksize=65536", "do-timestamp=true", "!",
      "h264parse", "!",
      "v4l2h264dec", "capture-io-mode=4", "!",
      "queue", "max-size-buffers=1", "max-size-bytes=0", "max-size-time=0", "leaky=downstream", "!",
      "kmssink", "sync=false"
    ];

    if (rotation != null) {
      args.push(`plane-properties=s,rotation=${rotation}`);
    }

    return args;
  }

  function startPlayer() {
    waitingForSync = true;
    const isGst = backend === "gst-kms";
    const bin = isGst ? gstPath : mpvPath;
    const args = isGst ? buildGstArgs() : buildMpvArgs();
    const logTag = `${isGst ? "gst" : "mpv"}:${title}`;

    player = spawn(bin, args, {
      stdio: ["pipe", "ignore", "pipe"]
    });

    player.stderr.on("data", (data) => {
      const msg = data.toString().trim();
      if (msg) console.error(`[${logTag}]`, msg);
    });

    player.stdin.on("error", () => {});

    player.on("close", (code) => {
      player = null;
      if (!isShuttingDown) {
        console.log(`[${logTag}] Exited (${code}), respawning...`);
        respawnTimer = setTimeout(startPlayer, 500);
      }
    });
  }

  function scheduleReconnect() {
    if (reconnectTimer || isShuttingDown) return;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connect();
    }, reconnectDelayMs);
  }

  function connect() {
    if (socket) {
      socket.removeAllListeners();
      socket.destroy();
    }

    console.log(`[${title}] Connecting to ${host}:${port}...`);
    const s = new net.Socket();
    socket = s;

    s.setNoDelay(true);
    s.setTimeout(stallTimeoutMs);

    s.connect(port, host, () => {
      console.log(`[${title}] Connected (${mode} via ${backend})`);
      waitingForSync = true;
    });

    s.on("data", (chunk) => {
      if (!player || player.stdin.destroyed || !player.stdin.writable) return;

      if (player.stdin.writableLength > maxPipeBuffer) {
        waitingForSync = true;
        return;
      }

      if (waitingForSync) {
        const idx = findSync(chunk);
        if (idx !== -1) {
          player.stdin.write(chunk.subarray(idx));
          waitingForSync = false;
        }
      } else {
        player.stdin.write(chunk);
      }
    });

    s.on("timeout", () => {
      console.warn(`[${title}] Stream stalled (${stallTimeoutMs}ms), reconnecting...`);
      s.destroy();
    });

    s.on("error", (err) => {
      console.error(`[${title}] Socket error:`, err.message);
    });

    s.on("close", () => {
      console.log(`[${title}] Disconnected`);
      scheduleReconnect();
    });
  }

  startPlayer();
  connect();

  return {
    stop() {
      isShuttingDown = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (respawnTimer) clearTimeout(respawnTimer);
      if (socket) socket.destroy();
      if (player) player.kill();
    }
  };
}

// Alias so roles/desktop-hub.js keeps working without changes
export const createMpvViewer = (opts) =>
  createStreamViewer({ ...opts, backend: "mpv" });