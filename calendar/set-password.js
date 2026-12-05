// Usage:
//   node set-password.js            -> prompts for a new password (typed twice)
//   node set-password.js --generate -> makes a random 24-char password and writes it to calendar-password.txt
// Rewrites the scrypt hash in config.json. The running app re-reads config.json on each login, so no restart is needed.
//   node set-password.js --logout-all -> ONLY signs out every device (clears sessions); password and hash are untouched.
//   node set-password.js --generate --logout-all -> new random password AND sign out every device.
// After --logout-all, the app is restarted automatically by its loop only if you stop it; see README (sessions are cached in memory).
"use strict";
const fs = require("fs"), path = require("path"), crypto = require("crypto"), readline = require("readline");
const DIR = __dirname, CONFIG = path.join(DIR, "config.json"), PWFILE = path.join(DIR, "calendar-password.txt");
const SESS = path.join(DIR, "data", "sessions.json");
function setHash(pw) {
  if (pw.length < 12) { console.error("Password must be at least 12 characters."); process.exit(1); }
  const salt = crypto.randomBytes(16);
  const N = 16384, r = 8, p = 1;
  const hash = crypto.scryptSync(pw, salt, 64, { N, r, p, maxmem: 64 * 1024 * 1024 });
  let cfg = {}; try { cfg = JSON.parse(fs.readFileSync(CONFIG, "utf8")); } catch (e) {}
  cfg.port = cfg.port || 3003;
  cfg.password = { algo: "scrypt", N, r, p, salt: salt.toString("base64"), hash: hash.toString("base64"), changedAt: new Date().toISOString() };
  fs.writeFileSync(CONFIG, JSON.stringify(cfg, null, 1));
  if (process.argv.includes("--logout-all")) { fs.writeFileSync(SESS, "{}"); console.log("All sessions cleared (restart the app so it forgets cached sessions)."); }
  console.log("Password hash updated in config.json.");
}
if (process.argv.includes("--logout-all") && !process.argv.includes("--generate")) {
  fs.writeFileSync(SESS, "{}");
  console.log("All sessions cleared; password unchanged. Restart the app (stop its node process; it restarts in ~10 s) so it forgets cached sessions.");
} else if (process.argv.includes("--generate")) {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";
  const lim = Math.floor(256 / chars.length) * chars.length; // reject bytes >= lim so every char is equally likely
  let pw = "";
  while (pw.length < 24) { const x = crypto.randomBytes(1)[0]; if (x < lim) pw += chars[x % chars.length]; }
  fs.writeFileSync(PWFILE, pw + "\r\n");
  setHash(pw);
  console.log("New password written to " + PWFILE);
} else {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  rl._writeToOutput = function (s) { if (s.includes("password")) rl.output.write(s); };
  rl.question("New password: ", a => {
    rl.question("\nRepeat new password: ", b => {
      rl.close(); console.log();
      if (a !== b) { console.error("Passwords don't match."); process.exit(1); }
      setHash(a);
      fs.writeFileSync(PWFILE, a + "\r\n");
      console.log("Also saved to " + PWFILE);
    });
  });
}
