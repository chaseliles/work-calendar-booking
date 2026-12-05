// Client Work Calendar server: serves calendar.html and a password-protected JSON data API.
// No npm dependencies. Listens on 127.0.0.1 only; IIS (URL Rewrite + ARR) proxies to it.
"use strict";
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const DIR = __dirname;
const CONFIG_FILE = path.join(DIR, "config.json");
const DATA_DIR = path.join(DIR, "data");
const DATA_FILE = path.join(DATA_DIR, "calendar-data.json");
const BACKUP_DIR = path.join(DATA_DIR, "backups");
const RECEIPT_DIR = path.join(DATA_DIR, "receipts");
const MAX_RECEIPT = 15 * 1024 * 1024;
const SESSIONS_FILE = path.join(DATA_DIR, "sessions.json");
const HTML_FILE = path.join(DIR, "calendar.html");
const SEED_FILE = path.join(DIR, "seed-data.json");
const LOG_FILE = path.join(DIR, "logs", "app.log");

const PREFIX = "/work/calendar";
const COOKIE = "cwc_session";
const SESSION_DAYS = 30;
const MAX_BACKUPS = 200;
const FAIL_WINDOW_MS = 15 * 60 * 1000;
const FAIL_LIMIT_IP = 5;
const FAIL_LIMIT_GLOBAL = 50;
const MAX_BODY = 5 * 1024 * 1024;

fs.mkdirSync(BACKUP_DIR, { recursive: true });
fs.mkdirSync(RECEIPT_DIR, { recursive: true });
fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true });

function log(msg) {
  try { fs.appendFileSync(LOG_FILE, new Date().toISOString() + " " + msg + "\n"); } catch (e) {}
}
function readJson(f, dflt) { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch (e) { return dflt; } }
function writeJsonAtomic(f, obj) {
  const tmp = f + "." + process.pid + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 1));
  fs.renameSync(tmp, f);
}
function loadConfig() { return readJson(CONFIG_FILE, {}); }
const cfg0 = loadConfig();
const PORT = cfg0.port || 3003;

// ---------- password ----------
function verifyPassword(pw) {
  const cfg = loadConfig(); // re-read so set-password.js takes effect without restart
  const h = cfg.password;
  if (!h || !h.salt || !h.hash) return false;
  const derived = crypto.scryptSync(String(pw), Buffer.from(h.salt, "base64"), 64, { N: h.N || 16384, r: h.r || 8, p: h.p || 1, maxmem: 64 * 1024 * 1024 });
  const want = Buffer.from(h.hash, "base64");
  return want.length === derived.length && crypto.timingSafeEqual(want, derived);
}

// ---------- sessions (persisted; only SHA-256 of tokens stored) ----------
let sessions = readJson(SESSIONS_FILE, {});
function tokHash(t) { return crypto.createHash("sha256").update(t).digest("hex"); }
function saveSessions() {
  const now = Date.now();
  for (const k of Object.keys(sessions)) if (sessions[k].expires < now) delete sessions[k];
  try { writeJsonAtomic(SESSIONS_FILE, sessions); } catch (e) { log("session save failed " + e.message); }
}
function parseCookies(req) {
  const out = {};
  (req.headers.cookie || "").split(";").forEach(p => {
    const i = p.indexOf("="); if (i < 0) return;
    out[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim());
  });
  return out;
}
function getSession(req) {
  const t = parseCookies(req)[COOKIE];
  if (!t || !/^[A-Za-z0-9_-]{20,}$/.test(t)) return null;
  const s = sessions[tokHash(t)];
  if (!s) return null;
  if (s.expires < Date.now()) { delete sessions[tokHash(t)]; saveSessions(); return null; }
  return { token: t, s };
}
function cookieHeader(val, maxAge) {
  return COOKIE + "=" + val + "; Path=" + PREFIX + "; Max-Age=" + maxAge + "; HttpOnly; Secure; SameSite=Lax";
}

// ---------- rate limiting of failed logins ----------
const fails = new Map(); // ip -> [timestamps]
let globalFails = [];
function clientIp(req) {
  const cf = req.headers["cf-connecting-ip"];
  if (cf) return String(cf).trim();
  const xff = req.headers["x-forwarded-for"];
  if (xff) return String(xff).split(",")[0].trim();
  return req.socket.remoteAddress || "?";
}
// IPv6 clients rotate addresses inside their /64, so rate-limit IPv6 by /64 prefix.
function limitKey(ip) {
  if (ip.includes(":") && !ip.startsWith("::ffff:")) {
    const parts = ip.split("::")[0].split(":");
    const full = ip.includes("::") ? parts : ip.split(":");
    return full.slice(0, 4).map(x => x || "0").join(":") + "::/64";
  }
  return ip.replace(/^::ffff:/, "");
}
function recent(arr) { const cut = Date.now() - FAIL_WINDOW_MS; return arr.filter(t => t > cut); }
function isLimited(ip) {
  ip = limitKey(ip);
  globalFails = recent(globalFails);
  const a = recent(fails.get(ip) || []); fails.set(ip, a);
  return a.length >= FAIL_LIMIT_IP || globalFails.length >= FAIL_LIMIT_GLOBAL;
}
function noteFail(ip) {
  ip = limitKey(ip);
  const a = recent(fails.get(ip) || []); a.push(Date.now()); fails.set(ip, a);
  globalFails.push(Date.now());
}

// ---------- data ----------
function readData() {
  const d = readJson(DATA_FILE, null);
  if (d) return d;
  const seed = readJson(SEED_FILE, null);
  const init = { rev: crypto.randomBytes(8).toString("hex"), updatedAt: new Date().toISOString(), data: seed };
  if (seed) writeJsonAtomic(DATA_FILE, init);
  return init;
}
function stampName() { return new Date().toISOString().replace(/[:.]/g, "-"); }
function writeData(data, ip) {
  const rec = { rev: crypto.randomBytes(8).toString("hex"), updatedAt: new Date().toISOString(), data };
  writeJsonAtomic(DATA_FILE, rec);
  fs.writeFileSync(path.join(BACKUP_DIR, "calendar-data-" + stampName() + "-" + rec.rev.slice(0, 4) + ".json"), JSON.stringify(rec));
  try {
    const files = fs.readdirSync(BACKUP_DIR).filter(f => f.startsWith("calendar-data-")).sort();
    for (const f of files.slice(0, Math.max(0, files.length - MAX_BACKUPS))) fs.unlinkSync(path.join(BACKUP_DIR, f));
  } catch (e) { log("prune failed " + e.message); }
  log("data written rev=" + rec.rev + " events=" + data.events.length + " ip=" + ip);
  return rec;
}

// ---------- http helpers ----------
const SEC_HEADERS = {
  "Cache-Control": "no-store",
  "X-Frame-Options": "DENY",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "same-origin",
  "X-Robots-Tag": "noindex, nofollow",
};
function send(res, code, body, type, extra) {
  const h = Object.assign({}, SEC_HEADERS, { "Content-Type": type || "text/plain; charset=utf-8" }, extra || {});
  res.writeHead(code, h);
  res.end(body);
}
function json(res, code, obj, extra) { send(res, code, JSON.stringify(obj), "application/json; charset=utf-8", extra); }
// Reads the body; past `max` bytes it keeps draining but drops data and resolves { tooLarge: true }.
function readRaw(req, max) {
  return new Promise((resolve, reject) => {
    let n = 0, over = false; const chunks = [];
    req.on("data", c => { n += c.length; if (n > max) { over = true; chunks.length = 0; } else if (!over) chunks.push(c); });
    req.on("end", () => resolve(over ? { tooLarge: true } : { buf: Buffer.concat(chunks) }));
    req.on("error", reject);
  });
}
async function readBody(req) {
  const r = await readRaw(req, MAX_BODY);
  if (r.tooLarge) throw new Error("too large");
  return r.buf.toString("utf8");
}
// Identify allowed receipt types by magic bytes (never by name or Content-Type).
function sniff(b) {
  if (b.length >= 3 && b[0] === 0xFF && b[1] === 0xD8 && b[2] === 0xFF) return { ext: "jpg", type: "image/jpeg" };
  if (b.length >= 8 && b.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]))) return { ext: "png", type: "image/png" };
  if (b.length >= 12 && b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WEBP") return { ext: "webp", type: "image/webp" };
  if (b.length >= 5 && b.toString("latin1", 0, 5) === "%PDF-") return { ext: "pdf", type: "application/pdf" };
  if (b.length >= 12 && b.toString("latin1", 4, 8) === "ftyp") {
    const brands = [b.toString("latin1", 8, 12)];
    const boxLen = b.readUInt32BE(0);
    for (let o = 16; o + 4 <= Math.min(boxLen, b.length, 64); o += 4) brands.push(b.toString("latin1", o, o + 4));
    if (brands.some(x => ["heic", "heix", "hevc", "hevx", "heim", "heis", "mif1", "msf1"].includes(x))) return { ext: "heic", type: "image/heic" };
  }
  return null;
}
const RECEIPT_TYPES = { jpg: "image/jpeg", png: "image/png", webp: "image/webp", heic: "image/heic", pdf: "application/pdf" };
const RECEIPT_ID = /^([a-f0-9]{32})\.(jpg|png|webp|heic|pdf)$/;
function esc(s) { return String(s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])); }
function loginPage(msg) {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex,nofollow"><title>Sign in — Client Work Calendar</title>
<style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#f6f7f9;font:15px/1.4 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;color:#1f2933}
form{background:#fff;border:1px solid #e3e6eb;border-radius:12px;padding:24px 26px;width:100%;max-width:340px;box-shadow:0 8px 30px rgba(0,0,0,.06)}
h1{font-size:18px;margin:0 0 14px}input{width:100%;box-sizing:border-box;font:inherit;padding:9px 11px;border:1px solid #cfd5dd;border-radius:8px;margin:6px 0 14px}
button{width:100%;font:inherit;padding:9px;border:0;border-radius:8px;background:#2563eb;color:#fff;cursor:pointer}.msg{color:#c62828;font-size:13px;margin:0 0 10px}</style></head>
<body><form method="post" action="${PREFIX}/login"><h1>Client Work Calendar</h1>${msg ? `<p class="msg">${esc(msg)}</p>` : ""}
<label for="pw">Password</label><input id="pw" name="password" type="password" autocomplete="current-password" autofocus required>
<button type="submit">Sign in</button></form></body></html>`;
}

// ---------- server ----------
const server = http.createServer(async (req, res) => {
  const ip = clientIp(req);
  try {
    const u = new URL(req.url, "http://localhost");
    let p = u.pathname;
    if (p === PREFIX) return send(res, 301, "", "text/plain", { Location: PREFIX + "/" });
    if (!p.startsWith(PREFIX + "/")) return send(res, 404, "Not found");
    p = p.slice(PREFIX.length); // "/..."
    const sess = getSession(req);

    if (p === "/" || p === "/index.html") {
      if (req.method !== "GET" && req.method !== "HEAD") return send(res, 405, "Method not allowed");
      if (!sess) return send(res, 200, loginPage(u.searchParams.get("e") === "1" ? "Wrong password." : u.searchParams.get("e") === "2" ? "Too many attempts. Try again in 15 minutes." : ""), "text/html; charset=utf-8");
      return send(res, 200, fs.readFileSync(HTML_FILE), "text/html; charset=utf-8");
    }

    if (p === "/login") {
      if (req.method !== "POST") return send(res, 303, "", "text/plain", { Location: PREFIX + "/" });
      if (isLimited(ip)) { log("login rate-limited ip=" + ip); return send(res, 429, loginPage("Too many attempts. Try again in 15 minutes."), "text/html; charset=utf-8", { "Retry-After": "900" }); }
      const body = await readBody(req);
      const pw = new URLSearchParams(body).get("password") || "";
      if (!pw || !verifyPassword(pw)) {
        noteFail(ip); log("login failed ip=" + ip);
        return send(res, 401, loginPage("Wrong password."), "text/html; charset=utf-8");
      }
      fails.delete(limitKey(ip));
      const token = crypto.randomBytes(32).toString("base64url");
      sessions[tokHash(token)] = { created: Date.now(), expires: Date.now() + SESSION_DAYS * 86400000, ip, ua: String(req.headers["user-agent"] || "").slice(0, 120) };
      saveSessions(); log("login ok ip=" + ip);
      return send(res, 303, "", "text/plain", { Location: PREFIX + "/", "Set-Cookie": cookieHeader(token, SESSION_DAYS * 86400) });
    }

    if (p === "/logout") {
      if (sess) { delete sessions[tokHash(sess.token)]; saveSessions(); }
      return send(res, 303, "", "text/plain", { Location: PREFIX + "/", "Set-Cookie": cookieHeader("", 0) });
    }

    if (p === "/api/receipts" || p === "/api/receipts/") {
      if (!sess) return json(res, 401, { error: "not signed in" });
      if (req.method !== "POST") return json(res, 405, { error: "method not allowed" });
      // Oversized bodies are drained (not cut off) so IIS/ARR relays a clean 413 instead of a 502.
      const r = await readRaw(req, MAX_RECEIPT);
      if (r.tooLarge) return json(res, 413, { error: "file is over 15 MB" });
      if (!r.buf.length) return json(res, 400, { error: "empty file" });
      const kind = sniff(r.buf);
      if (!kind) { log("receipt rejected (type) ip=" + ip); return json(res, 415, { error: "only JPEG, PNG, HEIC, WebP or PDF files are accepted" }); }
      const id = crypto.randomBytes(16).toString("hex") + "." + kind.ext;
      fs.writeFileSync(path.join(RECEIPT_DIR, id), r.buf, { flag: "wx" });
      log("receipt stored " + id + " bytes=" + r.buf.length + " ip=" + ip);
      return json(res, 201, { id, type: kind.type, size: r.buf.length });
    }
    if (p.startsWith("/api/receipts/")) {
      if (!sess) return json(res, 401, { error: "not signed in" });
      const m = RECEIPT_ID.exec(p.slice("/api/receipts/".length));
      if (!m) return json(res, 404, { error: "not found" });
      const f = path.join(RECEIPT_DIR, m[0]);
      if (req.method === "GET" || req.method === "HEAD") {
        let buf; try { buf = fs.readFileSync(f); } catch (e) { return json(res, 404, { error: "not found" }); }
        const extra = { "Content-Disposition": "inline; filename=\"receipt-" + m[1].slice(0, 8) + "." + m[2] + "\"", "Cache-Control": "private, no-store" };
        if (m[2] !== "pdf") extra["Content-Security-Policy"] = "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox";
        return send(res, 200, req.method === "HEAD" ? "" : buf, RECEIPT_TYPES[m[2]], extra);
      }
      if (req.method === "DELETE") {
        try { fs.unlinkSync(f); log("receipt deleted " + m[0] + " ip=" + ip); } catch (e) { return json(res, 404, { error: "not found" }); }
        return json(res, 200, { ok: true });
      }
      return json(res, 405, { error: "method not allowed" });
    }

    if (p === "/api/data") {
      if (!sess) return json(res, 401, { error: "not signed in" });
      if (req.method === "GET") {
        const d = readData();
        return json(res, 200, { rev: d.rev, updatedAt: d.updatedAt, data: d.data });
      }
      if (req.method === "PUT") {
        if (!/^application\/json/i.test(req.headers["content-type"] || "")) return json(res, 415, { error: "JSON required" });
        let obj;
        try { obj = JSON.parse(await readBody(req)); } catch (e) { return json(res, 400, { error: "bad JSON" }); }
        if (!obj || !Array.isArray(obj.events) || !Array.isArray(obj.categories) || (obj.materials != null && !Array.isArray(obj.materials))) return json(res, 400, { error: "events and categories arrays required" });
        const rec = writeData(obj, ip);
        return json(res, 200, { ok: true, rev: rec.rev, updatedAt: rec.updatedAt });
      }
      return json(res, 405, { error: "method not allowed" });
    }
    return send(res, 404, "Not found");
  } catch (e) {
    log("error " + (e && e.stack || e));
    if (!res.headersSent) send(res, 500, "Server error");
  }
});
server.listen(PORT, "127.0.0.1", () => { readData(); log("listening on 127.0.0.1:" + PORT); });
