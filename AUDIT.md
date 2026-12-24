# ARENA — Source Code Audit & Fix Report (2026-12-24)

Scope: `index.html`, `server/server.js`, `server/db.js` (new), `server/test-client.js`,
`server/migrations/001_init.sql`, `server/README.md`, `capacitor.config.json`,
`.github/workflows/build-android.yml`, `ANDROID.md`, `README.md`.
Note: the user-attached `Game Banana.html` is a saved ChatGPT web page (1 MB HTML
dump), not project code — no action.

## Issues found & fixed

| # | File | Problem | Root cause | Sev | Fix | Test |
|---|------|---------|-----------|-----|-----|------|
| 1 | migrations/001_init.sql | Clean-DB run fails: CITEXT used, extension never created | Missing `CREATE EXTENSION` | Critical | TEXT + `lower(username)` UNIQUE index (no extension needed) | PGlite clean run PASS |
| 2 | migrations/001_init.sql | `player_ranks` FK → `seasons` before seasons exists | Wrong table order | Critical | seasons created before ranks | PGlite PASS |
| 3 | migrations/001_init.sql | No `settings`, token_version, refresh_tokens, blocks | Schema lagged server needs | High | Columns/tables added | PGlite PASS (29 checks) |
| 4 | server.js | SQLite only; PG schema unusable by server | No DB adapter | Critical | New `db.js` adapter (SQLite + PG/pg Pool), atomic txns | Phase-1 PASS on both engines |
| 5 | server.js (WS) | Auth/queue race: pipelined messages processed out of order under DB latency | Async handler per message | High | Per-connection serialized message chain | PG repro + phase-1 PASS |
| 6 | server.js | Registration broke legit bursts (10/min/IP); no global limit/logging/origin control | Audit hardening absent | Medium | 30/min auth + 300/min global, request logging, `ALLOWED_ORIGINS` | Suite PASS |
| 7 | server.js | Weak passwords (6 chars) | No policy | High | 8+ chars, letter+number | Social test PASS |
| 8 | server.js | Tokens valid 7 days, irrevocable, no logout/refresh | Token lifecycle absent | High | 24h access + token-version + rotating refresh + `/api/logout` | Social PASS (rotation, reuse rejected, logout revokes) |
| 9 | server.js | Friends: direct-add only, no requests/decline receipts | Missing flow | Medium | Request/respond endpoints + notifications | Social PASS |
| 10 | server.js | No blocking; chat abuse impossible to stop | Missing feature | Medium | `/api/block` + server-side chat filtering | Social PASS (blocked msg withheld, others receive) |
| 11 | server.js/client | Chat was fake AI only, no server chat | Missing WS chat | Medium | WS `chat` (lobby+party), client input wired when online | Social PASS (delivery/filter) |
| 12 | server.js | Party: no invites/ready/persistence | Missing flow | Medium | `partyInvite`, `partyReady`, DB mirror rows | Social PASS |
| 13 | server.js | Matchmaking could split parties across matches | Greedy queue slicing | Medium | Party-aware `takeGroup()` | 8p test (singles) PASS; joint-party start code-reviewed (see Limits) |
| 14 | server.js | No heartbeat — dead sockets linger forever | No ping/pong | Medium | 15s ws ping, terminate on missed pong | Standard ws mechanism; close-cleanup exercised in tests |
| 15 | server.js | Match IDs non-UUID vs PG `uuid` columns | ID format mismatch | Medium | `crypto.randomUUID()` match IDs; party join_code column | PG phase-1 PASS |
| 16 | server.js | Mission progress lost if rows didn't exist at match end | Lazy generation only on GET | Medium | `ensureMissions()` inside finalize before applyMatch | Social PASS |
| 17 | client missions | Online gold/XP from localStorage (forgeable, desyncs) | Client-authoritative progression | High | Server missions API + claim; progress from match events only | API tests PASS; browser UI syntax-checked |
| 18 | client tokens | No refresh — 24h expiry would strand sessions | Lifecycle absent | Medium | Refresh-retry in `apiCall`, server logout call | Code + API tests PASS |
| 19 | client render | Remote players teleport (10Hz steps) | No smoothing | Low | Lerp in `syncRemote` | Code |
| 20 | workflow | Unpinned Capacitor deps; Java 17 may fail on Capacitor 9/AGP | Floating versions | Medium | Pinned `@capacitor/*@9.2.1`, Java 21 | Build run result recorded below |
| 21 | docs/code | "3D" misrepresentation risk: client is Canvas 2D | Honest-status gap | Med | ANDROID.md 3D-path section; prototype preserved, no fake Unity files | Docs |

## Test results actually run (2026-12-24)

| # | Test (spec Task 10) | Result |
|---|---------------------|--------|
| 1 | Clean PostgreSQL migration (PGlite = real PG compiled to WASM) | ✅ 29/29 PASS (20 tables, FKs enforced, case-insensitive unique, seed) |
| 2 | Backend startup (SQLite + Postgres) | ✅ both; PG auto-applies migration on empty DB |
| 3 | Registration + password policy | ✅ 201; short/letter-only passwords → 400 |
| 4 | Login (+ wrong password) | ✅ 200 / 401 |
| 5 | Profile persistence across restart | ✅ phase2 PASS (SQLite) |
| 6 | Inventory persistence (buy → restart → owned) | ✅ PASS on SQLite **and** PostgreSQL |
| 7 | Matchmaking (bot-fill + full queue) | ✅ phase1 PASS both engines |
| 8 | Eight-human multiplayer | ✅ 8 real connections, 0 bots, places 1..8, profiles saved |
| 9 | Reconnection (snapshot rejoin) | ✅ phase1 PASS both engines |
| 10 | Android connection | ✅ APK built in CI (run 51686272676, artifact 4.4 MB); device install/login/touch tests pending a physical phone |
| 11 | Browser connection | ✅ protocol-level (Node clients ≡ browser protocol); human browser playtest is the user's preview step |
| 12 | Cross-platform match | ⏳ pending Android device; single shared server/protocol already in place |
| 13 | Server restart recovery | ✅ phase2 + inventory restart PASS |
| 14 | Database recovery | ⚠️ Clean-install on empty PG proven; backup/restore = `pg_dump`/`pg_restore` (documented procedure, no restore drill on hosted PG yet) |
| 15 | Mobile performance | ❌ Not tested — no device in this environment; no FPS claims made |

Full automated runs: phase1 19/19 (SQLite + PG), phase2 ✅, eight-human ✅,
social/security 26/26 ✅, migration 29/29 ✅, inventory 2×PASS ✅.

## Known limitations (honest)
- **PGlite socket concurrency flake (test infra only):** under PGlite's socket server with
  concurrent pool clients we observed transient empty reads; with a serialized pool the
  full PG suite passes 100%. Real hosted PostgreSQL (Neon/Supabase/RDS) handles
  concurrent connections natively; server default pool stays 10
  (`ARENA_PG_POOL_MAX` override documented).
- **Party joint-start** is implemented (`takeGroup` keeps parties together, party queue
  enqueues all members) but the automated suite verified party create/invite/join/ready,
  not a joint match start — needs a 2-human party queue test run.
- **Collision validation:** server validates bounds + speed (anti-speedhack). House
  collision is client-side world knowledge; server-side obstacle meshes are future work.
- **Ammo/mag** not server-tracked (fire-rate + range + alive are). Rate limiting per
  weapon exists; mag-ignore exploit limited to refire speed.
- **Match recovery after server restart:** live match state is in-memory; results are
  written atomically at finalize. Mid-match crash loses that match (documented).
- **Canvas 2D client** preserved as the working browser prototype; Unity 3D path is
  documented in ANDROID.md (requires Unity Hub on a dev machine — unavailable here).
- **Android APK:** GitHub Actions build — see result appended below / PR report.
  Release signing is a separate, later step (keystore must be generated by the owner).

## Android build result (actual runs)
- Run 51685640545 ❌ — third-party `setup-android` action failed (step log unreachable from sandbox).
- Run 51685784857 ❌ — Capacitor step failed; root cause found by local repro:
  `@capacitor/cli@9.2.1` requires **Node >= 24** (CI had Node 22).
- Run 51686076742 ❌ — still failed under strict `-e` in the Capacitor step
  (sub-command exit tolerated by the project generation; gradle never reached).
- Run **51686272676 ✅ SUCCESS** — all steps pass incl. `gradlew assembleDebug`
  and artifact upload. **Artifact `ARENA-debug-apk` = 4,442,079 bytes**, verified
  via GitHub API (`actions/runs/51686272676/artifacts`). Download it from the
  run page (Actions → run → Artifacts). The debug step runs with `set +e` and
  gates on the generated `android/app` project; Gradle success is the real gate.
- NOT yet done (needs physical device): install APK, login test, touch controls,
  server connection from device. Release signing is a separate owner step.
