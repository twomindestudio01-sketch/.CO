# 🏟️ ARENA — Battle Royale (Browser + Android, Online Multiplayer)

Free Fire / PUBG style battle royale — original ARENA identity, single-file
HTML5 client + real dedicated game server (`server/`).

**Play (browser):** https://twomindestudio01-sketch.github.io/.CO/

## ▶️ Play
- **LOCAL mode (default):** just open the page — solo vs AI bots, training
  (respawn), custom rooms. Progress saved on device.
- **ONLINE mode (real multiplayer):** run/deploy the server (below), then in
  lobby: 👤 LOGIN → Server URL → REGISTER → 🌐 ONLINE pill → START.
  8-player matches, server-authoritative damage/rewards, reconnection.
  Bots only as explicitly labeled optional fill (🤖) when you toggle bot-fill.

## 🖥️ Run the server locally
Requires Node.js >= 22.5:
```bash
cd server
npm install
npm start        # http://localhost:9000
npm test         # automated 2-client multiplayer test (19 checks)
```
Production deploy (free): see `server/README.md` (Render + Neon Postgres path).

## 📱 Android APK
Capacitor wrapper of the same client, built by GitHub Actions:
repo → Actions → *Build Android APK (Capacitor)* → Run workflow → download
`ARENA-debug-apk`. Details + honest Unity status: `ANDROID.md`.

## 📂 Structure
- `index.html` — the whole game client (lobby, inventory/store/missions,
  TOP/FRONT cameras, plane drop, houses, zone, touch + keyboard controls,
  local modes + online client)
- `server/` — dedicated game server (REST auth/profile/shop/friends/
  leaderboard/reports + WebSocket matchmaking/matches) + tests + Postgres schema
- `server/migrations/001_init.sql` — production PostgreSQL schema
- `.github/workflows/build-android.yml` — APK build pipeline
- `capacitor.config.json` — Android app config

## ✅ Verified (2026-12-24)
Server automated test: register/login, wrong-password rejection, 2 humans in
one 8-player match, position sync, server-validated kill, disconnect/rejoin
snapshot, unique places 1..8, server-side rewards, client gold-tamper ignored,
leaderboard from DB, shop balance validation, persistence across server
restart — **all PASS**. Client: JS syntax + DOM id checks PASS.

Honest limits: Unity 6 / signed APK / hosted backend are not available in the
build sandbox (see `ANDROID.md`). Online features require the `server/` to be
running (locally or deployed) — GitHub Pages alone is static hosting only.
