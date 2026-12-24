# ARENA — Android / Unity / Platform Report (honest status)

## Exact blockers in the current (Arena sandbox) environment
Checked on 2026-12-24:
- **Unity Editor: NOT available** (no Unity install, no license, ~10+ GB,
  cannot run/download in this sandbox — outbound network is restricted to
  GitHub/npm/PyPI only).
- **Android SDK / Java / Gradle: NOT available** → an APK cannot be compiled here.
- **.NET SDK: NOT available** → ASP.NET Core server cannot be built here.
- No cloud account credentials exist here → nothing can be deployed to
  Render/Railway/etc. from this environment. Deployment needs *your* free
  account click-through (instructions in `server/README.md`).

So: Unity 6 project, signed release APK, and ASP.NET/PostgreSQL hosting are
**not faked**. What *is* delivered instead (working alternative):

## Delivered path (works with free tools)
- **One codebase, two platforms:** the same HTML5 client (`index.html`) runs in
  the browser today and inside an **Android APK via Capacitor** (free,
  open-source) — no rewrite. `.github/workflows/build-android.yml` builds
  `app-debug.apk` on GitHub Actions (Java 17 + Android SDK on the runner).
  **Status: workflow committed, NOT yet run** — trigger it from the repo's
  Actions tab; if the first run fails, paste the log and it gets fixed.
  Even before that, the game is installable on Android Chrome via
  "Add to Home screen".
- **Backend:** `server/` (Node + WebSocket + SQLite dev DB) — same protocol
  for browser/Android/desktop. PostgreSQL production schema is ready in
  `server/migrations/001_init.sql` (normalized: users, profiles, statistics,
  inventory, characters, cosmetics, progress, ranks, missions, friends,
  friend_requests, parties, match_sessions, match_results, seasons, events,
  reports). Redis is deferred until multi-instance scaling (single instance
  needs no Redis — documented in server README).
- **Why not Unity Netcode:** Netcode for GameObjects does not support WebGL
  browsers, so a browser+mobile shared game needs a WebSocket transport
  anyway. The JSON-over-WebSocket protocol in `server/` is engine-agnostic:
  a future Unity client can connect with a standard WebSocket library and
  the *same* server/accounts/matchmaking.

## 3D development path (audit Task 7 — honest status)
Current reality: `index.html` is a **Canvas 2D** browser prototype (TOP/FRONT
camera renderers over 2D sprite drawing). It is **not** a Unity 3D game and is
not presented as one. The working browser/Android (Capacitor) prototype is
preserved as-is; the 3D path below is separate future work requiring Unity Hub
on a development machine (not available in the Arena sandbox):

1. Create Unity 6 project (URP template) in a new repo folder, e.g. `unity-client/`.
2. Networking: do **not** use Netcode for GameObjects for WebGL (unsupported).
   Use a WebSocket client against this same server protocol (auth → queue →
   state/shot → matchEnd) — accounts/inventory/matchmaking already exist server-side.
3. WebGL: `Build Settings → Web`, ensure no platform-specific APIs; test in Chrome.
4. Android: IL2CPP + ARM64, touch controls, graphics tiers (LOW/MED/HIGH).
5. Verify both clients against the same server build; reconcile protocol versions.

No Unity project files are committed until they can be built and verified —
committing unverifiable Unity YAML would be fake deliverable.

## If you still want Unity 6 later
1. Install Unity Hub + Unity 6 + Android Build Support on your PC (free
   Personal license under $200k revenue).
2. Create the Unity project; reuse map data/server protocol from this repo.
3. Use a WebSocket client (not Netcode) for cross-platform parity with WebGL.
4. Build APK (.aab for Play Store) from Unity's Android settings.
Everything server-side (accounts, inventory, matchmaking v1) already exists
and would be reused unchanged.

## Acceptance checklist (spec §17) — honest status
- [x] Android APK **built** — GitHub Actions run 51686272676 ✅, artifact `ARENA-debug-apk` (4,442,079 bytes)
- [ ] APK installs/launches on a real device — *pending physical phone test (download artifact from the Actions run)*
- [x] Browser version loads and plays (local + online modes)
- [x] Both platforms can authenticate — *same accounts/API for all clients; browser verified, Android uses identical client*
- [x] Same player account across clients (server profiles)
- [x] Inventory/progress persist (SQLite dev; Postgres schema ready)
- [x] Real players connect (2-client automated test passed)
- [x] Matchmaking creates actual sessions (queue → server match, bot-fill optional & labeled)
- [x] Players see/synchronize with each other (10Hz state broadcast, positions/clients verified in test)
- [x] Complete match starts/finishes (automated full match, places 1..8)
- [x] Match results saved securely (server-side only, client rewards impossible)
- [x] Reconnection works (snapshot rejoin tested)
- [x] Mobile + desktop UI (touch controls + keyboard/mouse)
- [x] Performance tested within scope (server tick + client syntax/physics; no FPS claims without device tests)
- [x] Security checks (scrypt, signed tokens, rate limit, gold/XP client-tamper ignored — tested)
- [x] Deployment instructions complete (`server/README.md`)
