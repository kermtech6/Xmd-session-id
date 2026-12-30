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
// Diagnostics exposed by /health + /api/status (no secrets): which WA
// version this socket registered with, last disconnect code, and the
// last pairing error (e.g. passkey required, rate-overlimit). When
// pairing "does not give a code" these say whether WhatsApp refused,
// timed out, or the socket never became ready.
let waVersionUsed = null;
let lastCloseCode = null;
let lastPairError = null;

function withTimeout(promise, ms, label) {
  return Promise.race([
    Promise.resolve(promise),
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error(label + " timeout (" + Math.round(ms / 1000) + "s)")), ms)
    )
  ]);
}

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
  // Hard-capped and isLatest-checked: the fetch helpers never throw,
  // on failure they return the bundled stale version with
  // isLatest=false. Checking only .version silently registered a
  // too-old client (WhatsApp refuses those, 405 client_too_old, and
  // QR/pair linking never completes). An uncapped fetch could also
  // hang startSession forever: no socket, no QR, no pair code.
  // Keep the highest revision among the candidates.
  const candidates = [];
  let waLatest = false;
  try {
    if (typeof fetchLatestWaWebVersion === "function") {
      const live = await withTimeout(fetchLatestWaWebVersion({}), 8000, "wa web version fetch");
      if (live?.version) {
        candidates.push(live.version);
        waLatest = live.isLatest !== false;
        console.log(
          "WA Web version:",
          live.version.join("."),
          waLatest ? "(latest)" : "(stale/failed: " + ((live.error && live.error.message) || live.error || "isLatest=false") + ")"
        );
      }
    }
  } catch (e) {
    console.warn("fetchLatestWaWebVersion failed:", e.message);
  }
  if (!waLatest) {
    try {
      const latest = await withTimeout(fetchLatestBaileysVersion(), 8000, "wa baileys version fetch");
      if (latest?.version) {
        candidates.push(latest.version);
        console.log(
          "WA Baileys version:",
          latest.version.join("."),
          latest.isLatest === false
            ? "(stale/failed: " + ((latest.error && latest.error.message) || latest.error || "isLatest=false") + ")"
            : "(latest)"
        );
      }
    } catch (e) {
      console.warn("fetchLatestBaileysVersion failed:", e.message);
    }
  }
  let best;
  for (const cand of candidates) {
    if (!best || Number(cand[2] || 0) > Number(best[2] || 0)) best = cand;
  }
  waVersionUsed = best ? best.join(".") : null;
  if (!best) console.warn("WA version: both fetches failed, using bundled version");
  return best;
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
    qr: !!globalQr,
    waVersion: waVersionUsed,
    lastCloseCode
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
    deliveryError: delivery.error,
    waVersion: waVersionUsed,
    lastCloseCode,
    pairError: lastPairError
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

// One pairing-code request on a READY socket. WhatsApp only answers
// requestPairingCode after the handshake (first QR update); asking
// 1.5s after socket creation, or on a socket mid-restart, made the
// request hang forever and the page never gave a code (Kerm test).
// Wait for the QR, cap the request, surface the real WhatsApp error
// (rate-overlimit, bad-request...) instead of hanging.
async function requestPairingCodeOnce(phone) {
  const deadline = Date.now() + 25_000;
  while (Date.now() < deadline) {
    if (sock?.user) throw new Error("Already connected, reset first");
    if (sock && globalQr) break;
    if (!sock && !starting) startSession().catch(console.error);
    await new Promise((r) => setTimeout(r, 500));
  }
  if (!sock || !globalQr) {
    throw new Error(
      "WhatsApp connection not ready (no handshake/QR yet" +
        (lastCloseCode ? ", last close " + lastCloseCode : "") +
        "), try again in a few seconds"
    );
  }
  if (typeof sock.requestPairingCode !== "function") {
    throw new Error("Connection not ready");
  }
  const socket = sock;
  const code = await withTimeout(
    socket.requestPairingCode(phone),
    25_000,
    "pairing code - WhatsApp did not answer"
  );
  if (!code) throw new Error("WhatsApp returned an empty pairing code");
  return code;
}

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
    pairingPhone = phone + "@s.whatsapp.net";
    lastPairError = null;
    let code;
    try {
      code = await requestPairingCodeOnce(phone);
    } catch (firstError) {
      // One retry on a completely fresh socket + auth: a hung or
      // refused request can leave creds.me poisoned for this number,
      // and a socket mid-restart never answers. Fresh creds, fresh
      // handshake, then ask again.
      // An explicit WhatsApp refusal (rate-overlimit, bad-request)
      // must not be retried at once: that only deepens the limit.
      if (/rate|bad-request|not-authorized|forbidden/i.test(String(firstError.message || ""))) {
        throw firstError;
      }
      console.error("[PAIR] first attempt failed:", firstError.message, "- retrying on fresh socket");
      lastPairError = String(firstError.message || firstError);
      stopSocket();
      clearSessionFiles();
      globalQr = null;
      scheduleRestart(1000);
      code = await requestPairingCodeOnce(phone);
    }
    lastPairError = null;
    const formatted = String(code).match(/.{1,4}/g)?.join("-") || code;
    console.log("[PAIR] code issued for", maskJid(pairingPhone));
    return res.json({ success: true, code: formatted });
  } catch (e) {
    pairingPhone = null;
    lastPairError = String(e.message || e);
    console.error("[PAIR] failed:", lastPairError);
    return res.json({
      error:
        lastPairError +
        ". If WhatsApp keeps refusing, wait a few minutes (too many attempts) and check Linked Devices is not full."
    });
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
    lastPairError = null;
    delivery = { state: "idle", attempts: 0, error: null };
    scheduleRestart(1000);
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: String(e.message || e) });
  }
});

async function startSession() {
  if (starting) {
    // A start is already in flight (version fetch is capped, so it
    // finishes); retry shortly instead of dropping this restart and
    // leaving the generator with no socket at all.
    scheduleRestart(3000);
    return;
  }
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

      if (update.passkeyRequired) {
        // Some accounts now demand a passkey to link a companion;
        // Baileys cannot complete that handshake. Say so plainly in
        // /api/status instead of leaving the user on a dead QR/code.
        lastPairError =
          "WhatsApp asks for a passkey to link this account; pairing cannot complete here right now. Try again later or link from WhatsApp Web first.";
        console.error("[PAIR] passkey required by WhatsApp for this account");
      }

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
        lastCloseCode = statusCode || null;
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
