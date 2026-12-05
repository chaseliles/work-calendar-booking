import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import net from "node:net";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = __dirname;
const dataDir = path.join(root, "data");
const uploadDir = path.join(dataDir, "uploads");
const storePath = path.join(dataDir, "store.json");
const cfgPath = path.join(root, "config.json");

fs.mkdirSync(uploadDir, { recursive: true });

function hashPin(pin, salt) {
  const s = salt || crypto.randomBytes(16).toString("hex");
  const hash = crypto.scryptSync(String(pin), s, 32).toString("hex");
  return { salt: s, hash };
}

function pinMatches(pin, rec) {
  if (!rec || !rec.hash || !rec.salt) return false;
  try {
    const h = crypto.scryptSync(String(pin), rec.salt, 32);
    const a = Buffer.from(rec.hash, "hex");
    if (h.length !== a.length) return false;
    return crypto.timingSafeEqual(h, a);
  } catch {
    return false;
  }
}

function loadCfg() {
  if (!fs.existsSync(cfgPath)) {
    // First run: start from the example config (change the PIN and password right away).
    fs.copyFileSync(path.join(root, "config.example.json"), cfgPath);
  }
  const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
  if (cfg.adminPinHash && cfg.adminPinHash.hash) {
    if (Object.prototype.hasOwnProperty.call(cfg, "adminPin")) {
      delete cfg.adminPin;
      fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2) + "\n");
    }
    return cfg;
  }
  if (cfg.adminPin) {
    cfg.adminPinHash = hashPin(cfg.adminPin);
    delete cfg.adminPin;
    fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2) + "\n");
  }
  return cfg;
}

function loadStore() {
  if (!fs.existsSync(storePath)) {
    const cfg = loadCfg();
    return { hours: cfg.hours, blocks: [], bookings: [], messages: [], seq: 1 };
  }
  return JSON.parse(fs.readFileSync(storePath, "utf8"));
}

function saveStore(s) {
  const tmp = storePath + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(s, null, 2));
  fs.renameSync(tmp, storePath);
}

const tokens = new Map();
const adminTokens = new Map();

function token() {
  return crypto.randomBytes(24).toString("hex");
}

function auth(req, map) {
  const h = req.headers.authorization || "";
  const t = h.startsWith("Bearer ") ? h.slice(7) : "";
  const rec = map.get(t);
  if (!rec || rec.exp < Date.now()) {
    if (t) map.delete(t);
    return null;
  }
  return rec;
}

function send(res, code, obj, extra) {
  const body = JSON.stringify(obj);
  const headers = {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    ...(extra || {}),
  };
  res.writeHead(code, headers);
  res.end(body);
}

function readFeedbackQueue() {
  const dir = path.join(dataDir, "feedback-hub");
  const inboxPath = path.join(dir, "inbox.jsonl");
  const seenPath = path.join(dir, "seen.txt");
  const seen = new Set();
  if (fs.existsSync(seenPath)) {
    String(fs.readFileSync(seenPath, "utf8"))
      .split(/\r?\n/)
      .forEach((l) => {
        const id = l.trim();
        if (id) seen.add(id);
      });
  }
  const pending = [];
  const working = [];
  const workingIds = new Set();
  const workingPath = path.join(dir, "working.json");
  if (fs.existsSync(workingPath)) {
    try {
      const w = JSON.parse(fs.readFileSync(workingPath, "utf8"));
      (Array.isArray(w) ? w : []).forEach((item) => {
        if (item && item.id && !seen.has(item.id)) {
          working.push(item);
          workingIds.add(item.id);
        }
      });
    } catch {
      /* ignore */
    }
  }
  if (fs.existsSync(inboxPath)) {
    String(fs.readFileSync(inboxPath, "utf8"))
      .split("\n")
      .forEach((line) => {
        if (!line.trim()) return;
        let rec;
        try {
          rec = JSON.parse(line);
        } catch {
          return;
        }
        if (!rec || !rec.id) return;
        const shots = Array.isArray(rec.screenshots) ? rec.screenshots : [];
        if (rec.text === "probe" && !shots.length) return;
        const item = {
          id: rec.id,
          text: String(rec.text || "").slice(0, 280),
          page: String(rec.page || rec.href || "").slice(0, 120),
          href: String(rec.href || "").slice(0, 200),
          created: rec.created || "",
        };
        if (!seen.has(rec.id) && !workingIds.has(rec.id)) pending.push(item);
      });
  }
  pending.reverse();
  working.reverse();
  return {
    pending: pending.slice(0, 12),
    working: working.slice(0, 12),
    actions: readActions(),
  };
}

function actionsPath() {
  return path.join(dataDir, "feedback-hub", "actions.json");
}

function readActions() {
  const p = actionsPath();
  if (!fs.existsSync(p)) return [];
  try {
    const j = JSON.parse(fs.readFileSync(p, "utf8"));
    const arr = Array.isArray(j) ? j : [];
    return arr
      .filter((x) => x && x.text)
      .slice(-12)
      .reverse()
      .map((x) => ({
        id: x.id || "",
        text: String(x.text).slice(0, 280),
        href: String(x.href || x.page || "").slice(0, 200),
        created: x.created || "",
      }));
  } catch {
    return [];
  }
}

function appendAction(item) {
  const p = actionsPath();
  let arr = [];
  try {
    const j = JSON.parse(fs.readFileSync(p, "utf8"));
    if (Array.isArray(j)) arr = j;
  } catch {
    /* start empty */
  }
  if (item && item.id) arr = arr.filter((x) => !x || x.id !== item.id);
  arr.push(item);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(arr.slice(-40), null, 2));
}

function parseSlotDate(slot) {
  if (!slot) return null;
  const d = new Date(String(slot).includes("T") && String(slot).length < 20 ? slot + ":00" : slot);
  return Number.isNaN(d.getTime()) ? null : d;
}

function ampmFromHm(hm) {
  const [h0, m0] = String(hm || "0:00").split(":").map(Number);
  const ap = h0 >= 12 ? "PM" : "AM";
  let h = h0 % 12;
  if (h === 0) h = 12;
  return h + ":" + String(m0 || 0).padStart(2, "0") + " " + ap;
}

function prettySlot(slot, hours) {
  const d = parseSlotDate(slot);
  if (!d) return slot ? String(slot) : "";
  const hrs = Number(hours) > 0 ? Number(hours) : 2;
  const end = new Date(d.getTime() + hrs * 3600000);
  const opts = {
    timeZone: "America/Chicago",
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  };
  const startStr = d.toLocaleString("en-US", opts);
  const endStr = end.toLocaleTimeString("en-US", {
    timeZone: "America/Chicago",
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  });
  return startStr + " – " + endStr;
}

function jobHours(rec, cfg) {
  const n = Number(rec && rec.hours);
  if (n > 0) return n;
  return Number((cfg && cfg.slotHours) || 2);
}

function slotMinutes(slot) {
  const t = String(slot || "").split("T")[1] || "00:00";
  const [h, m] = t.split(":").map(Number);
  return h * 60 + (m || 0);
}

function slotsOverlap(aSlot, aHours, bSlot, bHours) {
  if (String(aSlot).slice(0, 10) !== String(bSlot).slice(0, 10)) return false;
  const a0 = slotMinutes(aSlot);
  const a1 = a0 + aHours * 60;
  const b0 = slotMinutes(bSlot);
  const b1 = b0 + bHours * 60;
  return a0 < b1 && b0 < a1;
}

function siteUrl(cfg) {
  return String((cfg && cfg.siteUrl) || "https://example.com").replace(/\/$/, "");
}

function manageUrl(cfg, rec) {
  if (!rec || !rec.manageKey) return "";
  return siteUrl(cfg) + "/work/visit/?t=" + rec.manageKey;
}

function newManageKey() {
  return crypto.randomBytes(16).toString("hex");
}

function slotDate(slot) {
  return String(slot || "").slice(0, 10);
}

function chicagoToday() {
  return new Date().toLocaleDateString("en-CA", { timeZone: "America/Chicago" });
}

function addDaysYmd(ymd, n) {
  const [y, m, d] = String(ymd).split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + n));
  return dt.toISOString().slice(0, 10);
}

function mondayOf(ymd) {
  const [y, m, d] = String(ymd).split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  const dow = dt.getUTCDay();
  const back = dow === 0 ? 6 : dow - 1;
  return addDaysYmd(ymd, -back);
}

function inferTopic(rec) {
  const t = String(rec.topic || "").toLowerCase();
  if (t) return t;
  const n = String(rec.notes || "").toLowerCase();
  if (/website|web site|listing|seo|redesign/.test(n)) return "web";
  if (/computer|laptop|wifi|wi-?fi|printer|windows|mac|router/.test(n)) {
    return /remote|screen share/.test(n) ? "computers-remote" : "computers-onsite";
  }
  return "house";
}

function round5(n) {
  return Math.round(Number(n) / 5) * 5;
}

function estimateQuote(rec, cfg) {
  const topic = inferTopic(rec);
  const notes = String(rec.notes || "").toLowerCase();
  const photos = Array.isArray(rec.photos) ? rec.photos.length : 0;
  const signals = [];

  if (topic === "web") {
    let bidLow = 850;
    let bidHigh = 1100;
    let label = "Basic site range";
    if (/redesign/.test(notes)) {
      bidLow = 1100;
      bidHigh = 1400;
      label = "Redesign";
      signals.push("redesign");
    } else if (/advanced|shop|booking|e-?comm/.test(notes)) {
      bidLow = 2400;
      bidHigh = 3200;
      label = "Advanced site";
      signals.push("advanced");
    } else if (/graphic|logo/.test(notes)) {
      bidLow = 175;
      bidHigh = 450;
      label = "Graphics";
      signals.push("graphics");
    } else if (/listing|google business/.test(notes)) {
      bidLow = 75;
      bidHigh = 75;
      label = "Listings check";
      signals.push("listings");
    } else if (/care|retain|monthly/.test(notes) && /update|site|web/.test(notes)) {
      bidLow = 85;
      bidHigh = 85;
      label = "Care plan / mo";
      signals.push("care");
    } else {
      signals.push("new site");
    }
    if (photos) signals.push(photos === 1 ? "1 photo" : photos + " photos");
    return {
      kind: "web",
      hoursLow: 0,
      hoursHigh: 0,
      bidLow,
      bidHigh,
      trip: 0,
      hourly: 0,
      tripMinutes: 0,
      photoCount: photos,
      confidence: photos ? "rough" : "thin",
      summary:
        label +
        ". Spare-time project, not a house-call clock. Guess $" +
        bidLow +
        (bidLow === bidHigh ? "" : "–$" + bidHigh) +
        " until we scope it. Photos used for count only.",
      signals,
    };
  }

  const remote = topic === "computers-remote";
  const computer = topic.indexOf("computer") === 0;
  const hourly = computer ? cfg.computerHourly || 90 : cfg.hourly;
  const trip = remote ? 0 : computer ? cfg.computerTripFee || 55 : cfg.tripFee;
  const tripMin = remote ? 0 : computer ? cfg.computerTripMinutes || 20 : cfg.tripMinutes;

  let hoursLow = 1;
  let hoursHigh = 2;
  if (/water heater|rewire|rebuild|whole house|multiple|several|replace all|install new/.test(notes)) {
    hoursLow = 2.5;
    hoursHigh = 4.5;
    signals.push("heavy");
  } else if (
    /replace|install|leak|pressure|clog|not working|broken|won'?t|dead|slow|overheat|dishwasher|disposal|faucet|toilet|outlet|fan|wifi|printer/.test(
      notes
    )
  ) {
    hoursLow = 1;
    hoursHigh = 2.5;
    signals.push("typical repair");
  } else if (/check|look at|inspect|quote|estimate|unsure|quick/.test(notes)) {
    hoursLow = 0.5;
    hoursHigh = 1.25;
    signals.push("look / check");
  } else {
    signals.push("unspecified");
    hoursHigh = 2.5;
  }
  if (photos >= 3) {
    hoursHigh += 0.5;
    signals.push("3 photos");
  } else if (photos > 0) {
    signals.push(photos === 1 ? "1 photo" : photos + " photos");
  } else {
    signals.push("no photos");
  }

  function bill(hours) {
    const extraHrs = Math.max(0, hours - tripMin / 60);
    return trip + hourly * extraHrs;
  }

  const bidLow = Math.max(trip, round5(bill(hoursLow)));
  const bidHigh = Math.max(bidLow, round5(bill(hoursHigh)));
  const kindLabel = remote ? "Remote computer" : computer ? "Computer house call" : "Household house call";
  const tripBit = remote
    ? "$" + hourly + "/hr, one-hour min, no trip"
    : "$" + trip + " trip (first " + tripMin + " min) then $" + hourly + "/hr";
  return {
    kind: remote ? "computer-remote" : computer ? "computer-onsite" : "house",
    hoursLow,
    hoursHigh,
    bidLow,
    bidHigh,
    trip,
    hourly,
    tripMinutes: tripMin,
    photoCount: photos,
    confidence: photos || String(rec.notes || "").length > 80 ? "rough" : "thin",
    summary:
      kindLabel +
      ". " +
      tripBit +
      ". About " +
      hoursLow +
      "–" +
      hoursHigh +
      " hrs on site. Bid guess $" +
      bidLow +
      "–$" +
      bidHigh +
      " before parts. Photos used for count, not a look at the images.",
    signals,
  };
}

function quoteMid(q) {
  if (!q) return 0;
  return Math.round(((Number(q.bidLow) || 0) + (Number(q.bidHigh) || 0)) / 2);
}

function mapsUrl(address) {
  const a = String(address || "").trim();
  if (!a) return "";
  return "https://www.google.com/maps/dir/?api=1&destination=" + encodeURIComponent(a);
}

function decorateJob(cfg, rec) {
  const quote = rec.quote || estimateQuote(rec, cfg);
  const hours = jobHours(rec, cfg);
  return Object.assign({}, rec, {
    quote,
    hours,
    when: prettySlot(rec.slot, hours),
    manageUrl: manageUrl(cfg, rec),
    maps: mapsUrl(rec.address),
    travel: rec.travel || null,
  });
}

function buildDesk(store, cfg) {
  const today = chicagoToday();
  const weekStart = mondayOf(today);
  const weekEnd = addDaysYmd(weekStart, 6);
  const active = (store.bookings || []).filter((b) => b.status === "booked" || b.status === "requested");
  const openMsgs = (store.messages || []).filter((b) => b.status === "open");
  const jobs = active.map((b) => decorateJob(cfg, b));
  const todayStops = jobs
    .filter((b) => slotDate(b.slot) === today)
    .sort((a, b) => String(a.slot).localeCompare(String(b.slot)));
  const weekJobs = jobs
    .filter((b) => {
      const d = slotDate(b.slot);
      return d >= weekStart && d <= weekEnd;
    })
    .sort((a, b) => String(a.slot).localeCompare(String(b.slot)));
  const pending = jobs.concat(openMsgs.map((b) => decorateJob(cfg, b)));
  const pendingRevenue = pending.reduce((s, b) => s + quoteMid(b.quote), 0);
  const weekRevenue = weekJobs
    .filter((b) => b.status === "booked")
    .reduce((s, b) => s + quoteMid(b.quote), 0);
  return { today, weekStart, weekEnd, pendingRevenue, weekRevenue, todayStops, weekJobs };
}

function ensureKeys(store, cfg) {
  let dirty = false;
  for (const rec of [...(store.bookings || []), ...(store.messages || [])]) {
    if (!rec.manageKey) {
      rec.manageKey = newManageKey();
      dirty = true;
    }
    if (!rec.quote) {
      rec.quote = estimateQuote(rec, cfg);
      dirty = true;
    }
  }
  if (dirty) saveStore(store);
}

function findByManageKey(store, key) {
  const k = String(key || "");
  if (!k) return null;
  return (
    (store.bookings || []).find((x) => x.manageKey === k) ||
    (store.messages || []).find((x) => x.manageKey === k) ||
    null
  );
}

function publicVisit(rec) {
  return {
    name: rec.name,
    slot: rec.slot,
    when: prettySlot(rec.slot),
    address: rec.address || "",
    notes: rec.notes || "",
    status: rec.status,
    kind: rec.kind,
    canManage: rec.kind === "book" && (rec.status === "booked" || rec.status === "requested"),
  };
}

function customerCopy(rec, accepted, cfg) {
  const first = String(rec.name || "").split(/\s+/)[0] || "there";
  const when = prettySlot(rec.slot) || "the time you asked about";
  const where = String(rec.address || "").trim();
  const what = String(rec.notes || "").replace(/\s+/g, " ").trim().slice(0, 180);
  const conf = cfg || loadCfg();
  const link = manageUrl(conf, rec);
  if (accepted) {
    const lines = [
      "Hi " + first + " — this is House & Host.",
      "",
      "You're on the calendar:",
      "When: " + when,
    ];
    if (where) lines.push("Where: " + where);
    if (what) lines.push("What: " + what);
    lines.push("", "I look forward to seeing you then.");
    if (link) lines.push("", "Need to change or cancel this visit? " + link);
    return lines.join("\n");
  }
  return (
    "Hi " + first + " — this is House & Host. I can't take " + when +
    ".\nReply if you want another time, or pick one here: " + siteUrl(conf) + "/work/"
  );
}

function sendCustomerMail(cfg, rec, accepted, overrideText, overrideSubject) {
  const to = String(rec.email || "").trim();
  if (!to || !to.includes("@")) return Promise.resolve(false);
  const from = String(cfg.fromEmail || "bookings@example.com");
  const subject = overrideSubject || (accepted
    ? "House & Host — you're on the calendar"
    : "House & Host — that time won't work");
  const text = overrideText || customerCopy(rec, accepted, cfg);
  const raw =
    "From: House & Host <" + from + ">\r\n" +
    "To: " + to + "\r\n" +
    "Subject: " + subject + "\r\n" +
    "Content-Type: text/plain; charset=utf-8\r\n" +
    "\r\n" +
    text + "\r\n";
  const host = cfg.smtpHost || "127.0.0.1";
  const port = Number(cfg.smtpPort || 25);
  return new Promise((resolve) => {
    const sock = net.connect({ host, port });
    let buf = "";
    let step = 0;
    const timer = setTimeout(() => {
      try { sock.destroy(); } catch {}
      resolve(false);
    }, 8000);
    const lines = [
      { expect: "220", send: "EHLO houseandhost.local\r\n" },
      { expect: "250", send: "MAIL FROM:<" + from + ">\r\n" },
      { expect: "250", send: "RCPT TO:<" + to + ">\r\n" },
      { expect: "250", send: "DATA\r\n" },
      { expect: "354", send: raw.replace(/\n\./g, "\n..") + ".\r\n" },
      { expect: "250", send: "QUIT\r\n" },
    ];
    sock.setEncoding("utf8");
    sock.on("error", () => {
      clearTimeout(timer);
      resolve(false);
    });
    sock.on("data", (chunk) => {
      buf += chunk;
      for (;;) {
        const nl = buf.indexOf("\r\n");
        if (nl < 0) break;
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 2);
        if (!/^\d{3}[ -]/.test(line) || line[3] === "-") continue;
        const next = lines[step];
        if (!next) {
          clearTimeout(timer);
          try { sock.end(); } catch {}
          resolve(true);
          return;
        }
        if (line[0] === "4" || line[0] === "5") {
          clearTimeout(timer);
          try { sock.destroy(); } catch {}
          resolve(false);
          return;
        }
        sock.write(next.send);
        step += 1;
        if (step >= lines.length) {
          clearTimeout(timer);
          setTimeout(() => {
            try { sock.end(); } catch {}
            resolve(true);
          }, 200);
        }
      }
    });
  });
}

function alertJob(rec) {
  const jobs = path.join(dataDir, "feedback-hub", "jobs.jsonl");
  fs.mkdirSync(path.dirname(jobs), { recursive: true });
  fs.appendFileSync(
    jobs,
    JSON.stringify({ id: rec.id, kind: rec.kind, name: rec.name, slot: rec.slot, created: rec.created }) + "\n"
  );
}

function reviewPath() {
  return path.join(dataDir, "feedback-hub", "review.json");
}

function loadReview() {
  try {
    const j = JSON.parse(fs.readFileSync(reviewPath(), "utf8"));
    return j && typeof j === "object" ? j : { items: {} };
  } catch {
    return { items: {} };
  }
}

function saveReview(r) {
  fs.mkdirSync(path.dirname(reviewPath()), { recursive: true });
  fs.writeFileSync(reviewPath(), JSON.stringify(r, null, 2) + "\n");
}

function seenPath() {
  return path.join(dataDir, "feedback-hub", "seen.txt");
}

function seenSet() {
  const p = seenPath();
  const have = new Set();
  if (!fs.existsSync(p)) return have;
  String(fs.readFileSync(p, "utf8"))
    .split(/\r?\n/)
    .forEach((l) => {
      if (l.trim()) have.add(l.trim());
    });
  return have;
}

function writeSeen(set) {
  const lines = Array.from(set);
  fs.mkdirSync(path.dirname(seenPath()), { recursive: true });
  fs.writeFileSync(seenPath(), (lines.length ? lines.join("\n") + "\n" : ""));
}

function appendSeen(id) {
  const idn = String(id || "").trim();
  if (!idn) return;
  const have = seenSet();
  if (have.has(idn)) return;
  have.add(idn);
  writeSeen(have);
}

function removeSeen(id) {
  const idn = String(id || "").trim();
  if (!idn) return;
  const have = seenSet();
  if (!have.has(idn)) return;
  have.delete(idn);
  writeSeen(have);
}

function inboxItems() {
  const inboxPath = path.join(dataDir, "feedback-hub", "inbox.jsonl");
  const out = [];
  if (!fs.existsSync(inboxPath)) return out;
  String(fs.readFileSync(inboxPath, "utf8"))
    .split("\n")
    .forEach((line) => {
      if (!line.trim()) return;
      let rec;
      try {
        rec = JSON.parse(line);
      } catch {
        return;
      }
      if (!rec || !rec.id) return;
      const shots = Array.isArray(rec.screenshots) ? rec.screenshots : [];
      if (rec.text === "probe" && !shots.length) return;
      out.push({
        id: rec.id,
        text: String(rec.text || "").slice(0, 400),
        page: String(rec.page || rec.href || "").slice(0, 120),
        href: String(rec.href || "").slice(0, 200),
        created: rec.created || "",
      });
    });
  return out.reverse();
}

async function reverseGeocode(lat, lon) {
  try {
    const url =
      "https://nominatim.openstreetmap.org/reverse?format=json&lat=" +
      encodeURIComponent(lat) +
      "&lon=" +
      encodeURIComponent(lon) +
      "&zoom=18&addressdetails=1";
    const res = await fetch(url, {
      headers: { "User-Agent": "BookingAPI/1.0", Accept: "application/json" },
      signal: AbortSignal.timeout(6000),
    });
    if (res.ok) {
      const j = await res.json();
      const a = j && j.address ? j.address : {};
      const line = [a.house_number, a.road].filter(Boolean).join(" ");
      const city = a.city || a.town || a.village || a.hamlet || "";
      const region = a.state || "";
      const zip = a.postcode || "";
      const bits = [line, city, region, zip].filter(Boolean);
      const pretty = bits.length
        ? bits.join(", ")
        : String((j && j.display_name) || "").split(",").slice(0, 4).join(",").trim();
      if (pretty) return pretty;
    }
  } catch {
    /* fall through */
  }
  return Number(lat).toFixed(5) + ", " + Number(lon).toFixed(5);
}

function publishSiteQueue() {
  const q = readFeedbackQueue();
  const body = JSON.stringify(q, null, 2);
  const paths = [
    process.env.FEEDBACK_QUEUE_PATH || path.join(dataDir, "feedback-hub-queue.json"),
  ];
  for (const p of paths) {
    try {
      fs.mkdirSync(path.dirname(p), { recursive: true });
      const tmp = p + ".tmp";
      fs.writeFileSync(tmp, body);
      fs.renameSync(tmp, p);
      return;
    } catch {
      /* try next */
    }
  }
}

function readBody(req, max) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let n = 0;
    req.on("data", (c) => {
      n += c.length;
      if (n > max) {
        reject(new Error("too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function parseHm(hm) {
  const [h, m] = hm.split(":").map(Number);
  return h * 60 + m;
}

function ymd(d) {
  const y = d.getFullYear();
  const mo = String(d.getMonth() + 1).padStart(2, "0");
  const da = String(d.getDate()).padStart(2, "0");
  return `${y}-${mo}-${da}`;
}

function slotKey(date, start) {
  return `${date}T${start}`;
}

function normalizeBlocks(list) {
  return (list || [])
    .map((b) => {
      if (!b) return null;
      if (typeof b === "string") {
        const date = b.trim();
        return /^\d{4}-\d{2}-\d{2}$/.test(date) ? { date, start: "", end: "" } : null;
      }
      const date = String(b.date || "").trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
      return {
        date,
        start: String(b.start || "").trim(),
        end: String(b.end || "").trim(),
        note: String(b.note || "").trim().slice(0, 80),
      };
    })
    .filter(Boolean);
}

function slotBlocked(key, startMin, endMin, blocks) {
  for (const b of blocks) {
    if (b.date !== key) continue;
    if (!b.start || !b.end) return true;
    const bs = parseHm(b.start);
    const be = parseHm(b.end);
    if (startMin < be && endMin > bs) return true;
  }
  return false;
}

function openSlots(store, cfg, fromStr, toStr, exceptId) {
  const from = fromStr ? new Date(fromStr + "T00:00:00") : new Date();
  const to = toStr ? new Date(toStr + "T00:00:00") : new Date(from.getTime() + 28 * 86400000);
  const spanHrs = cfg.slotHours || 2;
  const span = spanHrs * 60;
  const busy = (store.bookings || []).filter(
    (b) => b.status !== "declined" && b.status !== "cancelled" && b.id !== exceptId
  );
  const blocks = normalizeBlocks(store.blocks);
  const hours = store.hours || cfg.hours;
  const out = [];
  const startDay = new Date(from);
  startDay.setHours(0, 0, 0, 0);
  const today = ymd(new Date());
  for (let t = startDay.getTime(); t <= to.getTime(); t += 86400000) {
    const d = new Date(t);
    const key = ymd(d);
    if (key < today) continue;
    const spec = hours[String(d.getDay())];
    if (!spec) continue;
    const a = parseHm(spec.start);
    const b = parseHm(spec.end);
    for (let m = a; m + span <= b; m += span) {
      const hh = String(Math.floor(m / 60)).padStart(2, "0");
      const mm = String(m % 60).padStart(2, "0");
      const start = `${hh}:${mm}`;
      const slot = slotKey(key, start);
      if (slotBlocked(key, m, m + span, blocks)) continue;
      const hit = busy.some((job) => slotsOverlap(slot, spanHrs, job.slot, jobHours(job, cfg)));
      if (hit) continue;
      const em = m + span;
      const eh = String(Math.floor(em / 60)).padStart(2, "0");
      const emin = String(em % 60).padStart(2, "0");
      const end = `${eh}:${emin}`;
      out.push({
        date: key,
        start,
        end,
        startLabel: ampmFromHm(start),
        endLabel: ampmFromHm(end),
        slot,
      });
    }
  }
  return out;
}

function calendarDays(store, cfg, fromStr, toStr, exceptId) {
  const slots = openSlots(store, cfg, fromStr, toStr, exceptId);
  const openBy = {};
  slots.forEach((s) => {
    openBy[s.date] = (openBy[s.date] || 0) + 1;
  });
  const bookedBy = {};
  (store.bookings || [])
    .filter((b) => b.status !== "declined" && b.status !== "cancelled" && b.id !== exceptId)
    .forEach((b) => {
      const d = slotDate(b.slot);
      if (d) bookedBy[d] = (bookedBy[d] || 0) + 1;
    });
  const days = {};
  new Set([...Object.keys(openBy), ...Object.keys(bookedBy)]).forEach((d) => {
    days[d] = { open: openBy[d] || 0, booked: bookedBy[d] || 0 };
  });
  return { slots, days };
}

const geoCache = new Map();

async function geocodeAddress(address) {
  const a = String(address || "").trim();
  if (!a) return null;
  if (geoCache.has(a)) return geoCache.get(a);
  const url =
    "https://nominatim.openstreetmap.org/search?format=json&limit=1&q=" + encodeURIComponent(a);
  const res = await fetch(url, {
    headers: { "User-Agent": "BookingAPI/1.0" },
    signal: AbortSignal.timeout(4000),
  });
  if (!res.ok) return null;
  const j = await res.json();
  if (!j || !j[0]) return null;
  const pt = { lat: Number(j[0].lat), lon: Number(j[0].lon) };
  geoCache.set(a, pt);
  return pt;
}

async function attachTravelList(cfg, list) {
  const home = String(cfg.homeAddress || "").trim();
  const jobs = Array.isArray(list) ? list : [];
  await Promise.all(
    jobs.map(async (rec) => {
      if (!rec || !rec.address) {
        if (rec) rec.travel = { minutes: cfg.tripMinutes || 30, source: "allowance" };
        return;
      }
      let minutes = null;
      if (home) {
        try {
          const q = /\d{5}|,/.test(rec.address) ? rec.address : rec.address + ", " + home;
          const from = await geocodeAddress(home);
          const to = await geocodeAddress(q);
          minutes = await drivingMinutes(from, to);
        } catch {
          minutes = null;
        }
      }
      rec.travel = {
        minutes: minutes || cfg.tripMinutes || 30,
        source: minutes ? "route" : "allowance",
      };
    })
  );
}

async function drivingMinutes(from, to) {
  if (!from || !to) return null;
  const url =
    "https://router.project-osrm.org/route/v1/driving/" +
    from.lon +
    "," +
    from.lat +
    ";" +
    to.lon +
    "," +
    to.lat +
    "?overview=false";
  const res = await fetch(url, { signal: AbortSignal.timeout(4000) });
  if (!res.ok) return null;
  const j = await res.json();
  const sec = j.routes && j.routes[0] && j.routes[0].duration;
  if (!sec && sec !== 0) return null;
  return Math.max(1, Math.round(sec / 60));
}

function etaCopy(rec, minutes, lateMin) {
  const first = String(rec.name || "").split(/\s+/)[0] || "there";
  const where = String(rec.address || "").trim();
  const eta = new Date(Date.now() + minutes * 60000);
  const etaStr = eta.toLocaleTimeString("en-US", {
    timeZone: "America/Chicago",
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  });
  if (lateMin > 0) {
    return (
      "Hi " + first + " — this is House & Host. I'm on my way" +
      (where ? " to " + where : "") +
      ". Drive looks like " + minutes + " minutes, so I'll be about " +
      lateMin + " minutes after " + prettySlot(rec.slot, rec.hours).replace(/ – .*$/, "") +
      " — around " + etaStr + ". Sorry for the wait."
    );
  }
  return (
    "Hi " + first + " — this is House & Host. I'm on my way" +
    (where ? " to " + where : "") +
    ". Drive looks like " + minutes + " minutes. ETA about " + etaStr +
    ". See you soon."
  );
}

function publicConfig(cfg) {
  return {
    tripFee: cfg.tripFee,
    hourly: cfg.hourly,
    tripMinutes: cfg.tripMinutes,
    slotHours: cfg.slotHours,
    area: cfg.area,
    computerHourly: cfg.computerHourly || 90,
    computerTripFee: cfg.computerTripFee || 55,
    computerTripMinutes: cfg.computerTripMinutes || 20,
  };
}

function savePhoto(id, i, dataUrl) {
  const m = /^data:image\/(jpeg|jpg|png|webp);base64,(.+)$/i.exec(dataUrl || "");
  if (!m) return null;
  const buf = Buffer.from(m[2], "base64");
  if (buf.length > 2_500_000) return null;
  const dir = path.join(uploadDir, String(id));
  fs.mkdirSync(dir, { recursive: true });
  const ext = m[1].toLowerCase() === "png" ? "png" : "jpg";
  const file = path.join(dir, `${i}.${ext}`);
  fs.writeFileSync(file, buf);
  return `${id}/${i}.${ext}`;
}

const adminPage = fs.readFileSync(path.join(__dirname, "admin.html"), "utf8");

const server = http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url, "http://127.0.0.1");
    let p = u.pathname;
    if (p.startsWith("/work-api")) p = p.slice("/work-api".length) || "/";
    const cfg = loadCfg();

    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    if (req.method === "GET" && (p === "/admin" || p === "/admin.html")) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      res.end(adminPage);
      return;
    }

    if (req.method === "GET" && p === "/health") {
      send(res, 200, { ok: true });
      return;
    }

    if (req.method === "GET" && p === "/feedback-hub") {
      send(res, 200, readFeedbackQueue());
      return;
    }

    if (req.method === "POST" && p === "/feedback-hub") {
      const raw = await readBody(req, 10_000_000);
      const body = JSON.parse(raw.toString("utf8") || "{}");
      const text = String(body.text || "").trim();
      const shots = Array.isArray(body.screenshots) ? body.screenshots.slice(0, 3) : [];
      if (!text && !shots.length) return send(res, 400, { error: "empty" });
      const dir = path.join(dataDir, "feedback-hub");
      const events = path.join(dir, "events");
      fs.mkdirSync(events, { recursive: true });
      const id = Date.now().toString(36) + crypto.randomBytes(3).toString("hex");
      const screenshots = [];
      shots.forEach((d, i) => {
        const m = /^data:image\/(jpeg|jpg|png|webp);base64,(.+)$/i.exec(d || "");
        if (!m) return;
        const buf = Buffer.from(m[2], "base64");
        if (buf.length > 3_500_000) return;
        const file = path.join(events, `${id}-${i}.jpg`);
        fs.writeFileSync(file, buf);
        screenshots.push(`${id}-${i}.jpg`);
      });
      const fromDesk = String(body.source || "").toLowerCase() === "desk";
      const rec = {
        id,
        text: text.slice(0, 4000),
        page: String(body.page || "").slice(0, 200),
        href: String(body.href || "").slice(0, 500),
        url: String(body.url || "").slice(0, 500),
        screenshots,
        action: !!body.action,
        source: fromDesk ? "desk" : "site",
        created: new Date().toISOString(),
      };
      fs.appendFileSync(path.join(dir, "inbox.jsonl"), JSON.stringify(rec) + "\n");
      fs.writeFileSync(path.join(events, rec.id + ".json"), JSON.stringify(rec, null, 2));
      if (!fromDesk) {
        const review = loadReview();
        review.items = review.items || {};
        review.items[rec.id] = { status: "pending", at: rec.created };
        saveReview(review);
        appendSeen(rec.id);
      }
      const item = {
        id: rec.id,
        text: rec.text.slice(0, 280),
        page: rec.page.slice(0, 120),
        href: rec.href.slice(0, 200),
        created: rec.created,
        action: rec.action,
      };
      if (rec.action) appendAction(item);
      const q = readFeedbackQueue();
      publishSiteQueue();
      send(res, 200, { ok: true, id: rec.id, item, pending: q.pending, working: q.working });
      return;
    }

    if (req.method === "GET" && p === "/config") {
      send(res, 200, publicConfig(cfg));
      return;
    }

    if (req.method === "POST" && p === "/login") {
      const raw = await readBody(req, 8000);
      const body = JSON.parse(raw.toString("utf8") || "{}");
      if (String(body.password || "") !== String(cfg.password)) {
        return send(res, 401, { error: "bad" });
      }
      const t = token();
      tokens.set(t, { exp: Date.now() + 8 * 3600_000 });
      send(res, 200, { token: t, config: publicConfig(cfg) });
      return;
    }

    if (req.method === "POST" && p === "/admin/login") {
      const raw = await readBody(req, 8000);
      const body = JSON.parse(raw.toString("utf8") || "{}");
      const cred = String(body.credentialId || "").trim();
      const ids = Array.isArray(cfg.webauthnIds) ? cfg.webauthnIds.map(String) : [];
      const ok = cred ? ids.includes(cred) : pinMatches(body.pin, cfg.adminPinHash);
      if (!ok) return send(res, 401, { error: "bad" });
      const t = token();
      adminTokens.set(t, { exp: Date.now() + 12 * 3600_000 });
      send(res, 200, { token: t });
      return;
    }

    if (req.method === "GET" && p === "/slots") {
      const store = loadStore();
      send(res, 200, calendarDays(store, cfg, u.searchParams.get("from"), u.searchParams.get("to")));
      return;
    }

    if (req.method === "POST" && (p === "/book" || p === "/message")) {
      const raw = await readBody(req, 8_000_000);
      const body = JSON.parse(raw.toString("utf8") || "{}");
      const name = String(body.name || "").trim();
      const contact = String(body.phone || body.email || "").trim();
      const notes = String(body.notes || "").trim();
      if (!name || !contact || !notes) return send(res, 400, { error: "missing" });
      const store = loadStore();
      const id = store.seq++;
      const photos = [];
      const list = Array.isArray(body.photos) ? body.photos.slice(0, 3) : [];
      list.forEach((d, i) => {
        const saved = savePhoto(id, i, d);
        if (saved) photos.push(saved);
      });
      const rec = {
        id,
        kind: p === "/book" ? "book" : "message",
        status: p === "/book" ? "requested" : "open",
        slot: p === "/book" ? String(body.slot || "") : null,
        name,
        phone: String(body.phone || "").trim(),
        email: String(body.email || "").trim(),
        address: String(body.address || "").trim(),
        topic: String(body.topic || "").trim(),
        contactPref: String(body.contactPref || "").toLowerCase() === "email" ? "email" : "text",
        notes,
        photos,
        manageKey: newManageKey(),
        hours: p === "/book" ? (cfg.slotHours || 2) : null,
        created: new Date().toISOString(),
      };
      rec.quote = estimateQuote(rec, cfg);
      if (rec.contactPref === "email" && !rec.email) rec.contactPref = "text";
      if (p === "/book") {
        if (!rec.slot) return send(res, 400, { error: "slot" });
        const taken = store.bookings.some(
          (b) =>
            b.status !== "declined" &&
            b.status !== "cancelled" &&
            slotsOverlap(rec.slot, rec.hours || cfg.slotHours || 2, b.slot, jobHours(b, cfg))
        );
        if (taken) return send(res, 409, { error: "taken" });
        store.bookings.push(rec);
      } else {
        store.messages.push(rec);
      }
      saveStore(store);
      try {
        alertJob(rec);
      } catch {
        /* still accept the job */
      }
      send(res, 200, { id, status: rec.status });
      return;
    }

    if (req.method === "GET" && p === "/visit") {
      const store = loadStore();
      const rec = findByManageKey(store, u.searchParams.get("t") || u.searchParams.get("token"));
      if (!rec) return send(res, 404, { error: "missing" });
      send(res, 200, {
        visit: publicVisit(rec),
        ...(rec.kind === "book" ? calendarDays(store, cfg, null, null, rec.id) : { slots: [], days: {} }),
      });
      return;
    }

    if (req.method === "POST" && (p === "/visit/reschedule" || p === "/visit/cancel")) {
      const raw = await readBody(req, 8000);
      const body = JSON.parse(raw.toString("utf8") || "{}");
      const store = loadStore();
      const rec = findByManageKey(store, body.token || body.t);
      if (!rec || rec.kind !== "book") return send(res, 404, { error: "missing" });
      if (rec.status === "declined" || rec.status === "cancelled") {
        return send(res, 409, { error: "closed" });
      }
      if (p === "/visit/cancel") {
        rec.status = "cancelled";
        rec.changed = new Date().toISOString();
        saveStore(store);
        try {
          appendAction({
            id: "job-" + rec.id + "-cancel",
            text: rec.name + " cancelled " + (prettySlot(rec.slot) || "their visit") + " — open /work/desk/",
            href: "/work/desk/",
            page: "Desk",
            created: rec.changed,
          });
          publishSiteQueue();
        } catch { /* still cancelled */ }
        send(res, 200, { ok: true, visit: publicVisit(rec) });
        return;
      }
      const slot = String(body.slot || "");
      if (!slot) return send(res, 400, { error: "slot" });
      const open = openSlots(store, cfg);
      if (!open.some((s) => s.slot === slot)) return send(res, 409, { error: "taken" });
      const prev = rec.slot;
      rec.slot = slot;
      rec.changed = new Date().toISOString();
      if (rec.status === "booked") rec.status = "requested";
      saveStore(store);
      try {
        appendAction({
          id: "job-" + rec.id + "-move",
          text:
            rec.name + " moved from " + (prettySlot(prev) || "old time") +
            " to " + prettySlot(slot) + " — confirm on /work/desk/",
          href: "/work/desk/",
          page: "Desk",
          created: rec.changed,
        });
        publishSiteQueue();
      } catch { /* still moved */ }
      send(res, 200, { ok: true, visit: publicVisit(rec) });
      return;
    }

    if (p.startsWith("/admin/") && p !== "/admin/login") {
      if (!auth(req, adminTokens)) return send(res, 401, { error: "auth" });
      const store = loadStore();
      if (req.method === "GET" && p === "/admin/state") {
        const bookings = store.bookings.slice().reverse().map((b) => decorateJob(cfg, b));
        const messages = store.messages.slice().reverse().map((b) => decorateJob(cfg, b));
        const desk = buildDesk(store, cfg);
        desk.homeAddress = String(cfg.homeAddress || "");
        await attachTravelList(cfg, desk.todayStops);
        await attachTravelList(cfg, desk.weekJobs);
        await attachTravelList(cfg, bookings);
        const cal = calendarDays(store, cfg);
        send(res, 200, {
          hours: store.hours,
          blocks: normalizeBlocks(store.blocks),
          bookings,
          messages,
          config: publicConfig(cfg),
          desk,
          slots: cal.slots,
          days: cal.days,
          webauthn: Array.isArray(cfg.webauthnIds) && cfg.webauthnIds.length > 0,
        });
        return;
      }
      if (req.method === "GET" && p === "/admin/feedback") {
        const review = loadReview();
        const seen = new Set();
        const seenPath = path.join(dataDir, "feedback-hub", "seen.txt");
        if (fs.existsSync(seenPath)) {
          String(fs.readFileSync(seenPath, "utf8"))
            .split(/\r?\n/)
            .forEach((l) => {
              if (l.trim()) seen.add(l.trim());
            });
        }
        const items = inboxItems().map((item) => {
          const st = (review.items && review.items[item.id]) || {};
          if (st.cleared) return null;
          return {
            ...item,
            decision: st.status || (seen.has(item.id) ? "done" : "pending"),
            decidedAt: st.at || "",
          };
        }).filter(Boolean);
        send(res, 200, {
          pending: items.filter((x) => x.decision === "pending"),
          approved: items.filter((x) => x.decision === "approved"),
          denied: items.filter((x) => x.decision === "denied"),
          done: items.filter((x) => x.decision === "done").slice(0, 20),
        });
        return;
      }
      if (req.method === "POST" && p === "/admin/feedback") {
        const raw = await readBody(req, 50_000);
        const body = JSON.parse(raw.toString("utf8") || "{}");
        const review = loadReview();
        review.items = review.items || {};
        const now = new Date().toISOString();
        function mark(id, decision, cleared) {
          const idn = String(id || "").trim();
          if (!idn) return;
          review.items[idn] = { status: decision, at: now, cleared: !!cleared };
          if (decision === "denied" || cleared) appendSeen(idn);
          if (decision === "approved" && !cleared) removeSeen(idn);
        }
        if (body.clear === "handled" || body.clear === "pending") {
          const seenNow = seenSet();
          inboxItems().forEach((item) => {
            const st = review.items[item.id] || {};
            if (st.cleared) return;
            const d = st.status || (seenNow.has(item.id) ? "done" : "pending");
            if (body.clear === "pending" && d === "pending") mark(item.id, "denied", true);
            if (body.clear === "handled" && d !== "pending") mark(item.id, d === "approved" ? "approved" : "denied", true);
          });
          saveReview(review);
          publishSiteQueue();
          send(res, 200, { ok: true, clear: body.clear });
          return;
        }
        const ids = Array.isArray(body.ids) ? body.ids : body.id ? [body.id] : [];
        const decision = body.decision === "deny" ? "denied" : body.decision === "approve" ? "approved" : "";
        if (!ids.length || !decision) return send(res, 400, { error: "missing" });
        ids.forEach((id) => mark(id, decision, false));
        saveReview(review);
        publishSiteQueue();
        send(res, 200, { ok: true, ids, decision });
        return;
      }
      if (req.method === "POST" && p === "/admin/pin") {
        const raw = await readBody(req, 8000);
        const body = JSON.parse(raw.toString("utf8") || "{}");
        const next = String(body.pin || "").trim();
        if (next.length < 4 || next.length > 64) return send(res, 400, { error: "pin" });
        const nextCfg = loadCfg();
        nextCfg.adminPinHash = hashPin(next);
        delete nextCfg.adminPin;
        fs.writeFileSync(cfgPath, JSON.stringify(nextCfg, null, 2) + "\n");
        send(res, 200, { ok: true });
        return;
      }
      if (req.method === "POST" && p === "/admin/webauthn") {
        const raw = await readBody(req, 8000);
        const body = JSON.parse(raw.toString("utf8") || "{}");
        const id = String(body.credentialId || "").trim().slice(0, 512);
        if (!id) return send(res, 400, { error: "missing" });
        const nextCfg = loadCfg();
        const ids = Array.isArray(nextCfg.webauthnIds) ? nextCfg.webauthnIds.map(String) : [];
        if (body.clear) {
          nextCfg.webauthnIds = ids.filter((x) => x !== id);
        } else if (!ids.includes(id)) {
          nextCfg.webauthnIds = ids.concat([id]).slice(-8);
        }
        fs.writeFileSync(cfgPath, JSON.stringify(nextCfg, null, 2) + "\n");
        send(res, 200, { ok: true, webauthn: (nextCfg.webauthnIds || []).length > 0 });
        return;
      }
      if (req.method === "POST" && p === "/admin/locate") {
        const raw = await readBody(req, 8000);
        const body = JSON.parse(raw.toString("utf8") || "{}");
        const lat = Number(body.lat);
        const lng = Number(body.lng);
        if (!Number.isFinite(lat) || !Number.isFinite(lng)) return send(res, 400, { error: "loc" });
        const address = await reverseGeocode(lat, lng);
        send(res, 200, { ok: true, address: address || "" });
        return;
      }
      if (req.method === "POST" && p === "/admin/home") {
        const raw = await readBody(req, 8000);
        const body = JSON.parse(raw.toString("utf8") || "{}");
        const next = loadCfg();
        next.homeAddress = String(body.address || "").trim().slice(0, 200);
        fs.writeFileSync(cfgPath, JSON.stringify(next, null, 2) + "\n");
        send(res, 200, { ok: true, homeAddress: next.homeAddress });
        return;
      }
      if (req.method === "POST" && p === "/admin/hours") {
        const raw = await readBody(req, 50_000);
        const body = JSON.parse(raw.toString("utf8") || "{}");
        if (body.hours) store.hours = body.hours;
        if (Array.isArray(body.blocks)) store.blocks = normalizeBlocks(body.blocks);
        saveStore(store);
        send(res, 200, { ok: true });
        return;
      }
      if (req.method === "GET" && p === "/admin/photo") {
        const id = String(u.searchParams.get("id") || "");
        const i = Number(u.searchParams.get("i") || "0");
        const rec = [...store.bookings, ...store.messages].find((x) => String(x.id) === id);
        if (!rec || !Array.isArray(rec.photos) || !rec.photos[i]) return send(res, 404, { error: "missing" });
        const rel = String(rec.photos[i]).replace(/\\/g, "/");
        if (rel.includes("..") || rel.startsWith("/")) return send(res, 400, { error: "bad" });
        const fp = path.join(uploadDir, rel);
        if (!fp.startsWith(uploadDir) || !fs.existsSync(fp)) return send(res, 404, { error: "missing" });
        const ext = path.extname(fp).toLowerCase();
        const type = ext === ".png" ? "image/png" : ext === ".webp" ? "image/webp" : "image/jpeg";
        res.writeHead(200, { "content-type": type, "cache-control": "private, max-age=3600" });
        res.end(fs.readFileSync(fp));
        return;
      }
      if (req.method === "POST" && p === "/admin/decide") {
        const raw = await readBody(req, 8000);
        const body = JSON.parse(raw.toString("utf8") || "{}");
        const id = Number(body.id);
        const b = store.bookings.find((x) => x.id === id) || store.messages.find((x) => x.id === id);
        if (!b) return send(res, 404, { error: "missing" });
        if (b.kind === "book") {
          b.status = body.status === "booked" ? "booked" : "declined";
        } else {
          b.status = body.status === "closed" ? "closed" : "open";
        }
        saveStore(store);
        let mailed = false;
        if (b.kind === "book" && (b.status === "booked" || b.status === "declined") && b.email && (b.contactPref || "text") === "email") {
          try {
            mailed = await sendCustomerMail(cfg, b, b.status === "booked");
          } catch {
            mailed = false;
          }
        }
        send(res, 200, {
          ok: true,
          status: b.status,
          mailed,
          copy: b.kind === "book" ? customerCopy(b, b.status === "booked", cfg) : "",
          manageUrl: manageUrl(cfg, b),
        });
        return;
      }
      if (req.method === "POST" && p === "/admin/move") {
        const raw = await readBody(req, 8000);
        const body = JSON.parse(raw.toString("utf8") || "{}");
        const b = store.bookings.find((x) => x.id === Number(body.id));
        if (!b) return send(res, 404, { error: "missing" });
        const slot = String(body.slot || "");
        if (!slot) return send(res, 400, { error: "slot" });
        const open = openSlots(store, cfg, null, null, b.id);
        if (!open.some((s) => s.slot === slot)) return send(res, 409, { error: "taken" });
        const prev = b.slot;
        b.slot = slot;
        b.changed = new Date().toISOString();
        saveStore(store);
        const copy =
          "Hi " + (b.name || "").split(/\s+/)[0] +
          " — this is House & Host. I moved your visit to " + prettySlot(b.slot, b.hours) +
          ". I look forward to seeing you then." +
          (b.manageKey ? "\n\nNeed to change it? " + manageUrl(cfg, b) : "");
        if (b.email && (b.contactPref || "text") === "email") {
          try {
            await sendCustomerMail(cfg, b, true, copy, "House & Host — your visit moved");
          } catch { /* ignore */ }
        }
        send(res, 200, { ok: true, booking: decorateJob(cfg, b), copy, prev: prettySlot(prev) });
        return;
      }
      if (req.method === "POST" && p === "/admin/extend") {
        const raw = await readBody(req, 8000);
        const body = JSON.parse(raw.toString("utf8") || "{}");
        const b = store.bookings.find((x) => x.id === Number(body.id));
        if (!b) return send(res, 404, { error: "missing" });
        const hours = Math.min(8, Math.max(2, Number(body.hours) || 2));
        const others = store.bookings.filter(
          (x) => x.id !== b.id && x.status !== "declined" && x.status !== "cancelled"
        );
        const clash = others.some((job) => slotsOverlap(b.slot, hours, job.slot, jobHours(job, cfg)));
        if (clash) return send(res, 409, { error: "overlap" });
        b.hours = hours;
        b.changed = new Date().toISOString();
        saveStore(store);
        send(res, 200, { ok: true, booking: decorateJob(cfg, b) });
        return;
      }
      if (req.method === "POST" && p === "/admin/enroute") {
        const raw = await readBody(req, 8000);
        const body = JSON.parse(raw.toString("utf8") || "{}");
        const b = store.bookings.find((x) => x.id === Number(body.id));
        if (!b) return send(res, 404, { error: "missing" });
        let minutes = null;
        const destQuery = String(b.address || "").trim();
        const dest = destQuery ? await geocodeAddress(destQuery) : null;
        let origin =
          body.lat != null && body.lng != null
            ? { lat: Number(body.lat), lon: Number(body.lng) }
            : null;
        if (!origin && cfg.homeAddress) origin = await geocodeAddress(cfg.homeAddress);
        if (origin && dest) minutes = await drivingMinutes(origin, dest);
        if (!minutes) minutes = Number(cfg.tripMinutes) || 30;
        const start = parseSlotDate(b.slot);
        const etaMs = Date.now() + minutes * 60000;
        const lateMin = start ? Math.max(0, Math.round((etaMs - start.getTime()) / 60000)) : 0;
        const copy = etaCopy(b, minutes, lateMin);
        b.enroute = { at: new Date().toISOString(), minutes, lateMin, copy };
        saveStore(store);
        if (b.email && (b.contactPref || "text") === "email") {
          try {
            await sendCustomerMail(cfg, b, true, copy, "House & Host — I'm on my way");
          } catch { /* ignore */ }
        }
        send(res, 200, { ok: true, minutes, lateMin, copy, booking: decorateJob(cfg, b) });
        return;
      }
    }

    send(res, 404, { error: "not found" });
  } catch (err) {
    send(res, 500, { error: "server" });
  }
});

const cfg0 = loadCfg();
if (!fs.existsSync(storePath)) saveStore(loadStore());
try {
  ensureKeys(loadStore(), cfg0);
} catch {
  /* start anyway */
}
server.listen(cfg0.port, cfg0.host, () => {
  process.stdout.write(`work-api ${cfg0.host}:${cfg0.port}\n`);
});
