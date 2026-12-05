// Recompute the per-job summary with the page's own pure helpers (extracted from calendar.html) against the live data file.
"use strict";
const fs = require("fs"), path = require("path"), vm = require("vm");
const APP = __dirname, html = fs.readFileSync(path.join(APP, "calendar.html"), "utf8");
const code = html.slice(html.indexOf("/* ---------- Pure helpers"), html.indexOf("var PALETTE"));
const ctx = {}; vm.createContext(ctx); vm.runInContext(code, ctx);
const st = JSON.parse(fs.readFileSync(path.join(APP, "data", "calendar-data.json"), "utf8")).data;
const want = process.argv[2] || "Client A";
const r = ctx.totals(st, null, null).rows.filter(x => x.job.includes(want));
r.forEach(x => console.log(x.job + ": " + Math.floor(x.min / 60) + " h " + (x.min % 60) + " min (" + (x.min / 60).toFixed(2) + " h), labor $" + (x.labor + x.flat).toFixed(2) + (x.flat ? " (incl. $" + x.flat.toFixed(2) + " flat)" : "") + ", materials $" + x.mat.toFixed(2) + ", total $" + (x.labor + x.flat + x.mat).toFixed(2) + ", derived to confirm: " + x.derived));
st.events.filter(e => e.job.includes(want + " — Job 2") || (e.client === want && /Job 2$/.test(e.job))).forEach(e => console.log("  " + e.id + " " + e.date + " " + (e.type === "flat" ? "flat $" + e.flat : ctx.workMin(e) + " min @ $" + ctx.effRate(st, e) + " = $" + ctx.amountRaw(st, e).toFixed(2)) + " source=" + (e.source || "reported")));
