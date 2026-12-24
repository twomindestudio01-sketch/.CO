# ARENA Server — Dedicated Game Server (v0.1 dev)

Real multiplayer backend for ARENA: account auth, persistent profiles/inventory,
validated shop purchases, matchmaking, server-authoritative 8-player matches,
reconnection, server-computed rewards, leaderboard, friends, reports.

## Why Node + WebSocket (not Unity Netcode / ASP.NET)?
The browser client needs WebSocket — Unity Netcode for GameObjects does **not**
support WebGL browsers. This server speaks a transport-agnostic
JSON-over-WebSocket protocol, so the same server works for:
- Browser client (this repo's `index.html`)
- Android APK (Capacitor wrapper of the same client, or a native
  WebSocket client in any engine, incl. Unity later)
- Desktop clients

ASP.NET Core + PostgreSQL + Redis is the documented production direction
(see `migrations/001_init.sql` for the full Postgres schema). The dev server
uses Node 22 built-in SQLite so it runs anywhere with zero native deps.

## Run locally
Requirements: Node.js >= 22.5

```bash
cd server
npm install
npm start          # http://localhost:9000  (game + API + WS /ws)
```

Open http://localhost:9000 — in the game: 👤 LOGIN → Server URL
`http://localhost:9000` → REGISTER → 🌐 ONLINE mode → START.

## Automated test (2 real clients, full match)
```bash
npm test           # phase 1: register/login/ws/match/kill/reconnect/rewards
# restart server, then:
node test-client.js phase2   # persistence across restart
```

Verified output (2026-12-24): 19/19 phase-1 checks PASS, phase-2 PASS.
Match: 2 humans + 6 server bots (bots clearly flagged `isBot`), server-validated
shots (fire-rate + range + alive checks), speed-hack position rejection,
disconnect/rejoin snapshot, unique places 1..8, rewards written by server only.

## Environment variables
| Var | Default | Purpose |
|---|---|---|
| `PORT` | `9000` | HTTP/WS port (Render/Railway set this automatically) |
| `ARENA_SECRET` | dev default (unsafe!) | Token HMAC secret — **must set in production** |
| `ARENA_DB` | `data/arena.db` | SQLite file path (ignored when DATABASE_URL set) |
| `DATABASE_URL` | — | PostgreSQL connection string (production) |
| `ARENA_PG_POOL_MAX` | `10` | PG pool size |
| `ALLOWED_ORIGINS` | `*` | CORS allowlist (comma-separated) in production |
| `ARENA_DATA_DIR` | `data/` | Data directory |

## REST API
- `POST /api/register {username, password}` → token + profile
- `POST /api/login {username, password}` → token + profile
- `GET  /api/profile` (Bearer) → profile
- `POST /api/profile` (Bearer) → cosmetic/settings only. **xp/gold/diamonds/owned items are NEVER accepted from the client.**
- `POST /api/shop/buy {type:'preset'|'skin', id}` (Bearer) → server checks price/balance, deducts, grants
- `GET  /api/leaderboard?limit=50` → real DB rows only
- `GET  /api/friends`, `POST /api/friends/request`, `GET /api/friends/requests`, `POST /api/friends/respond`, `POST /api/friends/remove`
- `POST /api/block`, `POST /api/unblock`
- `GET  /api/missions`, `POST /api/missions/claim` (server-side, progress from real matches)
- `GET  /api/achievements`
- `POST /api/refresh {refreshToken}` (rotation), `POST /api/logout` (revokes all tokens)
- `POST /api/report {targetUsername, reason}` → moderation queue in DB
- `GET  /api/health`

## WebSocket protocol (`/ws`)
Client → server: `auth{token}`, `queue{botFill}`, `cancelQueue`, `chat{text,channel}`, `partyInvite{username}`, `partyReady{ready}`,
`state{x,y,angle,crouch,weapon}` (~10Hz), `shot{targetId,weapon}`,
`rejoin{matchId}`, `partyCreate`, `partyJoin{code}`, `partyLeave`, `ping`.
Server → client: `welcome`, `queued`, `matchStart`, `state` (all players + zone),
`dmg`, `death`, `matchEnd` (authoritative results), `snapshot`, `party`, `error`.

Server authority: HP/damage/deaths/zone/rewards computed server-side from its own
weapon table. Movement positions are speed-clamped. Mag/ammo is not yet
server-tracked (fire-rate + range are) — roadmap item.

## Deploy (free tier path)
1. **Render** (free web service): New Web Service → connect this repo →
   Root Directory `server`, Build `npm install`, Start `node server.js`,
   env `ARENA_SECRET=<long random string>`. Note: free services sleep when
   idle (~50s wake-up) and the free filesystem is ephemeral — SQLite data
   resets on redeploy/restart on the free plan.
2. **Persistent production**: Neon/Supabase free Postgres + run
   `migrations/001_init.sql`, then port the DB layer to `pg` (queries are
   standard SQL; this is the planned production step). Redis is only needed
   when running multiple server instances (queue/pub-sub) — single instance
   keeps everything in memory by design.
3. Alternatives: Railway, Fly.io (small paid plans, no sleep).

## Security notes
- Passwords: scrypt + per-user salt, never stored/sent in plaintext.
- Tokens: HMAC-SHA256 signed, 7-day expiry (`ARENA_SECRET`).
- Client can never set currency/XP/inventory — shop & rewards are server-side.
- Auth endpoints rate-limited per IP. Add a reverse-proxy rate limiter + TLS
  (Render provides HTTPS) in production. Never commit `.env`.

## Roadmap
- [ ] Postgres (`pg`) production DB layer + Redis for multi-instance queues
- [ ] Ammo/mag tracking server-side, lag compensation
- [ ] Party matchmaking enforcement (parties exist; queue groups members)
- [ ] Duo/Squad modes, spectate-after-death camera follow
- [ ] Android APK via Capacitor CI (see `../ANDROID.md`)
