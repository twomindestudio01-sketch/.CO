'use strict';
/* ============================================================
   ARENA database adapter.
   - Dev:  SQLite file (node:sqlite built-in). Auto-created.
   - Prod: PostgreSQL via DATABASE_URL env (pg Pool).
           On first connect, if `users` table is missing the
           server applies migrations/001_init.sql automatically
           (dev convenience; in production apply it yourself
           and this becomes a no-op check).
   All repository functions return the SAME assembled profile
   shape regardless of engine, so server.js is engine-agnostic.
   Transactions: applyMatch / buyItem / claimMission are atomic.
============================================================ */
const fs = require('fs');
const path = require('path');

const MODE = process.env.DATABASE_URL ? 'postgres' : 'sqlite';
const DEFAULT_OUTFIT = { shirt: 0, pants: 2, skin: 1, hairC: 0, hairS: 0, shoes: 0, backpack: 2 };
const DEFAULT_SETTINGS = { view: 'top', graphics: 'med', sound: true, sens: 1, startGun: 0 };
const num = (v, d) => { const n = Number(v); return Number.isFinite(n) ? n : (d || 0); };
const dedupe = arr => Array.from(new Set(arr));

let liteDb = null, pgPool = null;
const stmtCache = new Map();

/* ---------------- SQLite executor ---------------- */
function litePrep(sql) {
  if (!stmtCache.has(sql)) stmtCache.set(sql, liteDb.prepare(sql));
  return stmtCache.get(sql);
}
const liteExec = {
  q: async (sql, p) => litePrep(sql).get(...(p || [])) || null,
  qa: async (sql, p) => litePrep(sql).all(...(p || [])),
  run: async (sql, p) => litePrep(sql).run(...(p || [])),
};
async function liteTx(fn) {
  liteDb.exec('BEGIN IMMEDIATE');
  try { const out = await fn(liteExec); liteDb.exec('COMMIT'); return out; }
  catch (e) { try { liteDb.exec('ROLLBACK'); } catch (_) {} throw e; }
}
function liteInit() {
  let DatabaseSync;
  try { ({ DatabaseSync } = require('node:sqlite')); }
  catch (e) { console.error('[ARENA] node:sqlite unavailable — upgrade Node (>=22.5) or set DATABASE_URL.'); process.exit(1); }
  const dbPath = process.env.ARENA_DB || path.join(__dirname, 'data', 'arena.db');
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  liteDb = new DatabaseSync(dbPath);
  liteDb.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL, pass_hash TEXT NOT NULL,
    salt TEXT NOT NULL, token_version INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS profiles (
    user_id INTEGER PRIMARY KEY REFERENCES users(id), name TEXT NOT NULL,
    xp INTEGER NOT NULL DEFAULT 0, gold INTEGER NOT NULL DEFAULT 250, diamonds INTEGER NOT NULL DEFAULT 15,
    outfit TEXT NOT NULL, active_preset TEXT NOT NULL DEFAULT 'default',
    owned_presets TEXT NOT NULL DEFAULT '["default"]', owned_skins TEXT NOT NULL DEFAULT '["default"]',
    gun_skin TEXT NOT NULL DEFAULT 'default', start_gun INTEGER NOT NULL DEFAULT 0,
    view TEXT NOT NULL DEFAULT 'top', graphics TEXT NOT NULL DEFAULT 'med',
    sound INTEGER NOT NULL DEFAULT 1, sens REAL NOT NULL DEFAULT 1,
    stats TEXT NOT NULL DEFAULT '{"matches":0,"wins":0,"kills":0,"dmg":0,"best":0}',
    updated_at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS friendships (user_id INTEGER NOT NULL, friend_id INTEGER NOT NULL,
    created_at INTEGER NOT NULL, PRIMARY KEY (user_id, friend_id));
  CREATE TABLE IF NOT EXISTS friend_requests (id INTEGER PRIMARY KEY AUTOINCREMENT,
    from_user INTEGER NOT NULL, to_user INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
    created_at INTEGER NOT NULL, UNIQUE (from_user, to_user));
  CREATE TABLE IF NOT EXISTS blocks (user_id INTEGER NOT NULL, blocked_id INTEGER NOT NULL,
    created_at INTEGER NOT NULL, PRIMARY KEY (user_id, blocked_id));
  CREATE TABLE IF NOT EXISTS match_sessions (id TEXT PRIMARY KEY, mode TEXT NOT NULL,
    map_level INTEGER NOT NULL DEFAULT 0, started_at INTEGER NOT NULL, ended_at INTEGER, winner_userid INTEGER);
  CREATE TABLE IF NOT EXISTS match_results (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL,
    user_id INTEGER, place INTEGER NOT NULL, kills INTEGER NOT NULL DEFAULT 0, dmg INTEGER NOT NULL DEFAULT 0,
    xp_gain INTEGER NOT NULL DEFAULT 0, gold_gain INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS reports (id INTEGER PRIMARY KEY AUTOINCREMENT, reporter_id INTEGER NOT NULL,
    target_username TEXT NOT NULL, reason TEXT NOT NULL, created_at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS player_missions (user_id INTEGER NOT NULL, mission_id TEXT NOT NULL,
    set_name TEXT NOT NULL, mission_type TEXT NOT NULL, progress INTEGER NOT NULL DEFAULT 0,
    target INTEGER NOT NULL, reward INTEGER NOT NULL DEFAULT 0, claimed INTEGER NOT NULL DEFAULT 0,
    period_key TEXT NOT NULL, UNIQUE (user_id, mission_id));
  CREATE TABLE IF NOT EXISTS refresh_tokens (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL,
    token_hash TEXT NOT NULL UNIQUE, expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL, revoked INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE IF NOT EXISTS parties (id TEXT PRIMARY KEY, join_code TEXT NOT NULL, leader_id INTEGER NOT NULL, created_at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS party_members (party_id TEXT NOT NULL, user_id INTEGER NOT NULL, PRIMARY KEY (party_id, user_id));
  `);
  const cols = liteDb.prepare("PRAGMA table_info(users)").all();
  if (!cols.some(c => c.name === 'token_version')) liteDb.exec('ALTER TABLE users ADD COLUMN token_version INTEGER NOT NULL DEFAULT 0');
  console.log('[ARENA] DB: sqlite ' + dbPath);
}

/* ---------------- PostgreSQL executor ---------------- */
function pgExecutor(client) {
  return {
    q: async (sql, p) => { const r = await client.query(sql, p || []); return r.rows[0] || null; },
    qa: async (sql, p) => { const r = await client.query(sql, p || []); return r.rows; },
    run: async (sql, p) => { const r = await client.query(sql, p || []); return { changes: r.rowCount }; },
  };
}
let pgExec = null;
async function pgTx(fn) {
  const client = await pgPool.connect();
  try {
    await client.query('BEGIN');
    const out = await fn(pgExecutor(client));
    await client.query('COMMIT');
    return out;
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    throw e;
  } finally { client.release(); }
}
async function pgInit() {
  const { Pool } = require('pg');
  pgPool = new Pool({ connectionString: process.env.DATABASE_URL, max: parseInt(process.env.ARENA_PG_POOL_MAX || '10', 10) });
  pgExec = pgExecutor(pgPool);
  await pgPool.query('SELECT 1');
  const t = await pgPool.query("SELECT to_regclass('public.users') AS t");
  if (!t.rows[0].t) {
    console.log('[ARENA] DB: postgres — applying migrations/001_init.sql (empty DB detected)');
    const sql = fs.readFileSync(path.join(__dirname, 'migrations', '001_init.sql'), 'utf8');
    await pgPool.query(sql);
  }
  console.log('[ARENA] DB: postgres connected');
}
async function init() { if (MODE === 'postgres') await pgInit(); else liteInit(); }
const X = () => MODE === 'postgres' ? pgExec : liteExec;
const TX = fn => MODE === 'postgres' ? pgTx(fn) : liteTx(fn);

/* ---------------- users ---------------- */
async function findUserByName(name) {
  const n = String(name || '').trim();
  if (MODE === 'postgres') return pgExec.q('SELECT * FROM users WHERE lower(username) = lower($1)', [n]);
  return liteExec.q('SELECT * FROM users WHERE lower(username) = lower(?)', [n]);
}
async function findUserById(id) {
  if (MODE === 'postgres') return pgExec.q('SELECT * FROM users WHERE id = $1', [id]);
  return liteExec.q('SELECT * FROM users WHERE id = ?', [id]);
}
async function createUser(username, hash, salt) {
  try {
    if (MODE === 'postgres') {
      const r = await pgExec.q('INSERT INTO users (username, pass_hash, salt) VALUES ($1,$2,$3) RETURNING id', [username, hash, salt]);
      return r.id;
    }
    const r = await liteExec.run('INSERT INTO users (username, pass_hash, salt, created_at) VALUES (?,?,?,?)', [username, hash, salt, Date.now()]);
    return Number(r.lastInsertRowid);
  } catch (e) {
    if (e.code === '23505' || /UNIQUE|unique/i.test(String(e.message || ''))) { const err = new Error('DUPUSER'); err.code = 'DUPUSER'; throw err; }
    throw e;
  }
}

/* ---------------- profiles ---------------- */
async function assembleProfileLite(x, uid) {
  const r = await x.q('SELECT p.*, u.username FROM profiles p JOIN users u ON u.id=p.user_id WHERE p.user_id=?', [uid]);
  if (!r) return null;
  const j = (t, d) => { try { return JSON.parse(t); } catch (e) { return d; } };
  return {
    userId: r.user_id, username: r.username, name: r.name, xp: r.xp, gold: r.gold, diamonds: r.diamonds,
    outfit: j(r.outfit, DEFAULT_OUTFIT), activePreset: r.active_preset,
    ownedPresets: dedupe(['default'].concat(j(r.owned_presets, []))),
    ownedSkins: dedupe(['default'].concat(j(r.owned_skins, []))),
    gunSkin: r.gun_skin, startGun: r.start_gun, view: r.view, graphics: r.graphics,
    sound: !!r.sound, sens: r.sens, stats: j(r.stats, { matches: 0, wins: 0, kills: 0, dmg: 0, best: 0 }),
  };
}
async function assembleProfilePg(x, uid) {
  const r = await x.q(`SELECT u.username, pp.display_name, pp.xp, pp.gold, pp.diamonds, pp.settings, c.outfit, c.preset_id
    FROM player_profiles pp JOIN users u ON u.id=pp.user_id LEFT JOIN player_characters c ON c.user_id=pp.user_id WHERE pp.user_id=$1`, [uid]);
  if (!r) return null;
  const st = await x.q('SELECT matches, wins, kills, damage, best_place FROM player_statistics WHERE user_id=$1', [uid]);
  const inv = await x.qa('SELECT item_type, item_id FROM player_inventory WHERE user_id=$1', [uid]);
  const gs = await x.q("SELECT item_id FROM player_cosmetics WHERE user_id=$1 AND kind='gun_skin' AND equipped=true ORDER BY item_id LIMIT 1", [uid]);
  const s = Object.assign({}, DEFAULT_SETTINGS, r.settings || {});
  return {
    userId: uid, username: r.username, name: r.display_name,
    xp: num(r.xp), gold: num(r.gold), diamonds: num(r.diamonds),
    outfit: Object.assign({}, DEFAULT_OUTFIT, r.outfit || {}),
    activePreset: r.preset_id || 'default',
    ownedPresets: dedupe(['default'].concat(inv.filter(i => i.item_type === 'preset').map(i => i.item_id))),
    ownedSkins: dedupe(['default'].concat(inv.filter(i => i.item_type === 'gun_skin').map(i => i.item_id))),
    gunSkin: gs ? gs.item_id : 'default',
    startGun: num(s.startGun, 0), view: s.view || 'top', graphics: s.graphics || 'med',
    sound: s.sound !== false, sens: num(s.sens, 1),
    stats: { matches: st ? num(st.matches) : 0, wins: st ? num(st.wins) : 0, kills: st ? num(st.kills) : 0, dmg: st ? num(st.damage) : 0, best: st && st.best_place != null ? num(st.best_place) : 0 },
  };
}
async function getProfile(uid) {
  return MODE === 'postgres' ? assembleProfilePg(X(), uid) : assembleProfileLite(X(), uid);
}
async function createProfile(uid, name, outfit) {
  if (MODE === 'postgres') {
    return TX(async x => {
      await x.run('INSERT INTO player_profiles (user_id, display_name, settings) VALUES ($1,$2,$3::jsonb)', [uid, name, JSON.stringify(DEFAULT_SETTINGS)]);
      await x.run('INSERT INTO player_statistics (user_id) VALUES ($1)', [uid]);
      await x.run('INSERT INTO player_characters (user_id, outfit, preset_id) VALUES ($1,$2::jsonb,$3)', [uid, JSON.stringify(outfit || DEFAULT_OUTFIT), 'default']);
      await x.run("INSERT INTO player_inventory (user_id,item_type,item_id) VALUES ($1,'preset','default'),($1,'gun_skin','default') ON CONFLICT DO NOTHING", [uid]);
      await x.run("INSERT INTO player_cosmetics (user_id,kind,item_id,equipped) VALUES ($1,'gun_skin','default',true) ON CONFLICT DO NOTHING", [uid]);
    });
  }
  return liteExec.run('INSERT INTO profiles (user_id, name, outfit, updated_at) VALUES (?,?,?,?)', [uid, name, JSON.stringify(outfit || DEFAULT_OUTFIT), Date.now()]);
}
async function updateProfile(uid, f) {
  if (MODE === 'postgres') {
    return TX(async x => {
      if (f.name !== undefined) await x.run('UPDATE player_profiles SET display_name=$2, updated_at=now() WHERE user_id=$1', [uid, f.name]);
      if (f.outfit !== undefined || f.activePreset !== undefined) {
        const cur = await x.q('SELECT outfit, preset_id FROM player_characters WHERE user_id=$1', [uid]);
        const outfit = f.outfit !== undefined ? f.outfit : (cur ? cur.outfit : DEFAULT_OUTFIT);
        const preset = f.activePreset !== undefined ? f.activePreset : (cur ? cur.preset_id : 'default');
        await x.run('INSERT INTO player_characters (user_id,outfit,preset_id) VALUES ($1,$2::jsonb,$3) ON CONFLICT (user_id) DO UPDATE SET outfit=EXCLUDED.outfit, preset_id=EXCLUDED.preset_id, updated_at=now()', [uid, JSON.stringify(outfit), preset]);
      }
      if (f.gunSkin !== undefined) {
        await x.run("UPDATE player_cosmetics SET equipped=false WHERE user_id=$1 AND kind='gun_skin'", [uid]);
        await x.run("INSERT INTO player_cosmetics (user_id,kind,item_id,equipped) VALUES ($1,'gun_skin',$2,true) ON CONFLICT (user_id,kind,item_id) DO UPDATE SET equipped=true", [uid, f.gunSkin]);
      }
      const s = {};
      if (f.view !== undefined) s.view = f.view;
      if (f.graphics !== undefined) s.graphics = f.graphics;
      if (f.sound !== undefined) s.sound = f.sound;
      if (f.sens !== undefined) s.sens = f.sens;
      if (f.startGun !== undefined) s.startGun = f.startGun;
      if (Object.keys(s).length) await x.run('UPDATE player_profiles SET settings = settings || $2::jsonb, updated_at=now() WHERE user_id=$1', [uid, JSON.stringify(s)]);
    });
  }
  const sets = [], vals = [];
  const set = (c, v) => { sets.push(c + ' = ?'); vals.push(v); };
  if (f.name !== undefined) set('name', f.name);
  if (f.outfit !== undefined) set('outfit', JSON.stringify(f.outfit));
  if (f.activePreset !== undefined) set('active_preset', f.activePreset);
  if (f.gunSkin !== undefined) set('gun_skin', f.gunSkin);
  if (f.startGun !== undefined) set('start_gun', f.startGun);
  if (f.view !== undefined) set('view', f.view);
  if (f.graphics !== undefined) set('graphics', f.graphics);
  if (f.sound !== undefined) set('sound', f.sound ? 1 : 0);
  if (f.sens !== undefined) set('sens', f.sens);
  if (!sets.length) return;
  vals.push(Date.now(), uid);
  await liteExec.run(`UPDATE profiles SET ${sets.join(', ')}, updated_at = ? WHERE user_id = ?`, vals);
}

/* ---------------- shop (server-validated) ---------------- */
async function buyItem(uid, type, id, price, currency) {
  const col = currency === 'd' ? 'diamonds' : 'gold';
  return TX(async x => {
    const prof = MODE === 'postgres' ? await assembleProfilePg(x, uid) : await assembleProfileLite(x, uid);
    if (!prof) return { ok: false, error: 'Profile nahi mila' };
    const owned = type === 'preset' ? prof.ownedPresets : prof.ownedSkins;
    if (owned.includes(id)) return { ok: false, error: 'Yeh item pehle se tumhara hai' };
    if (prof[col] < price) return { ok: false, error: currency === 'd' ? 'Diamonds kam hain' : 'Gold kam hai — missions/matches se kamao' };
    if (MODE === 'postgres') {
      await x.run(`UPDATE player_profiles SET ${col} = ${col} - $2, updated_at=now() WHERE user_id=$1`, [uid, price]);
      await x.run('INSERT INTO player_inventory (user_id,item_type,item_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING', [uid, type, id]);
    } else {
      await x.run(`UPDATE profiles SET ${col} = ${col} - ?, updated_at=? WHERE user_id=?`, [price, Date.now(), uid]);
      const list = (type === 'preset' ? prof.ownedPresets : prof.ownedSkins).concat([id]);
      await x.run(`UPDATE profiles SET ${type === 'preset' ? 'owned_presets' : 'owned_skins'} = ?, updated_at=? WHERE user_id=?`, [JSON.stringify(list), Date.now(), uid]);
    }
    return { ok: true };
  });
}

/* ---------------- match results + missions progress (atomic) ---------------- */
async function applyMatch(m) {
  /* m: {id,mode,mapLevel,startedAt,endedAt,winnerUserId,results:[{userId,place,kills,dmg,xp,gold,isBot}], dailyKey, weeklyKey, missionEvents:[{userId,type,amt}]} */
  return TX(async x => {
    if (MODE === 'postgres') {
      await x.run('INSERT INTO match_sessions (id,mode,map_level,started_at,ended_at,winner_userid) VALUES ($1,$2,$3,$4,$5,$6)',
        [m.id, m.mode, m.mapLevel, new Date(m.startedAt), new Date(m.endedAt), m.winnerUserId || null]);
      for (const r of m.results) {
        if (r.userId) await x.run('INSERT INTO match_results (session_id,user_id,place,kills,damage,xp_gain,gold_gain) VALUES ($1,$2,$3,$4,$5,$6,$7)',
          [m.id, r.userId, r.place, r.kills, r.dmg, r.xp, r.gold]);
        if (r.userId && !r.isBot) {
          await x.run('UPDATE player_profiles SET xp=xp+$2, gold=gold+$3, updated_at=now() WHERE user_id=$1', [r.userId, r.xp, r.gold]);
          await x.run(`INSERT INTO player_statistics (user_id,matches,wins,kills,damage,best_place) VALUES ($1,1,$2,$3,$4,$5)
            ON CONFLICT (user_id) DO UPDATE SET matches=player_statistics.matches+1, wins=player_statistics.wins+EXCLUDED.wins,
            kills=player_statistics.kills+EXCLUDED.kills, damage=player_statistics.damage+EXCLUDED.damage,
            best_place=LEAST(COALESCE(player_statistics.best_place,EXCLUDED.best_place),EXCLUDED.best_place), updated_at=now()`,
            [r.userId, r.place === 1 ? 1 : 0, r.kills, r.dmg, r.place]);
        }
      }
    } else {
      await x.run('INSERT INTO match_sessions (id,mode,map_level,started_at,ended_at,winner_userid) VALUES (?,?,?,?,?,?)',
        [m.id, m.mode, m.mapLevel, m.startedAt, m.endedAt, m.winnerUserId || null]);
      for (const r of m.results) {
        if (r.userId) await x.run('INSERT INTO match_results (session_id,user_id,place,kills,dmg,xp_gain,gold_gain,created_at) VALUES (?,?,?,?,?,?,?,?)',
          [m.id, r.userId, r.place, r.kills, r.dmg, r.xp, r.gold, Date.now()]);
        if (r.userId && !r.isBot) {
          const prof = await assembleProfileLite(x, r.userId);
          const st = prof.stats;
          st.matches++; st.kills += r.kills; st.dmg += r.dmg;
          if (r.place === 1) st.wins++;
          if (!st.best || r.place < st.best) st.best = r.place;
          await x.run('UPDATE profiles SET xp=xp+?, gold=gold+?, stats=?, updated_at=? WHERE user_id=?',
            [r.xp, r.gold, JSON.stringify(st), Date.now(), r.userId]);
        }
      }
    }
    for (const ev of (m.missionEvents || [])) {
      for (const [setName, key] of [['daily', m.dailyKey], ['weekly', m.weeklyKey]]) {
        const prefix = setName + ':' + key + ':%';
        if (MODE === 'postgres') await x.run('UPDATE player_missions SET progress=LEAST(target, progress+$4) WHERE user_id=$1 AND set_name=$2 AND mission_type=$3 AND mission_id LIKE $5 AND claimed=false',
          [ev.userId, setName, ev.type, ev.amt, prefix]);
        else await x.run('UPDATE player_missions SET progress=MIN(target, progress+?) WHERE user_id=? AND set_name=? AND mission_type=? AND mission_id LIKE ? AND claimed=0',
          [ev.amt, ev.userId, setName, ev.type, prefix]);
      }
    }
  });
}

/* ---------------- missions ---------------- */
const missionIdOf = (setName, periodKey, idx) => setName + ':' + periodKey + ':' + idx;
async function getMissions(uid, setName, periodKey) {
  const prefix = setName + ':' + periodKey + ':%';
  let rows;
  if (MODE === 'postgres') rows = await pgExec.qa('SELECT mission_id, mission_type, progress, target, reward, claimed FROM player_missions WHERE user_id=$1 AND set_name=$2 AND mission_id LIKE $3 ORDER BY mission_id', [uid, setName, prefix]);
  else rows = await liteExec.qa('SELECT mission_id, mission_type, progress, target, reward, claimed FROM player_missions WHERE user_id=? AND set_name=? AND mission_id LIKE ? ORDER BY mission_id', [uid, setName, prefix]);
  return rows.map(r => ({ id: r.mission_id, type: r.mission_type, progress: num(r.progress), target: num(r.target), reward: num(r.reward), claimed: !!r.claimed }));
}
async function insertMissions(uid, setName, periodKey, items) {
  for (let i = 0; i < items.length; i++) {
    const mid = missionIdOf(setName, periodKey, i), it = items[i];
    if (MODE === 'postgres') await pgExec.run('INSERT INTO player_missions (user_id,mission_id,set_name,mission_type,target,reward,reset_at) VALUES ($1,$2,$3,$4,$5,$6,now()) ON CONFLICT DO NOTHING', [uid, mid, setName, it.type, it.target, it.reward]);
    else await liteExec.run('INSERT OR IGNORE INTO player_missions (user_id,mission_id,set_name,mission_type,target,reward,period_key) VALUES (?,?,?,?,?,?,?)', [uid, mid, setName, it.type, it.target, it.reward, periodKey]);
  }
}
async function claimMission(uid, missionId) {
  return TX(async x => {
    let row;
    if (MODE === 'postgres') row = await x.q('SELECT * FROM player_missions WHERE user_id=$1 AND mission_id=$2 FOR UPDATE', [uid, missionId]);
    else row = await x.q('SELECT * FROM player_missions WHERE user_id=? AND mission_id=?', [uid, missionId]);
    if (!row) return { ok: false, error: 'Mission nahi mili' };
    if (row.claimed) return { ok: false, error: 'Yeh reward pehle claim ho chuka hai' };
    if (num(row.progress) < num(row.target)) return { ok: false, error: 'Mission abhi complete nahi hua' };
    const reward = num(row.reward);
    if (MODE === 'postgres') {
      await x.run('UPDATE player_missions SET claimed=true WHERE user_id=$1 AND mission_id=$2', [uid, missionId]);
      await x.run('UPDATE player_profiles SET gold=gold+$2, xp=xp+$2, updated_at=now() WHERE user_id=$1', [uid, reward]);
    } else {
      await x.run('UPDATE player_missions SET claimed=1 WHERE user_id=? AND mission_id=?', [uid, missionId]);
      await x.run('UPDATE profiles SET gold=gold+?, xp=xp+?, updated_at=? WHERE user_id=?', [reward, reward, Date.now(), uid]);
    }
    return { ok: true, reward };
  });
}

/* ---------------- friends / requests / blocks ---------------- */
async function listFriends(uid) {
  if (MODE === 'postgres') return pgExec.qa('SELECT f.friend_id AS fid, u.username FROM friends f JOIN users u ON u.id=f.friend_id WHERE f.user_id=$1 ORDER BY u.username', [uid]);
  return liteExec.qa('SELECT f.friend_id AS fid, u.username FROM friendships f JOIN users u ON u.id=f.friend_id WHERE f.user_id=? ORDER BY u.username', [uid]);
}
async function addFriend(a, b) {
  if (MODE === 'postgres') await pgExec.run('INSERT INTO friends (user_id,friend_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [a, b]);
  else await liteExec.run('INSERT OR IGNORE INTO friendships (user_id,friend_id,created_at) VALUES (?,?,?)', [a, b, Date.now()]);
}
async function removeFriend(a, b) {
  if (MODE === 'postgres') await pgExec.run('DELETE FROM friends WHERE user_id=$1 AND friend_id=$2', [a, b]);
  else await liteExec.run('DELETE FROM friendships WHERE user_id=? AND friend_id=?', [a, b]);
}
async function sendFriendRequest(from, to) {
  if (MODE === 'postgres') {
    const ex = await pgExec.q('SELECT * FROM friend_requests WHERE from_user=$1 AND to_user=$2', [from, to]);
    if (ex) {
      if (ex.status === 'pending') return { ok: false, error: 'Request pehle se pending hai' };
      await pgExec.run("UPDATE friend_requests SET status='pending', created_at=now() WHERE id=$1", [ex.id]);
      return { ok: true };
    }
    await pgExec.run('INSERT INTO friend_requests (from_user,to_user) VALUES ($1,$2)', [from, to]);
    return { ok: true };
  }
  const ex = await liteExec.q('SELECT * FROM friend_requests WHERE from_user=? AND to_user=?', [from, to]);
  if (ex) {
    if (ex.status === 'pending') return { ok: false, error: 'Request pehle se pending hai' };
    await liteExec.run("UPDATE friend_requests SET status='pending', created_at=? WHERE id=?", [Date.now(), ex.id]);
    return { ok: true };
  }
  await liteExec.run('INSERT INTO friend_requests (from_user,to_user,created_at) VALUES (?,?,?)', [from, to, Date.now()]);
  return { ok: true };
}
async function listFriendRequests(uid) {
  if (MODE === 'postgres') return pgExec.qa("SELECT r.id, r.from_user AS fid, u.username FROM friend_requests r JOIN users u ON u.id=r.from_user WHERE r.to_user=$1 AND r.status='pending' ORDER BY r.created_at", [uid]);
  return liteExec.qa("SELECT r.id, r.from_user AS fid, u.username FROM friend_requests r JOIN users u ON u.id=r.from_user WHERE r.to_user=? AND r.status='pending' ORDER BY r.created_at", [uid]);
}
async function respondFriendRequest(reqId, toUserId, accept) {
  return TX(async x => {
    let row;
    if (MODE === 'postgres') row = await x.q('SELECT * FROM friend_requests WHERE id=$1 FOR UPDATE', [reqId]);
    else row = await x.q('SELECT * FROM friend_requests WHERE id=?', [reqId]);
    if (!row || num(row.to_user) !== num(toUserId) || row.status !== 'pending') return { ok: false, error: 'Request nahi mili' };
    const st = accept ? 'accepted' : 'declined';
    if (MODE === 'postgres') await x.run('UPDATE friend_requests SET status=$1 WHERE id=$2', [st, reqId]);
    else await x.run('UPDATE friend_requests SET status=? WHERE id=?', [st, reqId]);
    if (accept) {
      if (MODE === 'postgres') {
        await x.run('INSERT INTO friends (user_id,friend_id) VALUES ($1,$2),($2,$1) ON CONFLICT DO NOTHING', [row.from_user, row.to_user]);
      } else {
        await x.run('INSERT OR IGNORE INTO friendships (user_id,friend_id,created_at) VALUES (?,?,?)', [row.from_user, row.to_user, Date.now()]);
        await x.run('INSERT OR IGNORE INTO friendships (user_id,friend_id,created_at) VALUES (?,?,?)', [row.to_user, row.from_user, Date.now()]);
      }
    }
    return { ok: true };
  });
}
async function blockUser(a, b) {
  if (MODE === 'postgres') await pgExec.run('INSERT INTO blocks (user_id,blocked_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [a, b]);
  else await liteExec.run('INSERT OR IGNORE INTO blocks (user_id,blocked_id,created_at) VALUES (?,?,?)', [a, b, Date.now()]);
}
async function unblockUser(a, b) {
  if (MODE === 'postgres') await pgExec.run('DELETE FROM blocks WHERE user_id=$1 AND blocked_id=$2', [a, b]);
  else await liteExec.run('DELETE FROM blocks WHERE user_id=? AND blocked_id=?', [a, b]);
}
async function isBlockedEither(a, b) {
  if (MODE === 'postgres') {
    const r = await pgExec.q('SELECT 1 x FROM blocks WHERE (user_id=$1 AND blocked_id=$2) OR (user_id=$2 AND blocked_id=$1)', [a, b]);
    return !!r;
  }
  const r = await liteExec.q('SELECT 1 x FROM blocks WHERE (user_id=? AND blocked_id=?) OR (user_id=? AND blocked_id=?)', [a, b, b, a]);
  return !!r;
}

/* ---------------- tokens / refresh ---------------- */
async function getTokenVersion(uid) {
  const u = await findUserById(uid);
  return u ? num(u.token_version) : -1;
}
async function bumpTokenVersion(uid) {
  if (MODE === 'postgres') await pgExec.run('UPDATE users SET token_version=token_version+1 WHERE id=$1', [uid]);
  else await liteExec.run('UPDATE users SET token_version=token_version+1 WHERE id=?', [uid]);
  await revokeAllRefresh(uid);
}
async function storeRefresh(uid, hash, expiresAt) {
  if (MODE === 'postgres') await pgExec.run('INSERT INTO refresh_tokens (user_id,token_hash,expires_at) VALUES ($1,$2,$3)', [uid, hash, new Date(expiresAt)]);
  else await liteExec.run('INSERT INTO refresh_tokens (user_id,token_hash,expires_at,created_at) VALUES (?,?,?,?)', [uid, hash, expiresAt, Date.now()]);
}
async function findRefresh(hash) {
  if (MODE === 'postgres') return pgExec.q('SELECT * FROM refresh_tokens WHERE token_hash=$1', [hash]);
  return liteExec.q('SELECT * FROM refresh_tokens WHERE token_hash=?', [hash]);
}
async function revokeRefresh(hash) {
  if (MODE === 'postgres') await pgExec.run('UPDATE refresh_tokens SET revoked=true WHERE token_hash=$1', [hash]);
  else await liteExec.run('UPDATE refresh_tokens SET revoked=1 WHERE token_hash=?', [hash]);
}
async function revokeAllRefresh(uid) {
  if (MODE === 'postgres') await pgExec.run('UPDATE refresh_tokens SET revoked=true WHERE user_id=$1', [uid]);
  else await liteExec.run('UPDATE refresh_tokens SET revoked=1 WHERE user_id=?', [uid]);
}

/* ---------------- parties mirror / reports / leaderboard ---------------- */
async function partyRowCreate(id, code, leaderId) {
  try {
    if (MODE === 'postgres') await pgExec.run('INSERT INTO parties (id,join_code,leader_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING', [id, code, leaderId]);
    else await liteExec.run('INSERT OR IGNORE INTO parties (id,join_code,leader_id,created_at) VALUES (?,?,?,?)', [id, code, leaderId, Date.now()]);
  } catch (e) { console.error('[ARENA] party mirror failed:', e.message); }
}
async function partyMemberAdd(id, uid) {
  try {
    if (MODE === 'postgres') await pgExec.run('INSERT INTO party_members (party_id,user_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [id, uid]);
    else await liteExec.run('INSERT OR IGNORE INTO party_members (party_id,user_id) VALUES (?,?)', [id, uid]);
  } catch (e) {}
}
async function partyMemberRemove(id, uid) {
  try {
    if (MODE === 'postgres') await pgExec.run('DELETE FROM party_members WHERE party_id=$1 AND user_id=$2', [id, uid]);
    else await liteExec.run('DELETE FROM party_members WHERE party_id=? AND user_id=?', [id, uid]);
  } catch (e) {}
}
async function partyRowDelete(id) {
  try {
    if (MODE === 'postgres') { await pgExec.run('DELETE FROM party_members WHERE party_id=$1', [id]); await pgExec.run('DELETE FROM parties WHERE id=$1', [id]); }
    else { await liteExec.run('DELETE FROM party_members WHERE party_id=?', [id]); await liteExec.run('DELETE FROM parties WHERE id=?', [id]); }
  } catch (e) {}
}
async function addReport(reporterId, target, reason) {
  if (MODE === 'postgres') await pgExec.run('INSERT INTO reports (reporter_id,target_username,reason) VALUES ($1,$2,$3)', [reporterId, target, reason]);
  else await liteExec.run('INSERT INTO reports (reporter_id,target_username,reason,created_at) VALUES (?,?,?,?)', [reporterId, target, reason, Date.now()]);
}
async function leaderboard(limit) {
  if (MODE === 'postgres') {
    const rows = await pgExec.qa('SELECT u.username, pp.xp, pp.gold, ps.matches, ps.wins, ps.kills, ps.damage, ps.best_place FROM player_profiles pp JOIN users u ON u.id=pp.user_id LEFT JOIN player_statistics ps ON ps.user_id=pp.user_id ORDER BY pp.xp DESC LIMIT $1', [limit]);
    return rows.map(r => ({ username: r.username, xp: num(r.xp), gold: num(r.gold), stats: { matches: num(r.matches), wins: num(r.wins), kills: num(r.kills), dmg: num(r.damage), best: r.best_place != null ? num(r.best_place) : 0 } }));
  }
  const rows = await liteExec.qa('SELECT u.username, p.xp, p.gold, p.stats FROM profiles p JOIN users u ON u.id=p.user_id ORDER BY p.xp DESC LIMIT ?', [limit]);
  return rows.map(r => ({ username: r.username, xp: r.xp, gold: r.gold, stats: JSON.parse(r.stats) }));
}

module.exports = {
  MODE, init, DEFAULT_OUTFIT,
  findUserByName, findUserById, createUser,
  getProfile, createProfile, updateProfile, buyItem,
  applyMatch, getMissions, insertMissions, claimMission,
  listFriends, addFriend, removeFriend, sendFriendRequest, listFriendRequests, respondFriendRequest,
  blockUser, unblockUser, isBlockedEither,
  getTokenVersion, bumpTokenVersion, storeRefresh, findRefresh, revokeRefresh, revokeAllRefresh,
  partyRowCreate, partyMemberAdd, partyMemberRemove, partyRowDelete,
  addReport, leaderboard,
};
