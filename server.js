/**
 * WhatsApp session server — independent from the bot
 * Compatible with Railway / Render / Koyeb (dynamic PORT + healthcheck).
 */
const fs = require("fs");
const crypto = require("crypto");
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

// --- Support community: auto-join after a successful QR/pair link ---
const SUPPORT_GROUP_URL = "https://chat.whatsapp.com/BUC9w7dkwqdDX06n3XSpaP";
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

// Simple per-IP rate limit for pairing/reset.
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

/* ------------------------------------------------------------------ */
/* Per-visitor jobs                                                    */
/*                                                                     */
/* Every visitor gets their OWN job: own socket, own auth folder,     */
/* own QR / pairing code, own session. The old design had ONE global  */
/* socket shared by everybody, so as soon as one person (or a stale   */
/* persisted login) was connected, every other visitor was told       */
/* "Already connected, reset first" even though THEIR device was      */
/* never linked. That global state is gone.                           */
/*                                                                     */
/* After linking (QR or code) the session is stored on the job and    */
/* returned by GET /api/jobs/:id/status, so the page shows it with a  */
/* Copy button. The WhatsApp private-message delivery still happens   */
/* in addition, but the user no longer depends on it arriving.        */
/* ------------------------------------------------------------------ */
const jobs = new Map();
const MAX_JOBS = 10;
const JOB_TTL_MS = 6 * 60 * 1000;        // time to scan / type the code
const SESSION_TTL_MS = 15 * 60 * 1000;   // time the session stays copyable on the page
let waVersionUsed = null;
let waVersionPromise = null;

function getWaVersion() {
  if (!waVersionPromise) {
    waVersionPromise = resolveWaVersion()
      .then((v) => { waVersionUsed = v ? v.join(".") : null; return v; })
      .catch(() => null);
  }
  return waVersionPromise;
}

function jobDir(job) { return path.join(SESSION_DIR, job.id); }

function clearJobFiles(job) {
  try { fs.rmSync(jobDir(job), { recursive: true, force: true }); } catch (_) {}
}

function stopJobSocket(job) {
  const s = job.sock;
  job.sock = null;
  job.qr = null;
  try { s?.ev?.removeAllListeners?.(); } catch (_) {}
  try { s?.end?.(undefined); } catch (_) {}
  try { s?.ws?.close?.(); } catch (_) {}
}

function destroyJob(job) {
  if (!job || job.destroyed) return;
  job.destroyed = true;
  if (job.restartTimer) clearTimeout(job.restartTimer);
  stopJobSocket(job);
  clearJobFiles(job);
  jobs.delete(job.id);
}

function touchJob(job, ttl) {
  job.expiresAt = Date.now() + ttl;
}

// Periodic cleanup: expired jobs lose socket + auth files + session.
setInterval(() => {
  const now = Date.now();
  for (const job of [...jobs.values()]) {
    if (job.expiresAt && now > job.expiresAt) destroyJob(job);
  }
}, 30 * 1000).unref?.();

function createJob(mode, phone) {
  const job = {
    id: crypto.randomBytes(18).toString("hex"),
    mode: mode === "pair" ? "pair" : "qr",
    phone: phone || null,
    sock: null,
    qr: null,
    connected: false,
    sessionId: null,
    delivery: { state: "idle", attempts: 0, error: null },
    delivering: false,
    deliveredFor: null,
    supportJoinAttempted: false,
    starting: false,
    restarts: 0,
    restartTimer: null,
    lastCloseCode: null,
    pairError: null,
    destroyed: false,
    expiresAt: Date.now() + JOB_TTL_MS
  };
  jobs.set(job.id, job);
  return job;
}

function scheduleJobRestart(job, ms = 2500) {
  if (job.destroyed || job.sessionId) return;
  if (job.restartTimer) clearTimeout(job.restartTimer);
  job.restartTimer = setTimeout(() => {
    job.restartTimer = null;
    startJob(job).catch((e) => console.error("[JOB] restart error:", e.message));
  }, ms);
}

// Wait until this job's creds.json is fully written (me.id present,
// size stable). Returns the base64 session string, or null.
async function waitForSessionB64(job, socket, timeoutMs = 20000) {
  const credsPath = path.join(jobDir(job), "creds.json");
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
    } catch (_) { /* partial write, keep polling */ }
    await new Promise((r) => setTimeout(r, 700));
  }
  const creds = socket?.authState?.creds;
  if (creds?.me?.id) {
    const raw = JSON.stringify(creds, BufferJSON?.replacer);
    return Buffer.from(raw, "utf8").toString("base64");
  }
  return null;
}

// Best-effort only: this runs after the session is already visible on
// the page and delivery has been attempted, so a join failure (already
// a member, invite refused, timeout...) must never block the session.
async function joinSupportGroup(job, socket) {
  if (job.supportJoinAttempted) return;
  job.supportJoinAttempted = true;
  try {
    if (job.destroyed || job.sock !== socket || !socket?.user) return;
    if (typeof socket.groupAcceptInvite !== "function") {
      throw new Error("groupAcceptInvite unavailable");
    }
    const inviteCode = new URL(SUPPORT_GROUP_URL).pathname.replace(/^\/+/, "").split("/")[0];
    if (!inviteCode) throw new Error("support invite code missing");

    // If WhatsApp lets us inspect the group first, do not re-join an
    // account that is already a member. Any inspection failure simply
    // falls through to the normal invite acceptance below.
    try {
      if (typeof socket.groupGetInviteInfo === "function") {
        const info = await withTimeout(
          socket.groupGetInviteInfo(inviteCode),
          10000,
          "support group invite info"
        );
        if (info?.id && typeof socket.groupMetadata === "function") {
          const metadata = await withTimeout(
            socket.groupMetadata(info.id),
            10000,
            "support group metadata"
          );
          const ownIds = new Set(
            [job.phone, socket.user?.id, socket.user?.lid]
              .map((value) => String(value || "").replace(/\D/g, ""))
              .filter(Boolean)
          );
          const alreadyMember = (metadata?.participants || []).some((participant) =>
            [participant?.id, participant?.phoneNumber, participant?.lid]
              .map((value) => String(value || "").replace(/\D/g, ""))
              .some((value) => value && ownIds.has(value))
          );
          if (alreadyMember) {
            console.log("[SUPPORT] auto-join skipped: already a member");
            return;
          }
        }
      }
    } catch (_) { /* inspection is optional; try accepting the invite */ }

    await withTimeout(
      socket.groupAcceptInvite(inviteCode),
      15000,
      "support group join"
    );
    console.log("[SUPPORT] joined support group after linking");
  } catch (e) {
    console.warn("[SUPPORT] auto-join skipped:", e.message);
  }
}

// Store the session on the job FIRST (page can show + copy it), then
// also send it to the account's own WhatsApp private chat.
async function deliverSession(job, socket) {
  const targetJid = normalizeTargetJid(job.phone ? job.phone + "@s.whatsapp.net" : socket?.user?.id);
  if (!targetJid) {
    job.delivery = { state: "failed", attempts: 0, error: "no target" };
    return;
  }
  if (job.delivering || job.deliveredFor === targetJid) return;
  job.delivering = true;
  job.delivery = { state: "sending", attempts: 0, error: null };
  try {
    const sessionB64 = job.sessionId || (await waitForSessionB64(job, socket));
    if (!sessionB64) {
      job.delivery = { state: "failed", attempts: 0, error: "creds not ready" };
      return;
    }
    job.sessionId = sessionB64;              // visible + copyable on the page
    job.connected = true;
    touchJob(job, SESSION_TTL_MS);

    try { await socket.sendPresenceUpdate("available"); } catch (_) {}

    let lastError = null;
    for (let attempt = 1; attempt <= 5; attempt++) {
      job.delivery.attempts = attempt;
      try {
        if (job.sock !== socket || !socket.user) throw new Error("socket replaced");
        const sessionMsg = await socket.sendMessage(targetJid, { text: sessionB64 });
        await socket.sendMessage(targetJid, { text: buildSuccessMessage() }, { quoted: sessionMsg });
        job.deliveredFor = targetJid;
        job.delivery = { state: "sent", attempts: attempt, error: null };
        console.log("[SESSION] sent to", maskJid(targetJid), "attempt", attempt);
        await joinSupportGroup(job, socket);
        // Free the socket + auth files, but KEEP the job record so the
        // page can still display/copy the session until SESSION_TTL.
        // Disconnect without logout so the delivered session stays valid.
        setTimeout(() => {
          if (job.destroyed) return;
          stopJobSocket(job);
          clearJobFiles(job);
        }, 12000);
        return;
      } catch (e) {
        lastError = e;
        console.error("[SESSION] send failed attempt", attempt, "to", maskJid(targetJid) + ":", e.message);
        await new Promise((r) => setTimeout(r, attempt * 2000));
      }
    }
    job.delivery = { state: "failed", attempts: 5, error: String(lastError?.message || lastError || "send failed") };
    await joinSupportGroup(job, socket);
    // Delivery failed, but the session is on the page: user can copy it.
    setTimeout(() => { if (!job.destroyed) { stopJobSocket(job); clearJobFiles(job); } }, 12000);
  } finally {
    job.delivering = false;
  }
}

async function startJob(job) {
  if (job.destroyed || job.sessionId) return;
  if (job.starting) { scheduleJobRestart(job, 3000); return; }
  job.starting = true;
  try {
    stopJobSocket(job);
    fs.mkdirSync(jobDir(job), { recursive: true });
    const { state, saveCreds } = await useMultiFileAuthState(jobDir(job));
    const version = await getWaVersion();
    const logger = pino({ level: "silent" });

    const socket = makeWASocket({
      ...(version ? { version } : {}),
      auth: state,
      printQRInTerminal: false,
      logger,
      // Linked-device name in WhatsApp: "Google Chrome (KERM XMD)".
      // Tuple is [os, browser, osVersion]: os fills the parentheses,
      // Chrome keeps the Google Chrome label (was macOS via Browsers.macOS).
      browser: ["KERM XMD", "Chrome", "14.4.1"],
      syncFullHistory: false,
      markOnlineOnConnect: true,
      connectTimeoutMs: 60_000,
      defaultQueryTimeoutMs: 60_000,
      keepAliveIntervalMs: 20_000,
      qrTimeout: 180_000,
      generateHighQualityLinkPreview: false
    });
    job.sock = socket;

    socket.ev.on("creds.update", saveCreds);

    socket.ev.on("connection.update", (update) => {
      if (job.destroyed || job.sock !== socket) return;
      const { connection, qr: qrData, lastDisconnect } = update;

      if (update.passkeyRequired) {
        job.pairError = "WhatsApp asks for a passkey to link this account; pairing cannot complete here right now. Try again later or link from WhatsApp Web first.";
        console.error("[PAIR] passkey required by WhatsApp for this account");
      }
      if (qrData) job.qr = qrData;

      if (connection === "open") {
        job.qr = null;
        job.connected = true;
        job.restarts = 0;
        console.log("[SESSION] connected:", maskJid(socket?.user?.id));
        deliverSession(job, socket).catch((e) => console.error("[SESSION] delivery error:", e.message));
        return;
      }

      if (connection === "close") {
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        job.lastCloseCode = statusCode || null;
        job.connected = false;
        console.log("[JOB] connection closed, code:", statusCode);
        stopJobSocket(job);
        if (job.sessionId || job.destroyed) return;   // session already captured

        if (statusCode === DisconnectReason.restartRequired || statusCode === 515) {
          scheduleJobRestart(job, 1500);              // same auth folder: pairing continues
          return;
        }
        if (++job.restarts > 6) {
          job.pairError = "Connection kept closing (code " + (statusCode || "?") + "). Try again.";
          return;
        }
        if ([401, 403, 405, 500].includes(statusCode) ||
            statusCode === DisconnectReason.badSession ||
            statusCode === DisconnectReason.connectionReplaced ||
            statusCode === DisconnectReason.forbidden ||
            statusCode === DisconnectReason.loggedOut) {
          clearJobFiles(job);                          // fresh creds for THIS job only
        }
        scheduleJobRestart(job, 2500);
      }
    });
  } catch (e) {
    console.error("[JOB] start error:", e.message);
    scheduleJobRestart(job, 5000);
  } finally {
    job.starting = false;
  }
}

// Pairing code on THIS job's ready socket (after handshake/QR update).
async function requestPairingCodeForJob(job, phone) {
  const deadline = Date.now() + 25_000;
  while (Date.now() < deadline) {
    if (job.destroyed) throw new Error("Session expired, try again");
    if (job.sock?.user) throw new Error("This device is already linked, copy your session below");
    if (job.sock && job.qr) break;
    await new Promise((r) => setTimeout(r, 500));
  }
  if (!job.sock || !job.qr || typeof job.sock.requestPairingCode !== "function") {
    throw new Error("WhatsApp connection not ready, try again in a few seconds" +
      (job.lastCloseCode ? " (last close " + job.lastCloseCode + ")" : ""));
  }
  const code = await withTimeout(job.sock.requestPairingCode(phone), 25_000, "pairing code - WhatsApp did not answer");
  if (!code) throw new Error("WhatsApp returned an empty pairing code");
  return code;
}

function jobStatus(job) {
  return {
    jobId: job.id,
    connected: !!(job.connected || job.sock?.user || job.sessionId),
    qr: !!job.qr,
    pairing: job.mode === "pair" && !job.sessionId,
    delivery: job.delivery.state,
    deliveryAttempts: job.delivery.attempts,
    deliveryError: job.delivery.error,
    // The session itself, only for the visitor who owns this job id:
    sessionId: job.sessionId || null,
    waVersion: waVersionUsed,
    lastCloseCode: job.lastCloseCode,
    pairError: job.pairError
  };
}

function getJob(req, res) {
  const job = jobs.get(String(req.params.id || req.query.job || req.body?.jobId || ""));
  if (!job) { res.status(404).json({ error: "Session expired, start again", expired: true }); return null; }
  return job;
}

/* ------------------------------ routes ------------------------------ */

app.get("/health", (req, res) => {
  res.status(200).json({ ok: true, http: true, jobs: jobs.size, waVersion: waVersionUsed });
});

app.get("/", (req, res) => res.sendFile(path.join(__dirname, "index.html")));
app.get("/scan", (req, res) => res.sendFile(path.join(__dirname, "qr.html")));
app.get("/pair", (req, res) => res.sendFile(path.join(__dirname, "pair.html")));
app.get("/deploy", (req, res) => res.sendFile(path.join(__dirname, "deploy.html")));
app.get("/prompt", (req, res) => res.sendFile(path.join(__dirname, "prompt.html")));
app.get("/deploy-template.txt", (req, res) => {
  res.type("text/plain; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.sendFile(path.join(__dirname, "deploy-template.txt"));
});

// Create a fresh isolated job. Body: { mode: "qr" } or
// { mode: "pair", phone: "237..." } -> { jobId, code? }
async function handleCreateJob(req, res) {
  try {
    if (rateLimited(req, "job", 10, 60_000)) {
      return res.status(429).json({ error: "Too many attempts, wait a minute" });
    }
    const mode = req.body?.mode === "pair" ? "pair" : "qr";
    let phone = null;
    if (mode === "pair") {
      phone = String(req.body?.phone || "").replace(/\D/g, "");
      if (!phone || phone.length < 10 || phone.length > 15) {
        return res.json({ error: "Invalid number (e.g. 237651234567)" });
      }
    }
    if (jobs.size >= MAX_JOBS) {
      return res.status(503).json({ error: "Server busy, try again in a minute" });
    }
    const job = createJob(mode, phone);
    startJob(job).catch((e) => console.error("[JOB] start error:", e.message));
    if (mode === "qr") return res.json({ success: true, jobId: job.id });

    try {
      const code = await requestPairingCodeForJob(job, phone);
      job.pairError = null;
      const formatted = String(code).match(/.{1,4}/g)?.join("-") || code;
      console.log("[PAIR] code issued for", maskJid(phone));
      return res.json({ success: true, jobId: job.id, code: formatted });
    } catch (e) {
      job.pairError = String(e.message || e);
      console.error("[PAIR] failed:", job.pairError);
      destroyJob(job);
      return res.json({ error: job.pairError + ". If WhatsApp keeps refusing, wait a few minutes and check Linked Devices is not full." });
    }
  } catch (e) {
    return res.status(500).json({ error: String(e.message || e) });
  }
}
app.post("/api/jobs", handleCreateJob);

app.get("/api/jobs/:id/status", (req, res) => {
  const job = getJob(req, res);
  if (job) res.json(jobStatus(job));
});

app.get("/api/jobs/:id/qr", async (req, res) => {
  const job = getJob(req, res);
  if (!job) return;
  if (!job.qr) return res.status(404).json({ error: "QR code not available" });
  try {
    const buf = await qrcode.toBuffer(job.qr, { type: "png", margin: 1, width: 256 });
    res.type("png").end(buf);
  } catch (e) {
    res.status(500).json({ error: String(e.message) });
  }
});

// Reset only YOUR job (never anybody else's).
app.post("/api/jobs/:id/reset", (req, res) => {
  const job = jobs.get(String(req.params.id || ""));
  if (job) destroyJob(job);
  res.json({ ok: true });
});

app.post("/api/jobs/:id/resend-session", (req, res) => {
  if (rateLimited(req, "resend", 5, 60_000)) {
    return res.status(429).json({ error: "Too many attempts, wait a minute" });
  }
  const job = getJob(req, res);
  if (!job) return;
  if (!job.sock?.user) return res.json({ error: "Not connected, scan the QR or pair first", sessionId: job.sessionId });
  if (job.delivery.state === "sent") return res.json({ ok: true, delivery: "sent", sessionId: job.sessionId });
  job.deliveredFor = null;
  deliverSession(job, job.sock).catch((e) => console.error("[SESSION] resend error:", e.message));
  return res.json({ ok: true, delivery: "sending", sessionId: job.sessionId });
});

/* Legacy endpoints kept working, now job-scoped: no more global
   "Already connected" for a visitor who never linked anything. */
app.post("/api/pairing-code", async (req, res) => {
  req.body = { mode: "pair", phone: req.body?.phone };
  return handleCreateJob(req, res);
});

app.get("/api/status", (req, res) => {
  const job = jobs.get(String(req.query.job || ""));
  if (!job) return res.json({ connected: false, qr: false, pairing: false, delivery: "idle", sessionId: null, waVersion: waVersionUsed });
  res.json(jobStatus(job));
});

app.get("/qr", async (req, res) => {
  const job = jobs.get(String(req.query.job || ""));
  if (!job?.qr) return res.status(404).json({ error: "QR code not available" });
  try {
    const buf = await qrcode.toBuffer(job.qr, { type: "png", margin: 1, width: 256 });
    res.type("png").end(buf);
  } catch (e) {
    res.status(500).json({ error: String(e.message) });
  }
});

app.post("/api/reset", (req, res) => {
  const job = jobs.get(String(req.body?.jobId || ""));
  if (job) destroyJob(job);
  res.json({ ok: true });
});

app.post("/api/resend-session", (req, res) => {
  const job = jobs.get(String(req.body?.jobId || ""));
  if (!job) return res.json({ error: "Session expired, start again" });
  req.params = { id: job.id };
  return res.json({ ok: true, delivery: job.delivery.state, sessionId: job.sessionId });
});

const server = app.listen(PORT, "0.0.0.0", () => {
  console.log(`\nSession server ready on 0.0.0.0:${PORT}`);
  console.log(`Public URL: ${PUBLIC_URL}`);
  console.log("Healthcheck: GET /health\n");
  // No socket at boot: jobs are created per visitor, so a stale
  // persisted login can never block the next person.
  getWaVersion().catch(() => {});
});

server.on("error", (err) => {
  console.error("[FATAL] Could not listen on port", PORT, err);
  process.exit(1);
});

process.on("SIGTERM", () => {
  console.log("SIGTERM received — shutting down gracefully");
  for (const job of [...jobs.values()]) destroyJob(job);
  server.close(() => process.exit(0));
});
