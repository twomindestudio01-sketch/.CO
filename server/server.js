'use strict';
/* ============================================================
   ARENA — Dedicated Game Server (v0.2, audit-fixed)
   ------------------------------------------------------------
   - DB adapter (db.js): SQLite dev / PostgreSQL production.
   - Auth: scrypt passwords, password policy (8+ chars,
     letter+digit), HMAC access tokens (24h) with token-version
     revocation + rotating refresh tokens.
   - Social: friend requests (send/accept/decline/remove),
     online presence, blocks, party invites + ready status,
     lobby/party chat (blocked users filtered server-side).
   - Progression: server-side daily/weekly missions (progress
     from real match events only), reward claims, achievements.
   - Multiplayer: party-aware matchmaking, authoritative
     8-player matches, heartbeat, reconnect snapshots.
   Protocol is JSON-over-WebSocket (browser + Android + any
   future Unity WebSocket client share this server).
============================================================ */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const db = require('./db');

const PORT = parseInt(process.env.PORT || '9000', 10);
const SECRET = process.env.ARENA_SECRET || 'dev-only-secret-change-in-production';
if (!process.env.ARENA_SECRET) console.warn('[ARENA] WARNING: ARENA_SECRET not set — using dev default secret. Set it in production!');
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '*').split(',').map(s => s.trim()).filter(Boolean);

const WORLD = 4200;
const MAX_PLAYERS = 8;
const TICK_MS = 100;
const BOTFILL_GRACE_MS = 3000;
const MAX_SPEED = 560;
const DISCONNECT_GRACE_MS = 10000;
const ACCESS_TTL_MS = 24 * 3600 * 1000;
const REFRESH_TTL_MS = 30 * 24 * 3600 * 1000;

/* Mirror of client GUNS — server validates from ITS table. */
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
const DAILY_POOL = [
  { type: 'play',   text: '{n} Matches khelo',        target: 3,   reward: 50 },
  { type: 'kills',  text: '{n} Kills karo',           target: 5,   reward: 80 },
  { type: 'dmg',    text: '{n} Damage do',            target: 300, reward: 80 },
  { type: 'win',    text: '{n} Match jeeto (BOOYAH)', target: 1,   reward: 150 },
  { type: 'loot',   text: '{n} Nayi guns loot karo',  target: 2,   reward: 60 },
  { type: 'place3', text: 'Top 10 me aao {n} baar',   target: 2,   reward: 100 },
];
const ACHIEVEMENTS = [
  { id: 'first-match', name: 'Pehla Match', desc: '1 match khelo', test: p => p.stats.matches >= 1 },
  { id: 'first-win',   name: 'Pehli BOOYAH', desc: '1 match jeeto', test: p => p.stats.wins >= 1 },
  { id: 'kills-100',   name: 'Centurion', desc: '100 kills karo', test: p => p.stats.kills >= 100 },
  { id: 'dmg-5000',    name: 'Heavy Hitter', desc: '5000 damage karo', test: p => p.stats.dmg >= 5000 },
  { id: 'top10',       name: 'Top 10 Club', desc: 'Top 10 me aao', test: p => p.stats.best > 0 && p.stats.best <= 10 },
  { id: 'rich-1000',   name: 'Gold Rush', desc: '1000 gold rakho', test: p => p.gold >= 1000 },
];

/* ---------------- helpers ---------------- */
function seededPick(pool, count, seedStr) {
  let seed = 7;
  for (let i = 0; i < seedStr.length; i++) seed = (seed * 31 + seedStr.charCodeAt(i)) >>> 0;
  const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
  const arr = pool.slice(), out = [];
  while (out.length < count && arr.length) out.push(arr.splice((rnd() * arr.length) | 0, 1)[0]);
  return out;
}
function todayKey() { return new Date().toISOString().slice(0, 10); }
function weekKey() {
  const d = new Date();
  const onejan = new Date(d.getFullYear(), 0, 1);
  const wk = Math.ceil((((d - onejan) / 86400000) + onejan.getDay() + 1) / 7);
  return d.getFullYear() + '-W' + wk;
}
async function ensureMissions(uid) {
  const dk = todayKey(), wk = weekKey();
  let daily = await db.getMissions(uid, 'daily', dk);
  if (!daily.length) {
    await db.insertMissions(uid, 'daily', dk, seededPick(DAILY_POOL, 3, dk).map(m => ({ type: m.type, target: m.target, reward: m.reward })));
    daily = await db.getMissions(uid, 'daily', dk);
  }
  let weekly = await db.getMissions(uid, 'weekly', wk);
  if (!weekly.length) {
    await db.insertMissions(uid, 'weekly', wk, seededPick(DAILY_POOL, 2, 'wk' + wk).map(m => ({ type: m.type, target: m.target * 3, reward: m.reward * 2 })));
    weekly = await db.getMissions(uid, 'weekly', wk);
  }
  const poolText = t => (DAILY_POOL.find(m => m.type === t) || {}).text || t;
  const fmt = items => items.map(m => ({ id: m.id, type: m.type, text: poolText(m.type).replace('{n}', m.target), target: m.target, reward: m.reward, progress: m.progress, claimed: m.claimed, done: m.progress >= m.target && !m.claimed }));
  return { daily: { key: dk, items: fmt(daily) }, weekly: { key: wk, items: fmt(weekly) } };
}

/* ---------------- auth ---------------- */
function hashPw(pw, salt) { return crypto.scryptSync(String(pw), salt, 64).toString('hex'); }
function sha256(s) { return crypto.createHash('sha256').update(String(s)).digest('hex'); }
async function makeToken(uid) {
  const tv = await db.getTokenVersion(uid);
  const payload = Buffer.from(JSON.stringify({ uid, tv, exp: Date.now() + ACCESS_TTL_MS })).toString('base64url');
  const sig = crypto.createHmac('sha256', SECRET).update(payload).digest('base64url');
  return payload + '.' + sig;
}
async function verifyToken(token) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const expect = crypto.createHmac('sha256', SECRET).update(parts[0]).digest('base64url');
  const a = Buffer.from(parts[1]), b = Buffer.from(expect);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const p = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
    if (!p.exp || p.exp < Date.now() || !p.uid) return null;
    const tv = await db.getTokenVersion(p.uid);
    if (tv < 0 || tv !== p.tv) return null;
    return p.uid;
  } catch (e) { return null; }
}
async function issueTokenPair(uid) {
  const token = await makeToken(uid);
  const refreshToken = crypto.randomBytes(32).toString('hex');
  await db.storeRefresh(uid, sha256(refreshToken), Date.now() + REFRESH_TTL_MS);
  return { token, refreshToken };
}
const rateMap = new Map();
function rateLimited(key, max, windowMs) {
  const now = Date.now();
  const arr = (rateMap.get(key) || []).filter(t => now - t < windowMs);
  arr.push(now); rateMap.set(key, arr);
  return arr.length > max;
}

/* ---------------- HTTP ---------------- */
function corsOrigin(req) {
  const o = req.headers.origin || '';
  if (ALLOWED_ORIGINS.includes('*')) return '*';
  return (o && ALLOWED_ORIGINS.includes(o)) ? o : ALLOWED_ORIGINS[0];
}
function sendJson(req, res, code, obj) {
  const origin = corsOrigin(req);
  res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.writeHead(code, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(obj));
  if (res._log) console.log('[ARENA] ' + req.method + ' ' + res._log.path + ' -> ' + code + ' (' + (Date.now() - res._log.t0) + 'ms)');
}
function readBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', c => { data += c; if (data.length > 65536) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(data || '{}')); } catch (e) { resolve({}); } });
  });
}
async function authUserId(req) {
  const h = req.headers.authorization || '';
  if (h.startsWith('Bearer ')) return verifyToken(h.slice(7));
  return null;
}
const clampInt = (v, lo, hi, dflt) => {
  const n = parseInt(v, 10);
  if (!Number.isFinite(n)) return dflt;
  return Math.max(lo, Math.min(hi, n));
};
function validPassword(pw) {
  return typeof pw === 'string' && pw.length >= 8 && /[A-Za-z]/.test(pw) && /\d/.test(pw);
}

const httpServer = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;
  res._log = { path: p, t0: Date.now() };
  if (req.method === 'OPTIONS') {
    res.setHeader('Access-Control-Allow-Origin', corsOrigin(req));
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.writeHead(204); return res.end();
  }
  try {
    if (p.startsWith('/api/') && rateLimited('api:' + req.socket.remoteAddress, 300, 60000)) {
      return sendJson(req, res, 429, { error: 'Too many requests — thodi der baad try karo' });
    }
    if (p === '/api/health' && req.method === 'GET') {
      return sendJson(req, res, 200, { ok: true, version: '0.2.0', db: db.MODE, online: onlineUsers.size, matches: matches.size, queued: queue.length });
    }
    if (p === '/api/register' && req.method === 'POST') {
      if (rateLimited('reg:' + req.socket.remoteAddress, 30, 60000)) return sendJson(req, res, 429, { error: 'Too many attempts — thodi der baad try karo' });
      const b = await readBody(req);
      const username = String(b.username || '').trim();
      const password = String(b.password || '');
      if (!/^[A-Za-z0-9_]{3,16}$/.test(username)) return sendJson(req, res, 400, { error: 'Username 3-16 characters (letters, numbers, _) hona chahiye' });
      if (!validPassword(password)) return sendJson(req, res, 400, { error: 'Password kam az kam 8 characters ka ho, 1 letter + 1 number lazmi' });
      if (await db.findUserByName(username)) return sendJson(req, res, 409, { error: 'Yeh username pehle se hai — login karo ya dusra naam rakho' });
      const salt = crypto.randomBytes(16).toString('hex');
      let uid;
      try { uid = await db.createUser(username, hashPw(password, salt), salt); }
      catch (e) { if (e.code === 'DUPUSER') return sendJson(req, res, 409, { error: 'Yeh username pehle se hai' }); throw e; }
      await db.createProfile(uid, username, db.DEFAULT_OUTFIT);
      const pair = await issueTokenPair(uid);
      return sendJson(req, res, 201, { token: pair.token, refreshToken: pair.refreshToken, profile: await db.getProfile(uid) });
    }
    if (p === '/api/login' && req.method === 'POST') {
      if (rateLimited('log:' + req.socket.remoteAddress, 15, 60000)) return sendJson(req, res, 429, { error: 'Too many attempts — thodi der baad try karo' });
      const b = await readBody(req);
      const u = await db.findUserByName(String(b.username || '').trim());
      if (!u || hashPw(String(b.password || ''), u.salt) !== u.pass_hash) return sendJson(req, res, 401, { error: 'Ghalat username ya password' });
      const pair = await issueTokenPair(u.id);
      return sendJson(req, res, 200, { token: pair.token, refreshToken: pair.refreshToken, profile: await db.getProfile(u.id) });
    }
    if (p === '/api/refresh' && req.method === 'POST') {
      const b = await readBody(req);
      const hash = sha256(String(b.refreshToken || ''));
      const row = await db.findRefresh(hash);
      const exp = row ? Number(row.expires_at && row.expires_at.getTime ? row.expires_at.getTime() : row.expires_at) : 0;
      if (!row || row.revoked || !exp || exp < Date.now()) return sendJson(req, res, 401, { error: 'Refresh token invalid — dobara login karo' });
      await db.revokeRefresh(hash);
      const pair = await issueTokenPair(row.user_id);
      return sendJson(req, res, 200, { token: pair.token, refreshToken: pair.refreshToken, profile: await db.getProfile(row.user_id) });
    }
    if (p === '/api/logout' && req.method === 'POST') {
      const b = await readBody(req);
      let uid = await authUserId(req);
      if (!uid && b.refreshToken) {
        const row = await db.findRefresh(sha256(String(b.refreshToken)));
        if (row) uid = row.user_id;
      }
      if (!uid) return sendJson(req, res, 401, { error: 'Login required' });
      await db.bumpTokenVersion(uid);   /* invalidates all access + refresh tokens */
      return sendJson(req, res, 200, { ok: true });
    }
    if (p === '/api/profile' && req.method === 'GET') {
      const uid = await authUserId(req);
      if (!uid) return sendJson(req, res, 401, { error: 'Login required' });
      return sendJson(req, res, 200, { profile: await db.getProfile(uid) });
    }
    if (p === '/api/profile' && req.method === 'POST') {
      const uid = await authUserId(req);
      if (!uid) return sendJson(req, res, 401, { error: 'Login required' });
      const b = await readBody(req);
      const prof = await db.getProfile(uid);
      const f = {};
      if (typeof b.name === 'string' && b.name.trim()) f.name = b.name.trim().slice(0, 16);
      if (b.outfit && typeof b.outfit === 'object') {
        const o = Object.assign({}, db.DEFAULT_OUTFIT);
        o.shirt = clampInt(b.outfit.shirt, 0, 15, o.shirt);
        o.pants = clampInt(b.outfit.pants, 0, 15, o.pants);
        o.skin = clampInt(b.outfit.skin, 0, 7, o.skin);
        o.hairC = clampInt(b.outfit.hairC, 0, 15, o.hairC);
        o.hairS = clampInt(b.outfit.hairS, 0, 15, o.hairS);
        o.shoes = clampInt(b.outfit.shoes, 0, 15, o.shoes);
        o.backpack = clampInt(b.outfit.backpack, 0, 15, o.backpack);
        f.outfit = o;
      }
      if (typeof b.activePreset === 'string' && (prof.ownedPresets.includes(b.activePreset) || b.activePreset === 'default')) f.activePreset = b.activePreset;
      if (typeof b.gunSkin === 'string' && (prof.ownedSkins.includes(b.gunSkin) || b.gunSkin === 'default')) f.gunSkin = b.gunSkin;
      if (b.startGun !== undefined) f.startGun = clampInt(b.startGun, 0, 7, prof.startGun);
      if (b.view === 'top' || b.view === 'front') f.view = b.view;
      if (['low', 'med', 'high'].includes(b.graphics)) f.graphics = b.graphics;
      if (typeof b.sound === 'boolean') f.sound = b.sound;
      if (typeof b.sens === 'number') f.sens = Math.max(0.4, Math.min(2.2, b.sens));
      /* xp/gold/diamonds/owned: NEVER accepted from client. */
      await db.updateProfile(uid, f);
      return sendJson(req, res, 200, { profile: await db.getProfile(uid) });
    }
    if (p === '/api/shop/buy' && req.method === 'POST') {
      const uid = await authUserId(req);
      if (!uid) return sendJson(req, res, 401, { error: 'Login required' });
      const b = await readBody(req);
      const isPreset = b.type === 'preset';
      const item = (isPreset ? SHOP_PRESETS : SHOP_SKINS)[String(b.id || '')];
      if (!item) return sendJson(req, res, 400, { error: 'Item nahi mila' });
      const r = await db.buyItem(uid, isPreset ? 'preset' : 'gun_skin', String(b.id), item.price, item.currency);
      if (!r.ok) return sendJson(req, res, /kam hai/.test(r.error) ? 402 : 409, { error: r.error });
      return sendJson(req, res, 200, { profile: await db.getProfile(uid) });
    }
    if (p === '/api/leaderboard' && req.method === 'GET') {
      const lim = clampInt(url.searchParams.get('limit'), 1, 100, 50);
      return sendJson(req, res, 200, { leaderboard: await db.leaderboard(lim) });
    }
    if (p === '/api/missions' && req.method === 'GET') {
      const uid = await authUserId(req);
      if (!uid) return sendJson(req, res, 401, { error: 'Login required' });
      return sendJson(req, res, 200, { missions: await ensureMissions(uid) });
    }
    if (p === '/api/missions/claim' && req.method === 'POST') {
      const uid = await authUserId(req);
      if (!uid) return sendJson(req, res, 401, { error: 'Login required' });
      const b = await readBody(req);
      const r = await db.claimMission(uid, String(b.missionId || ''));
      if (!r.ok) return sendJson(req, res, 400, { error: r.error });
      return sendJson(req, res, 200, { ok: true, reward: r.reward, profile: await db.getProfile(uid) });
    }
    if (p === '/api/achievements' && req.method === 'GET') {
      const uid = await authUserId(req);
      if (!uid) return sendJson(req, res, 401, { error: 'Login required' });
      const prof = await db.getProfile(uid);
      return sendJson(req, res, 200, { achievements: ACHIEVEMENTS.map(a => ({ id: a.id, name: a.name, desc: a.desc, unlocked: !!a.test(prof) })) });
    }
    if (p === '/api/friends' && req.method === 'GET') {
      const uid = await authUserId(req);
      if (!uid) return sendJson(req, res, 401, { error: 'Login required' });
      const rows = await db.listFriends(uid);
      return sendJson(req, res, 200, { friends: rows.map(r => ({ userId: r.fid, username: r.username, online: onlineUsers.has(Number(r.fid)) })) });
    }
    if (p === '/api/friends/request' && req.method === 'POST') {
      const uid = await authUserId(req);
      if (!uid) return sendJson(req, res, 401, { error: 'Login required' });
      const b = await readBody(req);
      const target = await db.findUserByName(String(b.username || '').trim());
      if (!target) return sendJson(req, res, 404, { error: 'User nahi mila' });
      if (target.id === uid) return sendJson(req, res, 400, { error: 'Khud ko friend nahi bana sakte' });
      if (await db.isBlockedEither(uid, target.id)) return sendJson(req, res, 403, { error: 'Is user ke sath blocked hai' });
      const r = await db.sendFriendRequest(uid, target.id);
      if (!r.ok) return sendJson(req, res, 409, { error: r.error });
      const tws = onlineUsers.get(Number(target.id));
      if (tws) wsSend(tws, { t: 'friendRequest', fromUsername: (await db.findUserById(uid)).username });
      return sendJson(req, res, 200, { ok: true });
    }
    if (p === '/api/friends/requests' && req.method === 'GET') {
      const uid = await authUserId(req);
      if (!uid) return sendJson(req, res, 401, { error: 'Login required' });
      const rows = await db.listFriendRequests(uid);
      return sendJson(req, res, 200, { requests: rows.map(r => ({ id: r.id, fromUserId: r.fid, fromUsername: r.username })) });
    }
    if (p === '/api/friends/respond' && req.method === 'POST') {
      const uid = await authUserId(req);
      if (!uid) return sendJson(req, res, 401, { error: 'Login required' });
      const b = await readBody(req);
      const r = await db.respondFriendRequest(b.id, uid, !!b.accept);
      if (!r.ok) return sendJson(req, res, 404, { error: r.error });
      return sendJson(req, res, 200, { ok: true });
    }
    if (p === '/api/friends/remove' && req.method === 'POST') {
      const uid = await authUserId(req);
      if (!uid) return sendJson(req, res, 401, { error: 'Login required' });
      const b = await readBody(req);
      const target = await db.findUserByName(String(b.username || '').trim());
      if (target) { await db.removeFriend(uid, target.id); await db.removeFriend(target.id, uid); }
      return sendJson(req, res, 200, { ok: true });
    }
    if (p === '/api/block' && req.method === 'POST') {
      const uid = await authUserId(req);
      if (!uid) return sendJson(req, res, 401, { error: 'Login required' });
      const b = await readBody(req);
      const target = await db.findUserByName(String(b.username || '').trim());
      if (!target) return sendJson(req, res, 404, { error: 'User nahi mila' });
      await db.blockUser(uid, target.id);
      await db.removeFriend(uid, target.id); await db.removeFriend(target.id, uid);
      return sendJson(req, res, 200, { ok: true });
    }
    if (p === '/api/unblock' && req.method === 'POST') {
      const uid = await authUserId(req);
      if (!uid) return sendJson(req, res, 401, { error: 'Login required' });
      const b = await readBody(req);
      const target = await db.findUserByName(String(b.username || '').trim());
      if (target) await db.unblockUser(uid, target.id);
      return sendJson(req, res, 200, { ok: true });
    }
    if (p === '/api/report' && req.method === 'POST') {
      const uid = await authUserId(req);
      if (!uid) return sendJson(req, res, 401, { error: 'Login required' });
      const b = await readBody(req);
      await db.addReport(uid, String(b.targetUsername || '?').slice(0, 32), String(b.reason || '').slice(0, 500));
      return sendJson(req, res, 200, { ok: true });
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
    return sendJson(req, res, 404, { error: 'Route nahi mila' });
  } catch (err) {
    console.error('[ARENA] HTTP error:', err);
    return sendJson(req, res, 500, { error: 'Server error' });
  }
});

/* ---------------- MULTIPLAYER (WebSocket) ---------------- */
const onlineUsers = new Map();       // userId -> ws
const queue = [];                    // {userId, ws, botFill, at}
const matches = new Map();           // matchId -> match
const parties = new Map();           // code -> {code, uuid, leaderId, members:Set, ready:{}}
const userParty = new Map();         // userId -> code
const chatAt = new Map();            // userId -> last chat ts

function wsSend(ws, obj) { try { if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj)); } catch (e) {} }
function broadcastMatch(m, obj, exceptId) {
  for (const pl of m.players.values()) {
    if (pl.isBot || !pl.ws || pl.id === exceptId) continue;
    wsSend(pl.ws, obj);
  }
}
function partyMembersOf(userId) {
  const code = userParty.get(userId);
  if (!code) return [userId];
  const party = parties.get(code);
  return party ? Array.from(party.members) : [userId];
}
function broadcastParty(party) {
  const msg = { t: 'party', code: party.code, members: Array.from(party.members), leaderId: party.leaderId, ready: party.ready };
  for (const mid of party.members) wsSend(onlineUsers.get(mid), msg);
}
function enqueue(userId, ws, botFill) {
  if (queue.some(q => q.userId === userId)) return;
  queue.push({ userId, ws, botFill: !!botFill, at: Date.now() });
}
function dequeueUser(userId) {
  const i = queue.findIndex(q => q.userId === userId);
  if (i >= 0) queue.splice(i, 1);
}
/* Party-aware group builder: keeps parties together. */
function takeGroup(max) {
  const group = [], taken = new Set();
  let i = 0;
  while (i < queue.length && group.length < max) {
    const q = queue[i++];
    if (taken.has(q.userId)) continue;
    const members = partyMembersOf(q.userId).filter(m => !taken.has(m) && queue.some(x => x.userId === m));
    if (group.length + members.length <= max) {
      for (const m of members) { taken.add(m); group.push(queue.find(x => x.userId === m)); }
    } else if (members.length === 1) {
      taken.add(q.userId); group.push(q);
    }
    /* else: this party doesn't fit — leave queued for next match */
  }
  for (const g of group) { const ix = queue.indexOf(g); if (ix >= 0) queue.splice(ix, 1); }
  return group;
}
function startMatch(humans) {
  const matchId = crypto.randomUUID();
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
    const s = spawnFor();
    players.set('u' + h.userId, {
      id: 'u' + h.userId, userId: h.userId, name: h.name || ('P' + h.userId), isBot: false,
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
    id: matchId, players, done: false, finalizing: false, startedAt: Date.now(), lastHumanAt: Date.now(),
    zone: { x: cx, y: cy, r: WORLD * 0.62, phase: 0, mode: 'wait', timer: 20, dps: 3, fromR: WORLD * 0.62, toR: WORLD * 0.62, fx: cx, fy: cy, tx: cx, ty: cy },
  };
  matches.set(matchId, m);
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
  victim.place = aliveList(m).length;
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
async function finalizeMatch(m) {
  if (m.done || m.finalizing) return;
  m.finalizing = true; m.done = true;
  const alive = aliveList(m).sort((a, b) => {
    const da = Math.hypot(a.x - m.zone.x, a.y - m.zone.y), db2 = Math.hypot(b.x - m.zone.x, b.y - m.zone.y);
    return (b.hp - a.hp) || (da - db2);
  });
  let place = alive.length;
  for (const p of alive) { p.place = place--; }
  const winner = alive.find(p => p.place === 1);
  const results = [], missionEvents = [];
  for (const p of m.players.values()) {
    let xpGain = 0, goldGain = 0;
    if (!p.isBot && p.userId) {
      xpGain = Math.max(40, Math.round(320 - p.place * 14)) + p.kills * 10 + Math.round(p.dmg / 10);
      goldGain = Math.max(20, Math.round(170 - p.place * 6)) + p.kills * 8;
    }
    results.push({ id: p.id, userId: p.userId, name: p.name, isBot: p.isBot, place: p.place, kills: p.kills, dmg: Math.round(p.dmg), xp: xpGain, gold: goldGain });
    if (!p.isBot && p.userId) {
      missionEvents.push({ userId: p.userId, type: 'play', amt: 1 });
      if (p.kills) missionEvents.push({ userId: p.userId, type: 'kills', amt: p.kills });
      if (p.dmg >= 1) missionEvents.push({ userId: p.userId, type: 'dmg', amt: Math.round(p.dmg) });
      if (p.place === 1) missionEvents.push({ userId: p.userId, type: 'win', amt: 1 });
      if (p.place <= 10) missionEvents.push({ userId: p.userId, type: 'place3', amt: 1 });
    }
  }
  results.sort((a, b) => a.place - b.place);
  for (const p of m.players.values()) {
    if (!p.isBot && p.userId) { try { await ensureMissions(p.userId); } catch (e) {} }
  }
  try {
    await db.applyMatch({
      id: m.id, mode: 'online', mapLevel: 0, startedAt: m.startedAt, endedAt: Date.now(),
      winnerUserId: winner && !winner.isBot ? winner.userId : null,
      results, dailyKey: todayKey(), weeklyKey: weekKey(), missionEvents,
    });
  } catch (e) { console.error('[ARENA] applyMatch failed:', e); }
  broadcastMatch(m, { t: 'matchEnd', matchId: m.id, results: results.map(r => ({ id: r.id, name: r.name, isBot: r.isBot, place: r.place, kills: r.kills, dmg: r.dmg, xp: r.xp, gold: r.gold })) });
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
  for (const p of m.players.values()) {
    if (!p.alive) continue;
    const d = Math.hypot(p.x - z.x, p.y - z.y);
    if (d > z.r) applyDamage(m, p, z.dps * dt, null);
  }
  broadcastMatch(m, {
    t: 'state', zone: { x: z.x, y: z.y, r: z.r },
    players: Array.from(m.players.values()).map(q => ({
      id: q.id, x: Math.round(q.x), y: Math.round(q.y), angle: +q.angle.toFixed(3),
      hp: Math.max(0, Math.round(q.hp)), alive: q.alive, crouch: !!q.crouch, weapon: q.weapon,
    })),
  });
  const alive = aliveList(m);
  const humansAlive = alive.filter(p => !p.isBot).length;
  const anyHumanRecent = Array.from(m.players.values()).some(p => !p.isBot && now - p.lastAt < DISCONNECT_GRACE_MS);
  if (alive.length <= 1 || (humansAlive === 0 && m.players.size > 0) || (!anyHumanRecent && Date.now() - m.startedAt > 30000)) {
    finalizeMatch(m).catch(e => console.error('[ARENA] finalize failed:', e));
  }
}
setInterval(() => {
  const now = Date.now();
  for (const m of matches.values()) tickMatch(m, now);
  if (queue.length >= MAX_PLAYERS) {
    const group = takeGroup(MAX_PLAYERS);
    if (group.length >= 2) startMatch(group.map(q => ({ userId: q.userId, ws: q.ws, name: q.name })));
    else if (group.length === 1) { startMatch(group.map(q => ({ userId: q.userId, ws: q.ws, name: q.name }))); }
  } else if (queue.length > 0 && queue[0].botFill && now - queue[0].at > BOTFILL_GRACE_MS) {
    const group = takeGroup(Math.min(MAX_PLAYERS, queue.length));
    if (group.length) startMatch(group.map(q => ({ userId: q.userId, ws: q.ws, name: q.name })));
  }
}, 500);

const wss = new WebSocketServer({ noServer: true, maxPayload: 16384 });
httpServer.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname !== '/ws') { socket.destroy(); return; }
  if (process.env.REQUIRE_WS_ORIGIN === '1') {
    const o = req.headers.origin || '';
    if (o && !ALLOWED_ORIGINS.includes(o) && !ALLOWED_ORIGINS.includes('*')) { socket.destroy(); return; }
  }
  wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, req));
});
/* heartbeat: terminate dead sockets (no pong) */
setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.isAlive === false) { try { ws.terminate(); } catch (e) {} continue; }
    ws.isAlive = false;
    try { ws.ping(); } catch (e) {}
  }
}, 15000);

async function handleWsMessage(ws, msg) {
  const now = Date.now();
  if (msg.t === 'auth') {
    const uid = await verifyToken(msg.token);
    if (!uid || !(await db.findUserById(uid))) return wsSend(ws, { t: 'error', message: 'Invalid token — dobara login karo' });
    const old = onlineUsers.get(uid);
    if (old && old !== ws) { try { old.close(); } catch (e) {} }
    ws.userId = uid; ws.isAlive = true;
    onlineUsers.set(uid, ws);
    wsSend(ws, { t: 'welcome', userId: uid, profile: await db.getProfile(uid) });
    return;
  }
  if (!ws.userId) return wsSend(ws, { t: 'error', message: 'Pehle auth karo' });
  if (msg.t === 'ping') return wsSend(ws, { t: 'pong', ts: msg.ts || 0 });
  if (msg.t === 'chat') {
    const text = String(msg.text || '').trim().slice(0, 200);
    if (!text) return;
    if (now - (chatAt.get(ws.userId) || 0) < 700) return;
    chatAt.set(ws.userId, now);
    const me = await db.findUserById(ws.userId);
    const from = me ? me.username : '?';
    const channel = msg.channel === 'party' ? 'party' : 'lobby';
    const recipients = channel === 'party'
      ? partyMembersOf(ws.userId).filter(id => id !== ws.userId)
      : Array.from(onlineUsers.keys()).filter(id => id !== ws.userId);
    for (const rid of recipients) {
      const rws = onlineUsers.get(rid);
      if (!rws) continue;
      if (await db.isBlockedEither(ws.userId, rid)) continue;
      wsSend(rws, { t: 'chat', from, fromId: ws.userId, channel, text });
    }
    return;
  }
  if (msg.t === 'queue') {
    const members = partyMembersOf(ws.userId);
    for (const mid of members) {
      const mws = onlineUsers.get(mid);
      if (mws && !queue.some(q => q.userId === mid)) {
        enqueue(mid, mws, msg.botFill);
        const entry = queue.find(q => q.userId === mid);
        db.findUserById(mid).then(u => { if (entry) entry.name = u ? u.username : '?'; }).catch(() => {});
      }
    }
    wsSend(ws, { t: 'queued', position: queue.findIndex(q => q.userId === ws.userId) + 1, botFill: !!msg.botFill });
    return;
  }
  if (msg.t === 'cancelQueue') { dequeueUser(ws.userId); return wsSend(ws, { t: 'queueCancelled' }); }
  if (msg.t === 'partyCreate') {
    leaveParty(ws.userId, false);
    let code;
    do { code = crypto.randomBytes(2).toString('hex').toUpperCase(); } while (parties.has(code));
    const party = { code, uuid: crypto.randomUUID(), leaderId: ws.userId, members: new Set([ws.userId]), ready: {} };
    parties.set(code, party);
    userParty.set(ws.userId, code);
    await db.partyRowCreate(party.uuid, code, ws.userId);
    await db.partyMemberAdd(party.uuid, ws.userId);
    broadcastParty(party);
    return;
  }
  if (msg.t === 'partyJoin') {
    const code = String(msg.code || '').toUpperCase();
    const party = parties.get(code);
    if (!party) return wsSend(ws, { t: 'error', message: 'Party code ghalat hai' });
    if (party.members.size >= 4) return wsSend(ws, { t: 'error', message: 'Party full hai (max 4)' });
    leaveParty(ws.userId, false);
    party.members.add(ws.userId);
    userParty.set(ws.userId, code);
    await db.partyMemberAdd(party.uuid, ws.userId);
    broadcastParty(party);
    return;
  }
  if (msg.t === 'partyInvite') {
    const target = await db.findUserByName(String(msg.username || '').trim());
    if (!target) return wsSend(ws, { t: 'error', message: 'User nahi mila' });
    if (await db.isBlockedEither(ws.userId, target.id)) return wsSend(ws, { t: 'error', message: 'Blocked user ko invite nahi kar sakte' });
    let code = userParty.get(ws.userId);
    if (!code || !parties.get(code)) {
      code = crypto.randomBytes(2).toString('hex').toUpperCase();
      const party = { code, uuid: crypto.randomUUID(), leaderId: ws.userId, members: new Set([ws.userId]), ready: {} };
      parties.set(code, party); userParty.set(ws.userId, code);
      await db.partyRowCreate(party.uuid, code, ws.userId);
      await db.partyMemberAdd(party.uuid, ws.userId);
      broadcastParty(party);
    }
    const me = await db.findUserById(ws.userId);
    const tws = onlineUsers.get(Number(target.id));
    if (tws) wsSend(tws, { t: 'partyInvite', fromUserId: ws.userId, from: me ? me.username : '?', code });
    else wsSend(ws, { t: 'error', message: 'User offline hai' });
    return;
  }
  if (msg.t === 'partyReady') {
    const code = userParty.get(ws.userId);
    const party = code && parties.get(code);
    if (party) { party.ready[ws.userId] = !!msg.ready; broadcastParty(party); }
    return;
  }
  if (msg.t === 'partyLeave') { leaveParty(ws.userId, true); return wsSend(ws, { t: 'partyLeft' }); }
  if (msg.t === 'state') {
    const m = matches.get(ws.matchId);
    if (!m || m.done) return;
    const pl = m.players.get(ws.playerId);
    if (!pl || !pl.alive) return;
    const x = +msg.x, y = +msg.y;
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    const dt = Math.max(0.05, (now - pl.lastAt) / 1000);
    const dist = Math.hypot(x - pl.x, y - pl.y);
    if (dist / dt > MAX_SPEED) return;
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
    if (now - shooter.lastShotAt < wep.rate * 0.75) return;
    const dist = Math.hypot(target.x - shooter.x, target.y - shooter.y);
    if (dist > wep.range * 1.15 + 60) return;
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
}
function leaveParty(userId, notify) {
  const code = userParty.get(userId);
  if (!code) return;
  const party = parties.get(code);
  userParty.delete(userId);
  if (!party) return;
  party.members.delete(userId);
  delete party.ready[userId];
  db.partyMemberRemove(party.uuid, userId).catch(() => {});
  if (!party.members.size) {
    parties.delete(code);
    db.partyRowDelete(party.uuid).catch(() => {});
  } else {
    if (party.leaderId === userId) party.leaderId = Array.from(party.members)[0];
    if (notify) broadcastParty(party);
  }
}
wss.on('connection', ws => {
  ws.userId = null; ws.matchId = null; ws.playerId = null; ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  ws.on('message', raw => {
    let msg;
    try { msg = JSON.parse(raw); } catch (e) { return; }
    /* Serialize per-connection handling: auth must complete before queue/state etc., even with a slow DB. */
    ws._chain = (ws._chain || Promise.resolve()).then(() => handleWsMessage(ws, msg)).catch(e => console.error('[ARENA] WS error:', e));
  });
  ws.on('close', () => {
    if (ws.userId && onlineUsers.get(ws.userId) === ws) onlineUsers.delete(ws.userId);
    dequeueUser(ws.userId);
    if (ws.matchId && ws.playerId) {
      const m = matches.get(ws.matchId);
      const pl = m && m.players.get(ws.playerId);
      if (pl) { pl.connected = false; pl.ws = null; pl.lastAt = Date.now(); }
    }
    if (ws.userId) leaveParty(ws.userId, true);
  });
});

(async () => {
  await db.init();
  httpServer.listen(PORT, '0.0.0.0', () => {
    console.log('[ARENA] Server listening on http://0.0.0.0:' + PORT + '  (WS: /ws)  DB=' + db.MODE);
  });
})().catch(e => { console.error('[ARENA] startup failed:', e); process.exit(1); });
