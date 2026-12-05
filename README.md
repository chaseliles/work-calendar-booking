# Work Calendar + Booking API

Two small, **dependency-free Node.js** apps for running a one-person service business (handyman, cleaning, IT visits) from a home PC behind a reverse proxy.

| Folder | What it is |
|---|---|
| [`calendar/`](calendar/) | A password-protected **client work calendar**: log hours by client and job, categories with hourly rates, flat-price jobs, materials with receipt photos, live totals, and bill previews. |
| [`booking-api/`](booking-api/) | A **booking API**: open time slots from weekly hours, customer booking/reschedule/cancel links, an owner admin desk (PIN or passkey), travel-time padding, and email notifications over local SMTP. |

Neither one needs `npm install`. They use only Node's standard library (Node 18 or newer).

---

## calendar/

A single-page calendar (`calendar.html`) served by `server.js` at `/work/calendar/`, with a scrypt-hashed password and cookie sessions.

- Day, week, and month views. Drag to move, drag the edges to resize (15-minute snap), tap to edit. A mobile-first layout runs under 768 px.
- Per-event rate overrides, breaks, "approximate" and "derived" flags (for entries estimated from location history that still need confirming).
- Materials entries with receipt photo uploads, stored under `data/receipts/`.
- Totals for the current day, week, or month, for unbilled jobs, and for all time, plus printable bill previews.
- Sync goes through `/work/calendar/api/data` with revision checks. `localStorage` is the offline fallback.
- Every save writes a rotating backup to `data/backups/`.
- Login attempts are rate-limited per IP (IPv6 per /64).

```bash
cd calendar
node set-password.js            # sets the scrypt hash in config.json (min 12 chars)
node server.js                  # http://127.0.0.1:3003/work/calendar/
node verify-totals.js "Client A"   # recompute a job's totals from the saved data file
```

With no saved data, the page starts with a few made-up example entries. On Windows, `run-hidden.vbs` starts `start-calendar.cmd` (a restart loop) with no window, which suits a logon scheduled task.

## booking-api/

`server.mjs` listens on `127.0.0.1:3002` by default. Put it behind IIS, nginx, or Caddy at a path like `/work-api/`.

**Public endpoints:** `GET /config`, `GET /slots?from=YYYY-MM-DD&to=YYYY-MM-DD`, `POST /book`, `POST /message`, `GET /visit?id=…&key=…`, `POST /visit/reschedule`, `POST /visit/cancel`, `GET /health`

**Admin desk:** `GET /admin`, plus `/admin/*` routes behind a PIN (scrypt-hashed on first start) or WebAuthn passkey. They cover approving or declining, moving, and extending jobs, blocking time, editing weekly hours, "en route" with live location, job photos, and a small feedback inbox.

Slots come from the weekly `hours` in config, minus blocks and existing bookings. Each job's length can be padded by travel time, using OpenStreetMap Nominatim geocoding against `homeAddress`.

```bash
cd booking-api
cp config.example.json config.json   # set password, adminPin, hours, rates, siteUrl, fromEmail
npm start                            # or: node server.mjs
curl http://127.0.0.1:3002/slots
```

On first start, `adminPin` is replaced in `config.json` by its scrypt hash. On Windows, `deploy/INSTALL-WATCH.bat` (run as Administrator) registers a scheduled task that starts the API at boot and restarts it if it's down. `deploy/RESTART-WORK.bat` restarts it by hand.

## Data and privacy

All runtime data stays under each app's `data/` folder and is git-ignored, along with `config.json` and logs. The example entries and config here are made up.

## License

MIT
