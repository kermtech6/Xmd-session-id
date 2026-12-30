/**
 * WhatsApp session server — independent from the bot
 * Compatible with Railway / Render / Koyeb (dynamic PORT + healthcheck).
 */
const fs = require("fs");
const path = require("path");
const express = require("express");
const baileys = require("@whiskeysockets/baileys");
const {
  useMultiFileAuthState,
  makeWASocket,
  Browsers,
  DisconnectReason,
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
  jidNormalizedUser,
  BufferJSON
} = baileys;
const { Boom } = require("@hapi/boom");
const qrcode = require("qrcode");
const pino = require("pino");

const SESSION_DIR = path.join(__dirname, "Sessions");
// Railway injects PORT — never hardcode it in the cloud
const PORT = Number(process.env.PORT || process.env.SESSION_PORT || 3999);
const PUBLIC_URL = process.env.RAILWAY_PUBLIC_DOMAIN
  ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}`
  : process.env.RENDER_EXTERNAL_URL ||
    process.env.APP_URL ||
    `http://localhost:${PORT}`;

// --- Support community: links only, never auto-join ---
const SUPPORT_GROUP_URL = "https://chat.whatsapp.com/KC8omWKUjc4Cjw7UpPr3N8";
const SUPPORT_CHANNEL_URL = "https://whatsapp.com/channel/0029VbCgEqc0bIdmRMLots12";
const SUPPORT_NUMBER = "237659535227";
const REPO_URL = "https://github.com/kermtech6/KERM-MD-2";

if (process.env.VERCEL) {
  console.error(
    "[FATAL] Baileys cannot run on Vercel. Use Railway / Render / Koyeb instead."
  );
  process.exit(1);
}

if (!fs.existsSync(SESSION_DIR)) {
  fs.mkdirSync(SESSION_DIR, { recursive: true });
}

const app = express();
app.set("trust proxy", 1);
app.use(express.json({ limit: "32kb" }));
app.use("/api", (req, res, next) => {
  res.setHeader("Cache-Control", "no-store");
  next();
});

// Allow the front-end (Vercel or elsewhere) to call this API directly
app.use((req, res, next) => {
  const origin = req.headers.origin;
  const allow = process.env.CORS_ORIGIN || "*";
  if (allow === "*" || (origin && allow.split(",").map((s) => s.trim()).includes(origin))) {
    res.setHeader("Access-Control-Allow-Origin", allow === "*" ? "*" : origin);
    res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  }
  if (req.method === "OPTIONS") {
    return res.status(204).end();
  }
  next();
});

let sock = null;
let pairingPhone = null;
let globalQr = null;
let globalSession = null;
let starting = false;
let restartTimer = null;
let httpReady = false;
// Delivery state exposed by /api/status (never the session itself):
// idle -> sending -> sent | failed. The QR/pair pages poll this so the
// user sees "sent to your WhatsApp" instead of an endless "preparing".
let delivery = { state: "idle", attempts: 0, error: null };
let delivering = false;
let deliveredFor = null;

function maskJid(jid) {
  const digits = String(jid || "").replace(/\D/g, "");
  return digits ? "***" + digits.slice(-4) : "(unknown)";
}

// sock.user.id carries a device suffix ("number:12@s.whatsapp.net").
// Sending the session to that device JID encrypts it for this companion
// only — the phone never sees it. Always send to the normalized user
// JID so WhatsApp fans out to the primary phone (self-chat).
function normalizeTargetJid(raw) {
  if (!raw) return null;
  let jid = String(raw).includes("@") ? String(raw) : String(raw) + "@s.whatsapp.net";
  if (typeof jidNormalizedUser === "function") {
    try {
      jid = jidNormalizedUser(jid);
    } catch (_) {}
  }
  // Manual fallback: strip ":device" from the user part.
  const [user, server] = jid.split("@");
  return user.split(":")[0] + "@" + (server || "s.whatsapp.net");
}

// Simple per-IP rate limit for pairing/reset (single shared socket:
// one abusive visitor must not lock everyone else out).
const rateHits = new Map();
function rateLimited(req, key, max, windowMs) {
  const id = key + ":" + (req.ip || req.socket?.remoteAddress || "?");
  const now = Date.now();
  const hits = (rateHits.get(id) || []).filter((ts) => now - ts < windowMs);
  hits.push(now);
  rateHits.set(id, hits);
  return hits.length > max;
}

async function resolveWaVersion() {
  try {
    if (typeof fetchLatestWaWebVersion === "function") {
      const live = await fetchLatestWaWebVersion({});
      if (live?.version) {
        console.log(
          "WA Web version:",
          live.version.join("."),
          live.isLatest === false ? "(parsed)" : ""
        );
        return live.version;
      }
    }
  } catch (e) {
    console.warn("fetchLatestWaWebVersion failed:", e.message);
  }
  try {
    const latest = await fetchLatestBaileysVersion();
    console.log(
      "WA Baileys version:",
      latest.version.join("."),
      latest.isLatest ? "(latest)" : "(fallback)"
    );
    return latest.version;
  } catch (e) {
    console.warn("fetchLatestBaileysVersion failed:", e.message);
    return undefined;
  }
}

function clearSessionFiles() {
  try {
    if (!fs.existsSync(SESSION_DIR)) return;
    for (const f of fs.readdirSync(SESSION_DIR)) {
      fs.unlinkSync(path.join(SESSION_DIR, f));
    }
  } catch (_) {}
}

function scheduleRestart(ms = 2500) {
  if (restartTimer) clearTimeout(restartTimer);
  restartTimer = setTimeout(() => {
    restartTimer = null;
    startSession().catch(console.error);
  }, ms);
}

function stopSocket() {
  try {
    sock?.ev?.removeAllListeners?.();
  } catch (_) {}
  try {
    sock?.end?.(undefined);
  } catch (_) {}
  try {
    sock?.ws?.close?.();
  } catch (_) {}
  sock = null;
}

// Wait until creds.json is fully written (me.id present, size stable)
// instead of guessing with a fixed delay after "open". Returns the
// base64 session string, or null on timeout.
async function waitForSessionB64(socket, timeoutMs = 20000) {
  const credsPath = path.join(SESSION_DIR, "creds.json");
  const deadline = Date.now() + timeoutMs;
  let lastSize = -1;
  while (Date.now() < deadline) {
    try {
      if (fs.existsSync(credsPath)) {
        const raw = fs.readFileSync(credsPath, "utf8");
        const creds = JSON.parse(raw);
        if (creds?.me?.id && raw.length === lastSize) {
          return Buffer.from(raw, "utf8").toString("base64");
        }
        lastSize = raw.length;
      }
    } catch (_) {
      // Partial write — keep polling.
    }
    await new Promise((r) => setTimeout(r, 700));
  }
  const creds = socket?.authState?.creds;
  if (creds?.me?.id) {
    const raw = JSON.stringify(creds, BufferJSON?.replacer);
    return Buffer.from(raw, "utf8").toString("base64");
  }
  return null;
}

// Send the SESSION_ID to the connected account's own private chat.
// Retries with backoff: a single transient failure (socket hiccup right
// after pairing) used to lose the session silently forever.
async function deliverSession(socket) {
  const userJid = socket?.user?.id;
  const targetJid = normalizeTargetJid(pairingPhone || userJid);
  if (!targetJid) {
    console.error("[SESSION] no target JID on open, cannot deliver");
    delivery = { state: "failed", attempts: 0, error: "no target" };
    return;
  }
  if (delivering || deliveredFor === targetJid) {
    console.log("[SESSION] delivery already done/in progress for", maskJid(targetJid));
    return;
  }
  delivering = true;
  delivery = { state: "sending", attempts: 0, error: null };
  try {
    const sessionB64 = await waitForSessionB64(socket);
    if (!sessionB64) {
      console.error("[SESSION] creds not ready after timeout for", maskJid(targetJid));
      delivery = { state: "failed", attempts: 0, error: "creds not ready" };
      return;
    }
    globalSession = sessionB64;

    // Presence first: a companion that never announces itself can have
    // its self-messages stuck in "waiting for this message".
    try {
      await socket.sendPresenceUpdate("available");
      console.log("[SESSION] presence available sent");
    } catch (e) {
      console.warn("[SESSION] presence failed:", e.message);
    }

    let lastError = null;
    for (let attempt = 1; attempt <= 5; attempt++) {
      delivery.attempts = attempt;
      try {
        if (sock !== socket || !socket.user) throw new Error("socket replaced");
        console.log(
          "[SESSION] sending to",
          maskJid(targetJid),
          "attempt",
          attempt
        );
        const sessionMsg = await socket.sendMessage(targetJid, { text: sessionB64 });
        await socket.sendMessage(
          targetJid,
          { text: buildSuccessMessage() },
          { quoted: sessionMsg }
        );
        deliveredFor = targetJid;
        delivery = { state: "sent", attempts: attempt, error: null };
        console.log("[SESSION] sent to", maskJid(targetJid), "attempt", attempt);
        pairingPhone = null;
        globalSession = null;
        // Give relay/retry receipts time to settle before wiping creds
        // and freeing the generator for the next visitor. Disconnect
        // without logout so the delivered session stays valid.
        setTimeout(() => {
          if (sock !== socket) return;
          stopSocket();
          clearSessionFiles();
          pairingPhone = null;
          deliveredFor = null;
          delivery = { state: "idle", attempts: 0, error: null };
          scheduleRestart(1500);
        }, 12000);
        return;
      } catch (e) {
        lastError = e;
        console.error(
          "[SESSION] send failed attempt",
          attempt,
          "to",
          maskJid(targetJid) + ":",
          e.message
        );
        await new Promise((r) => setTimeout(r, attempt * 2000));
      }
    }
    delivery = {
      state: "failed",
      attempts: 5,
      error: String(lastError?.message || lastError || "send failed")
    };
    console.error("[SESSION] delivery failed after 5 attempts:", delivery.error);
  } finally {
    delivering = false;
  }
}

function buildSuccessMessage() {
  const bar = "───────────────";
  return (
    "*KERM-MD V2*\n" +
    "_Session Connected_\n" +
    bar + "\n\n" +
    "Your WhatsApp session was generated successfully — quoted above.\n\n" +
    "*SETUP*\n" +
    bar + "\n" +
    "1. Open your KERM-MD-2 deployment settings\n" +
    "2. Paste the quoted string as SESSION_ID\n" +
    "   (environment variable, never in code)\n" +
    "3. Restart / redeploy your bot\n\n" +
    "*RESOURCES*\n" +
    bar + "\n" +
    `Repository  →  ${REPO_URL}\n` +
    `Group       →  ${SUPPORT_GROUP_URL}\n` +
    `Channel     →  ${SUPPORT_CHANNEL_URL}\n` +
    `Support     →  wa.me/${SUPPORT_NUMBER}\n\n` +
    "_Keep this session private. Anyone with it can access your WhatsApp account._\n\n" +
    "Thank you for using KERM-MD V2."
  );
}

app.get("/health", (req, res) => {
  res.status(200).json({
    ok: true,
    http: httpReady,
    whatsapp: !!sock?.user,
    qr: !!globalQr
  });
});

// Home page — choose QR or pairing code
app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "index.html"));
});

// Dedicated QR page (file is qr.html, route is /scan
// since /qr already serves the QR code image below)
app.get("/scan", (req, res) => {
  res.sendFile(path.join(__dirname, "qr.html"));
});

// Dedicated pairing code page
app.get("/pair", (req, res) => {
  res.sendFile(path.join(__dirname, "pair.html"));
});

// Deploy page — Koyeb / Railway / Heroku deploy buttons + index.js
// generator for VPS / Pterodactyl panel. The session is used in the
// visitor's browser only; it is never sent to or logged by this server,
// and never placed in a deploy URL.
app.get("/deploy", (req, res) => {
  res.sendFile(path.join(__dirname, "deploy.html"));
});

// Launcher template downloaded by the deploy page (no session inside,
// placeholder only). Served as text so browsers never execute it.
app.get("/deploy-template.txt", (req, res) => {
  res.type("text/plain; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.sendFile(path.join(__dirname, "deploy-template.txt"));
});

app.get("/qr", async (req, res) => {
  try {
    if (!globalQr) {
      return res.status(404).json({ error: "QR code not available" });
    }
    const buf = await qrcode.toBuffer(globalQr, { type: "png", margin: 1, width: 256 });
    res.type("png").end(buf);
  } catch (e) {
    res.status(500).json({ error: String(e.message) });
  }
});

app.get("/api/status", (req, res) => {
  res.json({
    connected: !!sock?.user,
    qr: !!globalQr,
    pairing: !!pairingPhone,
    delivery: delivery.state,
    deliveryAttempts: delivery.attempts,
    deliveryError: delivery.error
  });
});

// Manual retry if delivery failed while still connected.
app.post("/api/resend-session", async (req, res) => {
  if (rateLimited(req, "resend", 5, 60_000)) {
    return res.status(429).json({ error: "Too many attempts, wait a minute" });
  }
  if (!sock?.user) {
    return res.json({ error: "Not connected, scan the QR or pair first" });
  }
  if (delivery.state === "sent") {
    return res.json({ ok: true, delivery: "sent" });
  }
  deliveredFor = null;
  deliverSession(sock).catch((e) =>
    console.error("[SESSION] resend error:", e.message)
  );
  return res.json({ ok: true, delivery: "sending" });
});

app.post("/api/pairing-code", async (req, res) => {
  try {
    if (rateLimited(req, "pair", 5, 60_000)) {
      return res.status(429).json({ error: "Too many attempts, wait a minute" });
    }
    if (sock?.user) {
      return res.json({ error: "Already connected, reset first" });
    }
    const phone = String(req.body?.phone || "").replace(/\D/g, "");
    if (!phone || phone.length < 10 || phone.length > 15) {
      return res.json({ error: "Invalid number (e.g. 237651234567)" });
    }
    if (!sock) {
      return res.json({ error: "Connection not ready yet, try again in a few seconds" });
    }
    await new Promise((r) => setTimeout(r, 1500));
    if (typeof sock.requestPairingCode !== "function") {
      return res.json({ error: "Connection not ready" });
    }
    pairingPhone = phone + "@s.whatsapp.net";
    const code = await sock.requestPairingCode(phone);
    const formatted = String(code).match(/.{1,4}/g)?.join("-") || code;
    return res.json({ success: true, code: formatted });
  } catch (e) {
    return res.json({ error: String(e.message || e) });
  }
});

app.post("/api/reset", async (req, res) => {
  try {
    if (rateLimited(req, "reset", 5, 60_000)) {
      return res.status(429).json({ error: "Too many resets, wait a minute" });
    }
    stopSocket();
    clearSessionFiles();
    globalQr = null;
    globalSession = null;
    pairingPhone = null;
    deliveredFor = null;
    delivery = { state: "idle", attempts: 0, error: null };
    scheduleRestart(1000);
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: String(e.message || e) });
  }
});

async function startSession() {
  if (starting) return;
  starting = true;

  try {
    stopSocket();
    globalQr = null;

    const { state, saveCreds } = await useMultiFileAuthState(SESSION_DIR);
    const version = await resolveWaVersion();
    const logger = pino({ level: "silent" });

    sock = makeWASocket({
      ...(version ? { version } : {}),
      auth: state,
      printQRInTerminal: false,
      logger,
      browser: Browsers.macOS("Chrome"),
      syncFullHistory: false,
      markOnlineOnConnect: true,
      connectTimeoutMs: 60_000,
      defaultQueryTimeoutMs: 60_000,
      keepAliveIntervalMs: 20_000,
      qrTimeout: 180_000,
      generateHighQualityLinkPreview: false
    });

    sock.ev.on("creds.update", saveCreds);

    sock.ev.on("connection.update", async (update) => {
      const { connection, qr: qrData, lastDisconnect } = update;

      if (qrData) {
        globalQr = qrData;
        console.log("QR ready — open", PUBLIC_URL);
      }

      if (connection === "connecting") {
        console.log("Connecting to WhatsApp...");
      }

      if (connection === "close") {
        const statusCode =
          lastDisconnect?.error instanceof Boom
            ? lastDisconnect.error.output?.statusCode
            : lastDisconnect?.error?.output?.statusCode;

        const loggedOut = statusCode === DisconnectReason.loggedOut;
        console.log("Connection closed, code:", statusCode);

        stopSocket();
        globalQr = null;

        if (statusCode === DisconnectReason.restartRequired || statusCode === 515) {
          console.log("Restart required. Reconnecting...");
          scheduleRestart(1500);
          return;
        }

        if (
          statusCode === DisconnectReason.badSession ||
          statusCode === DisconnectReason.connectionReplaced ||
          statusCode === DisconnectReason.forbidden ||
          statusCode === 401 ||
          statusCode === 403 ||
          statusCode === 405 ||
          statusCode === 500
        ) {
          console.log("Invalid credentials (code", statusCode, "). Resetting...");
          clearSessionFiles();
          globalSession = null;
          scheduleRestart(2000);
          return;
        }

        if (loggedOut) {
          console.log("Logged out. Generating a new QR...");
          clearSessionFiles();
          globalSession = null;
          scheduleRestart(2000);
          return;
        }

        console.log("Reconnecting automatically...");
        scheduleRestart(3000);
        return;
      }

      if (connection === "open") {
        globalQr = null;
        const socket = sock;
        console.log("[SESSION] connected:", maskJid(socket?.user?.id));
        deliverSession(socket).catch((e) =>
          console.error("[SESSION] delivery error:", e.message)
        );
      }
    });
  } catch (e) {
    console.error("Error in startSession:", e);
    scheduleRestart(5000);
  } finally {
    starting = false;
  }
}

const server = app.listen(PORT, "0.0.0.0", () => {
  httpReady = true;
  console.log(`\nSession server ready on 0.0.0.0:${PORT}`);
  console.log(`Public URL: ${PUBLIC_URL}`);
  console.log("Healthcheck: GET /health\n");
  startSession().catch(console.error);
});

server.on("error", (err) => {
  console.error("[FATAL] Could not listen on port", PORT, err);
  process.exit(1);
});

process.on("SIGTERM", () => {
  console.log("SIGTERM received — shutting down gracefully");
  stopSocket();
  server.close(() => process.exit(0));
});
