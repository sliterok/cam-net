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
  return buf.indexOf(0x47);
}

/**
 * Reusable zero-copy TCP fan-out broadcaster with per-client backpressure protection
 * and automatic frame/packet boundary resync.
 */
export function createBroadcastServer({
  port,
  syncMode = "h264", // "h264" | "mpegts"
  maxSocketBuffer = 2 * 1024 * 1024,
  tag = "broadcast"
}) {
  const clients = new Set();
  const findSync = syncMode === "h264" ? findH264StartFrame : findTsSync;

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
 * Unified low-latency mpv TCP bridge for both raw H.264 (video-only) and MPEG-TS (A/V).
 */
export function createMpvViewer({
  host,
  port,
  title,
  mode = "h264", // "h264" | "mpegts-av"
  mpvPath = "mpv",
  fullscreen = false,
  stallTimeoutMs = 3000,
  reconnectDelayMs = 1000,
  maxPipeBuffer = mode === "h264" ? 512 * 1024 : 1024 * 1024
}) {
  const findSync = mode === "h264" ? findH264StartFrame : findTsSync;

  let player = null;
  let socket = null;
  let reconnectTimer = null;
  let respawnTimer = null;
  let isShuttingDown = false;
  let waitingForSync = true;

  function buildMpvArgs() {
    const base = [
      "--no-cache",
      "--profile=low-latency",
      "--no-border",
      `--title=${title}`,
      "--hwdec=auto-safe"
    ];

    if (fullscreen) base.push("--fs");

    if (mode === "h264") {
      base.push(
        "--untimed",
        "--no-audio",
        "--demuxer-lavf-format=h264",
        "--demuxer-lavf-probesize=32768",
        "--demuxer-lavf-analyzeduration=0"
      );
    } else {
      // MPEG-TS with audio: override low-latency profile's nostreams/zero-buffer
      // so mpv detects both video & audio and keeps tight A/V sync without crackle
      base.push(
        "--demuxer-lavf-format=mpegts",
        "--demuxer-lavf-probe-info=yes",
        "--demuxer-lavf-probesize=65536",
        "--demuxer-lavf-analyzeduration=0.2",
        "--video-sync=audio",
        "--framedrop=vo",
        "--audio-buffer=0.05"
      );
    }

    base.push("-");
    return base;
  }

  function startPlayer() {
    waitingForSync = true;
    player = spawn(mpvPath, buildMpvArgs(), {
      stdio: ["pipe", "ignore", "pipe"]
    });

    player.stderr.on("data", (data) => {
      const msg = data.toString().trim();
      if (msg) console.error(`[mpv:${title}]`, msg);
    });

    player.stdin.on("error", () => {});

    player.on("close", (code) => {
      player = null;
      if (!isShuttingDown) {
        console.log(`[mpv:${title}] Exited (${code}), respawning...`);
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
      console.log(`[${title}] Connected (${mode})`);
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