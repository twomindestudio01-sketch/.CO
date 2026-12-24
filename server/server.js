'use strict';
/* ============================================================
   ARENA — Dedicated Game Server (Milestone: real online v1)
   ------------------------------------------------------------
   Stack: Node.js 22+, built-in node:http, 'ws' WebSocket,
   built-in node:sqlite (dev DB). For production PostgreSQL,
   use migrations/001_init.sql (Postgres DDL) — see README.md.
   Stack note: the browser client needs WebSocket; Unity
   Netcode for GameObjects does NOT run in WebGL browsers, so
   this server speaks a transport-agnostic JSON-over-WebSocket
   protocol that works identically for Browser, Android
   (Capacitor/Unity via WebSocket client) and desktop clients.
   ============================================================ */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
let DatabaseSync;
try { ({ DatabaseSync } = require('node:sqlite')); }
catch (e) { console.error('[ARENA] node:sqlite not available — Node >= 22.5 required.'); process.exit(1); }

const PORT = parseInt(process.env.PORT || '9000', 10);
const SECRET = process.env.ARENA_SECRET || 'dev-only-secret-change-in-production';
if (!process.env.ARENA_SECRET) console.warn('[ARENA] WARNING: ARENA_SECRET not set — using dev default secret. Set it in production!');
const DATA_DIR = process.env.ARENA_DATA_DIR || path.join(__dirname, 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });
const DB_PATH = process.env.ARENA_DB || path.join(DATA_DIR, 'arena.db');

const WORLD = 4200;
const MAX_PLAYERS = 8;
const TICK_MS = 100;
const BOTFILL_GRACE_MS = 3000;
const MAX_SPEED = 560;            // client sprint ~400 u/s; generous tolerance, still anti-speedhack
const DISCONNECT_GRACE_MS = 10000;
const TOKEN_TTL_MS = 7 * 24 * 3600 * 1000;

/* Mirror of client GUNS (index.html) — server validates damage/range/rate from ITS table, never client values. */
const WEAPONS = [
  { name: 'Pistol P9',    dmg: 13, rate: 260,  range: 850 },
  { name: 'SMG Viper',    dmg: 9,  rate: 72,   range: 800 },
  { name: 'Assault AK-X', dmg: 19, rate: 132,  range: 1100 },
  { name: 'Shotgun Boom', dmg: 12, rate: 720,  range: 520 },
  { name: 'Sniper AWM',   dmg: 98, rate: 1350, range: 1500 },
  { name: 'LMG Titan',    dmg: 13, rate: 95,   range: 1000 },
  { name: 'Burst Scar-3', dmg: 17, rate: 170,  range: 1080 },
  { name: 'Energy VX-9',  dmg: 24, rate: 160,  range: 1200 },
];
const SHOP_PRESETS = {
  default: { price: 0, currency: 'g' }, desert: { price: 250, currency: 'g' },
  shadow: { price: 450, currency: 'g' }, neon: { price: 600, currency: 'g' },
  candy: { price: 800, currency: 'g' }, crimson: { price: 900, currency: 'g' },
  frost: { price: 1100, currency: 'g' }, legend: { price: 25, currency: 'd' },
};
const SHOP_SKINS = {
  default: { price: 0, currency: 'g' }, frost: { price: 500, currency: 'g' },
  candy: { price: 650, currency: 'g' }, inferno: { price: 1000, currency: 'g' },
  void: { price: 1200, currency: 'g' }, gold: { price: 1800, currency: 'g' },
};
const BOT_NAMES = ['Viper','Ghost','Raptor','Nova','Blaze','Echo','Jolt','Pixel','Rogue','Saber','Turbo','Vex'];
const DEFAULT_OUTFIT = { shirt: 0, pants: 2, skin: 1, hairC: 0, hairS: 0, shoes: 0, backpack: 2 };

/* ---------------- DATABASE (dev: SQLite file) ---------------- */
const db = new DatabaseSync(DB_PATH);
db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT UNIQUE NOT NULL,
  pass_hash TEXT NOT NULL,
  salt TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS profiles (
  user_id INTEGER PRIMARY KEY REFERENCES users(id),
  name TEXT NOT NULL,
  xp INTEGER NOT NULL DEFAULT 0,
  gold INTEGER NOT NULL DEFAULT 250,
  diamonds INTEGER NOT NULL DEFAULT 15,
  outfit TEXT NOT NULL,
  active_preset TEXT NOT NULL DEFAULT 'default',
  owned_presets TEXT NOT NULL DEFAULT '["default"]',
  owned_skins TEXT NOT NULL DEFAULT '["default"]',
  gun_skin TEXT NOT NULL DEFAULT 'default',
  start_gun INTEGER NOT NULL DEFAULT 0,
  view TEXT NOT NULL DEFAULT 'top',
  graphics TEXT NOT NULL DEFAULT 'med',
  sound INTEGER NOT NULL DEFAULT 1,
  sens REAL NOT NULL DEFAULT 1,
  stats TEXT NOT NULL DEFAULT '{"matches":0,"wins":0,"kills":0,"dmg":0,"best":0}',
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS friendships (
  user_id INTEGER NOT NULL,
  friend_id INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, friend_id)
);
CREATE TABLE IF NOT EXISTS match_sessions (
  id TEXT PRIMARY KEY,
  mode TEXT NOT NULL,
  map_level INTEGER NOT NULL DEFAULT 0,
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  winner_userid INTEGER
);
CREATE TABLE IF NOT EXISTS match_results (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  user_id INTEGER,
  place INTEGER NOT NULL,
  kills INTEGER NOT NULL DEFAULT 0,
  dmg INTEGER NOT NULL DEFAULT 0,
  xp_gain INTEGER NOT NULL DEFAULT 0,
  gold_gain INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS reports (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  reporter_id INTEGER NOT NULL,
  target_username TEXT NOT NULL,
  reason TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_results_user ON match_results(user_id);
CREATE INDEX IF NOT EXISTS idx_profiles_xp ON profiles(xp DESC);
`);
const qUserByName = db.prepare('SELECT * FROM users WHERE username = ?');
const qUserById = db.prepare('SELECT * FROM users WHERE id = ?');
const qProfile = db.prepare('SELECT * FROM profiles WHERE user_id = ?');
const iUser = db.prepare('INSERT INTO users (username, pass_hash, salt, created_at) VALUES (?, ?, ?, ?)');
const iProfile = db.prepare('INSERT INTO profiles (user_id, name, outfit, updated_at) VALUES (?, ?, ?, ?)');

function profilePublic(userId) {
  const r = qProfile.get(userId);
  if (!r) return null;
  const u = qUserById.get(userId);
  const j = (t, d) => { try { return JSON.parse(t); } catch (e) { return d; } };
  return {
    userId: r.user_id,
    username: u ? u.username : null,
    name: r.name, xp: r.xp, gold: r.gold, diamonds: r.diamonds,
    outfit: j(r.outfit, DEFAULT_OUTFIT),
    activePreset: r.active_preset,
    ownedPresets: j(r.owned_presets, ['default']),
    ownedSkins: j(r.owned_skins, ['default']),
    gunSkin: r.gun_skin, startGun: r.start_gun, view: r.view,
    graphics: r.graphics, sound: !!r.sound, sens: r.sens,
    stats: j(r.stats, { matches: 0, wins: 0, kills: 0, dmg: 0, best: 0 }),
  };
}

/* ---------------- AUTH ---------------- */
function hashPw(pw, salt) { return crypto.scryptSync(String(pw), salt, 64).toString('hex'); }
function makeToken(userId) {
  const payload = Buffer.from(JSON.stringify({ uid: userId, exp: Date.now() + TOKEN_TTL_MS })).toString('base64url');
  const sig = crypto.createHmac('sha256', SECRET).update(payload).digest('base64url');
  return payload + '.' + sig;
}
function verifyToken(token) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const expect = crypto.createHmac('sha256', SECRET).update(parts[0]).digest('base64url');
  const a = Buffer.from(parts[1]), b = Buffer.from(expect);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const p = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
    if (!p.exp || p.exp < Date.now() || !p.uid) return null;
    return p.uid;
  } catch (e) { return null; }
}
/* simple per-IP rate limit for auth endpoints */
const rateMap = new Map();
function rateLimited(key, max, windowMs) {
  const now = Date.now();
  const arr = (rateMap.get(key) || []).filter(t => now - t < windowMs);
  arr.push(now); rateMap.set(key, arr);
  return arr.length > max;
}

/* ---------------- HTTP/REST ---------------- */
function cors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
}
function sendJson(res, code, obj) {
  cors(res);
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json' });
  res.end(body);
}
function readBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', c => { data += c; if (data.length > 65536) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(data || '{}')); } catch (e) { resolve({}); } });
  });
}
function authUserId(req) {
  const h = req.headers.authorization || '';
  if (h.startsWith('Bearer ')) return verifyToken(h.slice(7));
  return null;
}
const clampInt = (v, lo, hi, dflt) => {
  const n = parseInt(v, 10);
  if (!Number.isFinite(n)) return dflt;
  return Math.max(lo, Math.min(hi, n));
};

const httpServer = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;
  if (req.method === 'OPTIONS') { cors(res); res.writeHead(204); return res.end(); }
  try {
    if (p === '/api/health' && req.method === 'GET') {
      return sendJson(res, 200, { ok: true, version: '0.1.0-dev', online: onlineUsers.size, matches: matches.size, queued: queue.length });
    }
    if (p === '/api/register' && req.method === 'POST') {
      if (rateLimited('reg:' + req.socket.remoteAddress, 10, 60000)) return sendJson(res, 429, { error: 'Too many attempts — thodi der baad try karo' });
      const b = await readBody(req);
      const username = String(b.username || '').trim();
      const password = String(b.password || '');
      if (!/^[A-Za-z0-9_]{3,16}$/.test(username)) return sendJson(res, 400, { error: 'Username 3-16 characters (letters, numbers, _) hona chahiye' });
      if (password.length < 6) return sendJson(res, 400, { error: 'Password kam az kam 6 characters ka hona chahiye' });
      if (qUserByName.get(username)) return sendJson(res, 409, { error: 'Yeh username pehle se hai — login karo ya dusra naam rakho' });
      const salt = crypto.randomBytes(16).toString('hex');
      const info = iUser.run(username, hashPw(password, salt), salt, Date.now());
      const uid = Number(info.lastInsertRowid);
      iProfile.run(uid, username, JSON.stringify(DEFAULT_OUTFIT), Date.now());
      return sendJson(res, 201, { token: makeToken(uid), profile: profilePublic(uid) });
    }
    if (p === '/api/login' && req.method === 'POST') {
      if (rateLimited('log:' + req.socket.remoteAddress, 15, 60000)) return sendJson(res, 429, { error: 'Too many attempts — thodi der baad try karo' });
      const b = await readBody(req);
      const u = qUserByName.get(String(b.username || '').trim());
      if (!u || hashPw(String(b.password || ''), u.salt) !== u.pass_hash) return sendJson(res, 401, { error: 'Ghalat username ya password' });
      return sendJson(res, 200, { token: makeToken(u.id), profile: profilePublic(u.id) });
    }
    if (p === '/api/profile' && req.method === 'GET') {
      const uid = authUserId(req);
      if (!uid) return sendJson(res, 401, { error: 'Login required' });
      return sendJson(res, 200, { profile: profilePublic(uid) });
    }
    if (p === '/api/profile' && req.method === 'POST') {
      const uid = authUserId(req);
      if (!uid) return sendJson(res, 401, { error: 'Login required' });
      const b = await readBody(req);
      const cur = qProfile.get(uid);
      const prof = profilePublic(uid);
      const sets = [], vals = [];
      const set = (col, v) => { sets.push(col + ' = ?'); vals.push(v); };
      if (typeof b.name === 'string' && b.name.trim()) set('name', b.name.trim().slice(0, 16));
      if (b.outfit && typeof b.outfit === 'object') {
        const o = Object.assign({}, DEFAULT_OUTFIT);
        o.shirt = clampInt(b.outfit.shirt, 0, 15, o.shirt);
        o.pants = clampInt(b.outfit.pants, 0, 15, o.pants);
        o.skin = clampInt(b.outfit.skin, 0, 7, o.skin);
        o.hairC = clampInt(b.outfit.hairC, 0, 15, o.hairC);
        o.hairS = clampInt(b.outfit.hairS, 0, 15, o.hairS);
        o.shoes = clampInt(b.outfit.shoes, 0, 15, o.shoes);
        o.backpack = clampInt(b.outfit.backpack, 0, 15, o.backpack);
        set('outfit', JSON.stringify(o));
      }
      if (typeof b.activePreset === 'string' && (prof.ownedPresets.includes(b.activePreset) || b.activePreset === 'default')) set('active_preset', b.activePreset);
      if (typeof b.gunSkin === 'string' && (prof.ownedSkins.includes(b.gunSkin) || b.gunSkin === 'default')) set('gun_skin', b.gunSkin);
      if (b.startGun !== undefined) set('start_gun', clampInt(b.startGun, 0, 7, cur.start_gun));
      if (b.view === 'top' || b.view === 'front') set('view', b.view);
      if (['low', 'med', 'high'].includes(b.graphics)) set('graphics', b.graphics);
      if (typeof b.sound === 'boolean') set('sound', b.sound ? 1 : 0);
      if (typeof b.sens === 'number') set('sens', Math.max(0.4, Math.min(2.2, b.sens)));
      /* NOTE: xp/gold/diamonds/owned lists are NEVER accepted from client (anti-cheat). */
      if (sets.length) { vals.push(Date.now(), uid); db.prepare(`UPDATE profiles SET ${sets.join(', ')}, updated_at = ? WHERE user_id = ?`).run(...vals); }
      return sendJson(res, 200, { profile: profilePublic(uid) });
    }
    if (p === '/api/shop/buy' && req.method === 'POST') {
      const uid = authUserId(req);
      if (!uid) return sendJson(res, 401, { error: 'Login required' });
      const b = await readBody(req);
      const isPreset = b.type === 'preset';
      const table = isPreset ? SHOP_PRESETS : SHOP_SKINS;
      const item = table[String(b.id || '')];
      if (!item) return sendJson(res, 400, { error: 'Item nahi mila' });
      const prof = profilePublic(uid);
      const owned = isPreset ? prof.ownedPresets : prof.ownedSkins;
      if (owned.includes(b.id)) return sendJson(res, 409, { error: 'Yeh item pehle se tumhara hai' });
      const row = qProfile.get(uid);
      if (item.currency === 'd') {
        if (row.diamonds < item.price) return sendJson(res, 402, { error: 'Diamonds kam hain' });
        db.prepare('UPDATE profiles SET diamonds = diamonds - ?, updated_at = ? WHERE user_id = ?').run(item.price, Date.now(), uid);
      } else {
        if (row.gold < item.price) return sendJson(res, 402, { error: 'Gold kam hai — missions/matches se kamao' });
        db.prepare('UPDATE profiles SET gold = gold - ?, updated_at = ? WHERE user_id = ?').run(item.price, Date.now(), uid);
      }
      owned.push(b.id);
      db.prepare(`UPDATE profiles SET ${isPreset ? 'owned_presets' : 'owned_skins'} = ?, updated_at = ? WHERE user_id = ?`)
        .run(JSON.stringify(owned), Date.now(), uid);
      return sendJson(res, 200, { profile: profilePublic(uid) });
    }
    if (p === '/api/leaderboard' && req.method === 'GET') {
      const lim = clampInt(url.searchParams.get('limit'), 1, 100, 50);
      const rows = db.prepare('SELECT p.user_id, u.username, p.xp, p.gold, p.stats FROM profiles p JOIN users u ON u.id = p.user_id ORDER BY p.xp DESC LIMIT ?').all(lim);
      return sendJson(res, 200, { leaderboard: rows.map(r => ({ username: r.username, xp: r.xp, gold: r.gold, stats: JSON.parse(r.stats) })) });
    }
    if (p === '/api/friends' && req.method === 'GET') {
      const uid = authUserId(req);
      if (!uid) return sendJson(res, 401, { error: 'Login required' });
      const rows = db.prepare('SELECT f.friend_id, u.username FROM friendships f JOIN users u ON u.id = f.friend_id WHERE f.user_id = ?').all(uid);
      return sendJson(res, 200, { friends: rows.map(r => ({ userId: r.friend_id, username: r.username, online: onlineUsers.has(r.friend_id) })) });
    }
    if (p === '/api/friends/add' && req.method === 'POST') {
      const uid = authUserId(req);
      if (!uid) return sendJson(res, 401, { error: 'Login required' });
      const b = await readBody(req);
      const target = qUserByName.get(String(b.username || '').trim());
      if (!target) return sendJson(res, 404, { error: 'User nahi mila' });
      if (target.id === uid) return sendJson(res, 400, { error: 'Khud ko friend nahi bana sakte' });
      db.prepare('INSERT OR IGNORE INTO friendships (user_id, friend_id, created_at) VALUES (?, ?, ?)').run(uid, target.id, Date.now());
      return sendJson(res, 200, { ok: true });
    }
    if (p === '/api/friends/remove' && req.method === 'POST') {
      const uid = authUserId(req);
      if (!uid) return sendJson(res, 401, { error: 'Login required' });
      const b = await readBody(req);
      const target = qUserByName.get(String(b.username || '').trim());
      if (target) db.prepare('DELETE FROM friendships WHERE user_id = ? AND friend_id = ?').run(uid, target.id);
      return sendJson(res, 200, { ok: true });
    }
    if (p === '/api/report' && req.method === 'POST') {
      const uid = authUserId(req);
      if (!uid) return sendJson(res, 401, { error: 'Login required' });
      const b = await readBody(req);
      db.prepare('INSERT INTO reports (reporter_id, target_username, reason, created_at) VALUES (?, ?, ?, ?)')
        .run(uid, String(b.targetUsername || '?').slice(0, 32), String(b.reason || '').slice(0, 500), Date.now());
      return sendJson(res, 200, { ok: true });
    }
    if (p === '/' && req.method === 'GET') {
      const gamePath = path.join(__dirname, '..', 'index.html');
      if (fs.existsSync(gamePath)) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        return res.end(fs.readFileSync(gamePath));
      }
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      return res.end('ARENA server chal raha hai. Game index.html repo root me rakho.');
    }
    return sendJson(res, 404, { error: 'Route nahi mila' });
  } catch (err) {
    console.error('[ARENA] HTTP error:', err);
    return sendJson(res, 500, { error: 'Server error' });
  }
});

/* ---------------- MULTIPLAYER (WebSocket) ---------------- */
const onlineUsers = new Map();       // userId -> ws
const queue = [];                    // {userId, ws, botFill, at}
const matches = new Map();           // matchId -> match
const parties = new Map();           // code -> {leaderId, members:Set(userId)}
const userParty = new Map();         // userId -> code
let matchSeq = 0;

function wsSend(ws, obj) { try { if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj)); } catch (e) {} }
function broadcastMatch(m, obj, exceptId) {
  for (const pl of m.players.values()) {
    if (pl.isBot || !pl.ws || pl.id === exceptId) continue;
    wsSend(pl.ws, obj);
  }
}
function enqueue(userId, ws, botFill) {
  if (queue.some(q => q.userId === userId)) return;
  queue.push({ userId, ws, botFill: !!botFill, at: Date.now() });
}
function dequeueUser(userId) {
  const i = queue.findIndex(q => q.userId === userId);
  if (i >= 0) queue.splice(i, 1);
}
function partyMembersOf(userId) {
  const code = userParty.get(userId);
  if (!code) return [userId];
  const party = parties.get(code);
  return party ? Array.from(party.members) : [userId];
}
function startMatch(humans) {
  const matchId = 'm' + (++matchSeq) + '-' + crypto.randomBytes(3).toString('hex');
  const players = new Map();
  const cx = WORLD / 2, cy = WORLD / 2;
  let slot = 0;
  const spawnFor = () => {
    const a = (slot / MAX_PLAYERS) * Math.PI * 2 + slot * 0.37;
    const r = 700 + (slot % 3) * 90;
    slot++;
    return { x: cx + Math.cos(a) * r, y: cy + Math.sin(a) * r, angle: Math.atan2(cy - (cy + Math.sin(a) * r), cx - (cx + Math.cos(a) * r)) };
  };
  for (const h of humans) {
    const u = qUserById.get(h.userId);
    const s = spawnFor();
    players.set('u' + h.userId, {
      id: 'u' + h.userId, userId: h.userId, name: u ? u.username : 'Player', isBot: false,
      x: s.x, y: s.y, angle: s.angle, hp: 100, maxhp: 100, alive: true, crouch: false,
      weapon: 0, kills: 0, dmg: 0, place: 0, connected: true, ws: h.ws,
      lastX: s.x, lastY: s.y, lastAt: Date.now(), lastShotAt: 0, moved: false,
    });
  }
  const usedNames = new Set(Array.from(players.values()).map(p => p.name));
  while (players.size < MAX_PLAYERS) {
    let nm = BOT_NAMES[(Math.random() * BOT_NAMES.length) | 0];
    while (usedNames.has(nm)) nm = nm + 'X';
    usedNames.add(nm);
    const s = spawnFor();
    const id = 'b' + players.size;
    players.set(id, {
      id, userId: null, name: nm, isBot: true,
      x: s.x, y: s.y, angle: s.angle, hp: 100, maxhp: 100, alive: true, crouch: false,
      weapon: (Math.random() * 4) | 0, kills: 0, dmg: 0, place: 0, connected: true, ws: null,
      tx: s.x, ty: s.y, retargetAt: 0, nextShotAt: Date.now() + 1500 + Math.random() * 3000,
      speed: 165 + Math.random() * 75, lastAt: Date.now(),
    });
  }
  const m = {
    id: matchId, players, done: false, startedAt: Date.now(), lastHumanAt: Date.now(),
    zone: { x: cx, y: cy, r: WORLD * 0.62, phase: 0, mode: 'wait', timer: 20, dps: 3, fromR: WORLD * 0.62, toR: WORLD * 0.62, fx: cx, fy: cy, tx: cx, ty: cy },
  };
  matches.set(matchId, m);
  db.prepare('INSERT INTO match_sessions (id, mode, map_level, started_at) VALUES (?, ?, ?, ?)')
    .run(matchId, 'online', 0, m.startedAt);
  for (const pl of players.values()) {
    if (pl.isBot) continue;
    pl.ws.matchId = matchId; pl.ws.playerId = pl.id;
    wsSend(pl.ws, {
      t: 'matchStart', matchId, youId: pl.id, maxPlayers: MAX_PLAYERS,
      zone: { x: m.zone.x, y: m.zone.y, r: m.zone.r },
      players: Array.from(players.values()).map(q => ({ id: q.id, name: q.name, isBot: q.isBot, x: q.x, y: q.y, angle: q.angle, hp: q.hp, alive: q.alive })),
    });
  }
  console.log('[ARENA] Match ' + matchId + ' started: ' + humans.length + ' humans + ' + (players.size - humans.length) + ' server bots');
  return m;
}
function aliveList(m) { return Array.from(m.players.values()).filter(p => p.alive); }
function killPlayer(m, victim, killer) {
  if (!victim.alive) return;
  victim.place = aliveList(m).length;   // places: dying when N alive (incl self) => place N
  victim.alive = false; victim.hp = 0;
  if (killer) killer.kills++;
  broadcastMatch(m, { t: 'death', id: victim.id, killerId: killer ? killer.id : null, place: victim.place });
  console.log('[ARENA] ' + victim.name + ' eliminated (place #' + victim.place + ') by ' + (killer ? killer.name : 'ZONE'));
}
function applyDamage(m, target, dmg, attacker) {
  if (!target.alive || m.done) return;
  target.hp -= dmg;
  if (attacker) attacker.dmg += dmg;
  broadcastMatch(m, { t: 'dmg', targetId: target.id, amount: Math.round(dmg), byId: attacker ? attacker.id : null, hp: Math.max(0, Math.round(target.hp)) });
  if (target.hp <= 0) killPlayer(m, target, attacker);
}
function finalizeMatch(m) {
  if (m.done) return;
  m.done = true;
  const alive = aliveList(m).sort((a, b) => {
    const da = Math.hypot(a.x - m.zone.x, a.y - m.zone.y), db2 = Math.hypot(b.x - m.zone.x, b.y - m.zone.y);
    return (b.hp - a.hp) || (da - db2);
  });
  let place = alive.length;
  for (const p of alive) { p.place = place--; }
  const winner = alive.find(p => p.place === 1);
  db.prepare('UPDATE match_sessions SET ended_at = ?, winner_userid = ? WHERE id = ?')
    .run(Date.now(), winner && !winner.isBot ? winner.userId : null, m.id);
  const results = [];
  for (const p of m.players.values()) {
    let xpGain = 0, goldGain = 0;
    if (!p.isBot && p.userId) {
      xpGain = Math.max(40, Math.round(320 - p.place * 14)) + p.kills * 10 + Math.round(p.dmg / 10);
      goldGain = Math.max(20, Math.round(170 - p.place * 6)) + p.kills * 8;
      db.prepare('INSERT INTO match_results (session_id, user_id, place, kills, dmg, xp_gain, gold_gain, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(m.id, p.userId, p.place, p.kills, Math.round(p.dmg), xpGain, goldGain, Date.now());
      const prof = profilePublic(p.userId);
      const st = prof.stats;
      st.matches++; st.kills += p.kills; st.dmg += Math.round(p.dmg);
      if (p.place === 1) st.wins++;
      if (!st.best || p.place < st.best) st.best = p.place;
      db.prepare('UPDATE profiles SET xp = xp + ?, gold = gold + ?, stats = ?, updated_at = ? WHERE user_id = ?')
        .run(xpGain, goldGain, JSON.stringify(st), Date.now(), p.userId);
    }
    results.push({ id: p.id, name: p.name, isBot: p.isBot, place: p.place, kills: p.kills, dmg: Math.round(p.dmg), xp: xpGain, gold: goldGain });
  }
  results.sort((a, b) => a.place - b.place);
  broadcastMatch(m, { t: 'matchEnd', matchId: m.id, results });
  console.log('[ARENA] Match ' + m.id + ' finished. Winner: ' + (winner ? winner.name : '?'));
  setTimeout(() => { matches.delete(m.id); }, 30000);
}
function snapshotFor(m, pl) {
  return {
    t: 'snapshot', matchId: m.id, youId: pl.id,
    zone: { x: m.zone.x, y: m.zone.y, r: m.zone.r },
    players: Array.from(m.players.values()).map(q => ({ id: q.id, name: q.name, isBot: q.isBot, x: q.x, y: q.y, angle: q.angle, hp: q.hp, maxhp: q.maxhp, alive: q.alive, crouch: q.crouch, weapon: q.weapon })),
    you: { hp: pl.hp, alive: pl.alive, place: pl.place },
  };
}
function tickMatch(m, now) {
  const dt = TICK_MS / 1000;
  if (m.done) return;
  const z = m.zone;
  /* --- zone phases --- */
  z.timer -= dt;
  if (z.timer <= 0) {
    if (z.mode === 'wait') {
      z.mode = 'shrink'; z.timer = 18; z.fromR = z.r; z.toR = Math.max(90, z.r * 0.55);
      z.fx = z.x; z.fy = z.y;
      z.tx = z.x + (Math.random() * 2 - 1) * z.r * 0.22;
      z.ty = z.y + (Math.random() * 2 - 1) * z.r * 0.22;
    } else if (z.mode === 'shrink') {
      z.phase++; z.dps = 3 + z.phase * 1.5; z.mode = 'wait'; z.timer = 16;
    }
  }
  if (z.mode === 'shrink') {
    const pr = Math.max(0, Math.min(1, 1 - z.timer / 18));
    z.r = z.fromR + (z.toR - z.fromR) * pr;
    z.x = z.fx + (z.tx - z.fx) * pr;
    z.y = z.fy + (z.ty - z.fy) * pr;
  }
  /* --- bots AI --- */
  for (const b of m.players.values()) {
    if (!b.isBot || !b.alive) continue;
    const distC = Math.hypot(b.x - z.x, b.y - z.y);
    if (now > b.retargetAt || distC > z.r * 0.82) {
      b.retargetAt = now + 2500 + Math.random() * 3000;
      const rr = Math.random() * z.r * 0.55, aa = Math.random() * Math.PI * 2;
      b.tx = Math.max(60, Math.min(WORLD - 60, z.x + Math.cos(aa) * rr));
      b.ty = Math.max(60, Math.min(WORLD - 60, z.y + Math.sin(aa) * rr));
    }
    const dx = b.tx - b.x, dy = b.ty - b.y, dl = Math.hypot(dx, dy);
    if (dl > 24) {
      b.angle = Math.atan2(dy, dx);
      b.x += (dx / dl) * b.speed * dt;
      b.y += (dy / dl) * b.speed * dt;
    }
    b.x = Math.max(40, Math.min(WORLD - 40, b.x));
    b.y = Math.max(40, Math.min(WORLD - 40, b.y));
    /* nearest living enemy within 560 */
    let best = null, bestD = 560;
    for (const o of m.players.values()) {
      if (!o.alive || o.id === b.id) continue;
      if (!o.isBot && !o.connected) continue;
      const d = Math.hypot(o.x - b.x, o.y - b.y);
      if (d < bestD) { bestD = d; best = o; }
    }
    if (best && now >= b.nextShotAt) {
      b.nextShotAt = now + 1200 + Math.random() * 700;
      b.angle = Math.atan2(best.y - b.y, best.x - b.x);
      if (Math.random() < 0.30) applyDamage(m, best, 6 + Math.random() * 5, b);
    }
  }
  /* --- zone damage --- */
  for (const p of m.players.values()) {
    if (!p.alive) continue;
    const d = Math.hypot(p.x - z.x, p.y - z.y);
    if (d > z.r) applyDamage(m, p, z.dps * dt, null);
  }
  /* --- broadcast state 10Hz --- */
  broadcastMatch(m, {
    t: 'state', zone: { x: z.x, y: z.y, r: z.r },
    players: Array.from(m.players.values()).map(q => ({
      id: q.id, x: Math.round(q.x), y: Math.round(q.y), angle: +q.angle.toFixed(3),
      hp: Math.max(0, Math.round(q.hp)), alive: q.alive, crouch: !!q.crouch, weapon: q.weapon,
    })),
  });
  /* --- end conditions --- */
  const alive = aliveList(m);
  const humansAlive = alive.filter(p => !p.isBot).length;
  const anyHumanRecent = Array.from(m.players.values()).some(p => !p.isBot && now - p.lastAt < DISCONNECT_GRACE_MS);
  if (alive.length <= 1 || (humansAlive === 0 && m.players.size > 0) || (!anyHumanRecent && Date.now() - m.startedAt > 30000)) {
    finalizeMatch(m);
  }
}
setInterval(() => {
  const now = Date.now();
  for (const m of matches.values()) tickMatch(m, now);
  /* --- matchmaking --- */
  if (queue.length >= MAX_PLAYERS) {
    /* respect parties: simply take first 8 queued */
    const humans = queue.splice(0, MAX_PLAYERS).map(q => ({ userId: q.userId, ws: q.ws }));
    startMatch(humans);
  } else if (queue.length > 0 && queue[0].botFill && now - queue[0].at > BOTFILL_GRACE_MS) {
    const humans = queue.splice(0, MAX_PLAYERS).map(q => ({ userId: q.userId, ws: q.ws }));
    startMatch(humans);
  }
}, 500);

const wss = new WebSocketServer({ noServer: true, maxPayload: 16384 });
httpServer.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname !== '/ws') { socket.destroy(); return; }
  wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, req));
});
wss.on('connection', ws => {
  ws.userId = null; ws.matchId = null; ws.playerId = null;
  ws.on('message', raw => {
    let msg;
    try { msg = JSON.parse(raw); } catch (e) { return; }
    const now = Date.now();
    if (msg.t === 'auth') {
      const uid = verifyToken(msg.token);
      if (!uid || !qUserById.get(uid)) return wsSend(ws, { t: 'error', message: 'Invalid token — dobara login karo' });
      const old = onlineUsers.get(uid);
      if (old && old !== ws) { try { old.close(); } catch (e) {} }
      ws.userId = uid;
      onlineUsers.set(uid, ws);
      wsSend(ws, { t: 'welcome', userId: uid, profile: profilePublic(uid) });
      return;
    }
    if (!ws.userId) return wsSend(ws, { t: 'error', message: 'Pehle auth karo' });
    if (msg.t === 'ping') return wsSend(ws, { t: 'pong', ts: msg.ts || 0 });
    if (msg.t === 'queue') {
      const members = partyMembersOf(ws.userId);
      let added = 0;
      for (const mid of members) {
        const mws = onlineUsers.get(mid);
        if (mws && !queue.some(q => q.userId === mid)) { enqueue(mid, mws, msg.botFill); added++; }
      }
      wsSend(ws, { t: 'queued', position: queue.findIndex(q => q.userId === ws.userId) + 1, botFill: !!msg.botFill });
      return;
    }
    if (msg.t === 'cancelQueue') { dequeueUser(ws.userId); return wsSend(ws, { t: 'queueCancelled' }); }
    if (msg.t === 'partyCreate') {
      const old = userParty.get(ws.userId);
      if (old && parties.get(old)) { parties.get(old).members.delete(ws.userId); userParty.delete(ws.userId); }
      let code;
      do { code = crypto.randomBytes(2).toString('hex').toUpperCase(); } while (parties.has(code));
      parties.set(code, { leaderId: ws.userId, members: new Set([ws.userId]) });
      userParty.set(ws.userId, code);
      return wsSend(ws, { t: 'party', code, members: [ws.userId], leaderId: ws.userId });
    }
    if (msg.t === 'partyJoin') {
      const code = String(msg.code || '').toUpperCase();
      const party = parties.get(code);
      if (!party) return wsSend(ws, { t: 'error', message: 'Party code ghalat hai' });
      if (party.members.size >= 4) return wsSend(ws, { t: 'error', message: 'Party full hai (max 4)' });
      party.members.add(ws.userId); userParty.set(ws.userId, code);
      for (const mid of party.members) wsSend(onlineUsers.get(mid), { t: 'party', code, members: Array.from(party.members), leaderId: party.leaderId });
      return;
    }
    if (msg.t === 'partyLeave') {
      const code = userParty.get(ws.userId);
      if (code && parties.get(code)) {
        parties.get(code).members.delete(ws.userId);
        userParty.delete(ws.userId);
        if (!parties.get(code).members.size) parties.delete(code);
      }
      return wsSend(ws, { t: 'partyLeft' });
    }
    if (msg.t === 'state') {
      const m = matches.get(ws.matchId);
      if (!m || m.done) return;
      const pl = m.players.get(ws.playerId);
      if (!pl || !pl.alive) return;
      const x = +msg.x, y = +msg.y;
      if (!Number.isFinite(x) || !Number.isFinite(y)) return;
      const dt = Math.max(0.05, (now - pl.lastAt) / 1000);
      const dist = Math.hypot(x - pl.x, y - pl.y);
      if (dist / dt > MAX_SPEED) return;               /* speedhack rejected */
      pl.x = Math.max(40, Math.min(WORLD - 40, x));
      pl.y = Math.max(40, Math.min(WORLD - 40, y));
      if (Number.isFinite(+msg.angle)) pl.angle = +msg.angle;
      pl.crouch = !!msg.crouch;
      if (Number.isInteger(msg.weapon) && msg.weapon >= 0 && msg.weapon < WEAPONS.length) pl.weapon = msg.weapon;
      pl.moved = dist > 2;
      pl.lastAt = now; m.lastHumanAt = now;
      return;
    }
    if (msg.t === 'shot') {
      const m = matches.get(ws.matchId);
      if (!m || m.done) return;
      const shooter = m.players.get(ws.playerId);
      const target = m.players.get(String(msg.targetId || ''));
      if (!shooter || !target || !shooter.alive || !target.alive || shooter.id === target.id) return;
      const wIdx = (Number.isInteger(msg.weapon) && msg.weapon >= 0 && msg.weapon < WEAPONS.length) ? msg.weapon : shooter.weapon;
      const wep = WEAPONS[wIdx];
      if (now - shooter.lastShotAt < wep.rate * 0.75) return;          /* fire-rate validation */
      const dist = Math.hypot(target.x - shooter.x, target.y - shooter.y);
      if (dist > wep.range * 1.15 + 60) return;                        /* range validation */
      shooter.lastShotAt = now;
      shooter.weapon = wIdx;
      applyDamage(m, target, wep.dmg, shooter);
      return;
    }
    if (msg.t === 'rejoin') {
      const m = matches.get(String(msg.matchId || ''));
      if (!m || m.done) return wsSend(ws, { t: 'error', message: 'Match nahi mila / khatam ho gaya' });
      const pl = Array.from(m.players.values()).find(p => !p.isBot && p.userId === ws.userId);
      if (!pl) return wsSend(ws, { t: 'error', message: 'Tum is match me nahi ho' });
      pl.ws = ws; pl.connected = true;
      ws.matchId = m.id; ws.playerId = pl.id;
      dequeueUser(ws.userId);
      return wsSend(ws, snapshotFor(m, pl));
    }
  });
  ws.on('close', () => {
    if (ws.userId && onlineUsers.get(ws.userId) === ws) onlineUsers.delete(ws.userId);
    dequeueUser(ws.userId);
    if (ws.matchId && ws.playerId) {
      const m = matches.get(ws.matchId);
      const pl = m && m.players.get(ws.playerId);
      if (pl) { pl.connected = false; pl.ws = null; pl.lastAt = Date.now(); }
    }
    if (ws.userId) {
      const code = userParty.get(ws.userId);
      if (code && parties.get(code)) {
        parties.get(code).members.delete(ws.userId);
        userParty.delete(ws.userId);
        if (!parties.get(code).members.size) parties.delete(code);
        else for (const mid of parties.get(code).members) wsSend(onlineUsers.get(mid), { t: 'party', code, members: Array.from(parties.get(code).members), leaderId: parties.get(code).leaderId });
      }
    }
  });
});

httpServer.listen(PORT, '0.0.0.0', () => {
  console.log('[ARENA] Server listening on http://0.0.0.0:' + PORT + '  (WS: /ws)');
  console.log('[ARENA] DB: ' + DB_PATH);
});
