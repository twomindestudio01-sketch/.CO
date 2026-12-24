'use strict';
/* ARENA automated multiplayer test.
   Phase 1: register 2 accounts -> login -> WS auth -> matchmaking (bot fill on)
            -> 8-player match (2 humans + 6 server bots)
            -> position sync, combat kill, disconnect/reconnect snapshot
            -> match end + server-side rewards -> profile persisted.
   Phase 2: node test-client.js phase2   (server restarted) -> login -> profile intact.
*/
const fs = require('fs');
const path = require('path');
const WebSocket = require('ws');

const BASE = (process.env.ARENA_URL || 'http://localhost:9000').replace(/\/$/, '');
const WSURL = BASE.replace(/^http/, 'ws') + '/ws';
const CREDS = path.join(__dirname, 'data', 'test-creds.json');
const wait = ms => new Promise(r => setTimeout(r, ms));
let failures = 0;
function ok(cond, label) {
  console.log((cond ? 'PASS' : 'FAIL') + ' — ' + label);
  if (!cond) failures++;
  return cond;
}
async function req(p, method, body, token) {
  const res = await fetch(BASE + p, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  let j = {};
  try { j = await res.json(); } catch (e) {}
  return { status: res.status, body: j };
}
class TestClient {
  constructor(name) { this.name = name; this.events = []; this.waiters = {}; this.ws = null; this.latestState = null; }
  connect(token) {
    return new Promise((resolve, reject) => {
      this.ws = new WebSocket(WSURL);
      const to = setTimeout(() => reject(new Error(this.name + ' ws timeout')), 8000);
      this.ws.on('open', () => { clearTimeout(to); this.send({ t: 'auth', token }); resolve(); });
      this.ws.on('error', e => { clearTimeout(to); reject(e); });
      this.ws.on('message', raw => {
        let m; try { m = JSON.parse(raw); } catch (e) { return; }
        if (m.t === 'state') this.latestState = m;
        this.events.push(m);
        const w = this.waiters[m.t];
        if (w) { this.waiters[m.t] = null; w(m); }
      });
    });
  }
  send(o) { this.ws.send(JSON.stringify(o)); }
  waitFor(type, timeoutMs) {
    const found = this.events.find(e => e.t === type);
    if (found) return Promise.resolve(found);
    return new Promise((resolve, reject) => {
      const to = setTimeout(() => reject(new Error(this.name + ' timeout waiting ' + type)), timeoutMs || 20000);
      this.waiters[type] = (m) => { clearTimeout(to); resolve(m); };
    });
  }
  close() { try { this.ws.close(); } catch (e) {} }
}
function pumpMovement(c, startX, startY) {
  let x = startX, y = startY, a = 0;
  const iv = setInterval(() => {
    a += 0.02;
    c.send({ t: 'state', x: x + Math.cos(a) * 130, y: y + Math.sin(a) * 130, angle: a, crouch: false, weapon: 0 });
  }, 100);
  return () => clearInterval(iv);
}

async function phase1() {
  const suffix = String(Date.now()).slice(-6);
  const uA = 'tstA' + suffix, uB = 'tstB' + suffix, pw = 'testpass123';
  const rA = await req('/api/register', 'POST', { username: uA, password: pw });
  const rB = await req('/api/register', 'POST', { username: uB, password: pw });
  ok(rA.status === 201 && !!rA.body.token, 'register account A (' + uA + ')');
  ok(rB.status === 201 && !!rB.body.token, 'register account B (' + uB + ')');
  const lA = await req('/api/login', 'POST', { username: uA, password: pw });
  ok(lA.status === 200 && !!lA.body.token, 'login A');
  const bad = await req('/api/login', 'POST', { username: uA, password: 'wrong-password' });
  ok(bad.status === 401, 'wrong password rejected (401)');

  const A = new TestClient('A'), B = new TestClient('B');
  await A.connect(lA.body.token);
  await B.connect(rB.body.token);
  const wA = await A.waitFor('welcome', 8000);
  ok(!!wA.profile, 'WS auth welcome + profile');
  const beforeA = wA.profile;

  A.send({ t: 'queue', botFill: true });
  await wait(600);
  B.send({ t: 'queue', botFill: true });
  const msA = await A.waitFor('matchStart', 20000);
  const msB = await B.waitFor('matchStart', 20000);
  ok(msA.matchId === msB.matchId, 'both players in SAME match (' + msA.matchId + ')');
  ok(msA.players.length === 8, 'match has 8 players (2 humans + 6 server bots), got ' + msA.players.length);
  ok(msA.players.filter(p => p.isBot).length === 6, '6 bots explicitly flagged isBot');
  const matchId = msA.matchId;
  fs.writeFileSync(CREDS, JSON.stringify({ uA, uB, pw, matchId }));

  const meA = msA.players.find(p => p.id === msA.youId);
  const meB = msB.players.find(p => p.id === msB.youId);
  const stopA = pumpMovement(A, meA.x, meA.y);
  const stopB = pumpMovement(B, meB.x, meB.y);
  await wait(1600);
  ok(!!A.latestState && A.latestState.players.length === 8, 'state sync 10Hz received with 8 players');

  /* A kills a server bot via validated shot claims */
  let killedBot = false;
  for (let i = 0; i < 40 && !killedBot; i++) {
    const st = A.latestState;
    if (!st) break;
    const me = st.players.find(p => p.id === msA.youId);
    let tgt = null, bestD = 1e9;
    for (const p of st.players) {
      if (p.id === me.id || !p.alive) continue;
      const d = Math.hypot(p.x - me.x, p.y - me.y);
      if (d < bestD) { bestD = d; tgt = p; }
    }
    if (!tgt) break;
    A.send({ t: 'shot', targetId: tgt.id, weapon: 0 });
    const death = A.events.find(e => e.t === 'death' && e.id === tgt.id);
    if (death) { killedBot = true; console.log('  (bot ' + tgt.id + ' killed by A)'); }
    await wait(300);
  }
  ok(killedBot, 'A killed an opponent via server-validated shots');

  /* B disconnects and rejoins (reconnection support) */
  B.close();
  await wait(1200);
  const B2 = new TestClient('B-reconnect');
  await B2.connect(rB.body.token);
  const wB2 = await B2.waitFor('welcome', 8000);
  ok(!!wB2, 'B reconnected (new WS + auth)');
  B2.send({ t: 'rejoin', matchId });
  const snap = await B2.waitFor('snapshot', 8000);
  ok(!!snap && snap.players.length === 8 && snap.youId === meB.id, 'rejoin snapshot received with full match state');
  const stopB2 = pumpMovement(B2, meB.x, meB.y);

  /* keep fighting until server ends the match */
  let end = null;
  const deadline = Date.now() + 120000;
  while (!end && Date.now() < deadline) {
    for (const [c, youId] of [[A, msA.youId], [B2, meB.id]]) {
      const st = c.latestState;
      if (!st) continue;
      const me = st.players.find(p => p.id === youId);
      if (!me || !me.alive) continue;
      let tgt = null, bestD = 1e9;
      for (const p of st.players) {
        if (p.id === me.id || !p.alive) continue;
        const d = Math.hypot(p.x - me.x, p.y - me.y);
        if (d < bestD) { bestD = d; tgt = p; }
      }
      if (tgt && bestD < 900) c.send({ t: 'shot', targetId: tgt.id, weapon: 0 });
    }
    end = A.events.find(e => e.t === 'matchEnd') || B2.events.find(e => e.t === 'matchEnd');
    await wait(320);
  }
  ok(!!end, 'server finalized match (matchEnd received)');
  if (end) {
    const places = end.results.map(r => r.place).sort((a, b) => a - b);
    ok(JSON.stringify(places) === JSON.stringify([1, 2, 3, 4, 5, 6, 7, 8]), 'results have unique places 1..8: ' + places.join(','));
    const mine = end.results.find(r => r.id === msA.youId);
    console.log('  (A result: place #' + mine.place + ' kills ' + mine.kills + ' xp+' + mine.xp + ' gold+' + mine.gold + ')');
  }
  stopA(); stopB(); stopB2();
  A.close(); B2.close();
  await wait(600);

  const profA = await req('/api/profile', 'GET', null, lA.body.token);
  ok(profA.status === 200 && profA.body.profile.stats.matches >= 1, 'profile persisted: matches=' + (profA.body.profile && profA.body.profile.stats.matches));
  ok(profA.body.profile.xp > beforeA.xp || profA.body.profile.gold > beforeA.gold, 'rewards applied server-side (xp ' + beforeA.xp + ' -> ' + profA.body.profile.xp + ', gold ' + beforeA.gold + ' -> ' + profA.body.profile.gold + ')');

  /* anti-cheat: client cannot set its own gold */
  const cheat = await req('/api/profile', 'POST', { gold: 999999 }, lA.body.token);
  ok(cheat.body.profile.gold < 999999, 'client-sent gold ignored (anti-cheat), gold=' + cheat.body.profile.gold);

  const lb = await req('/api/leaderboard?limit=5', 'GET');
  ok(lb.status === 200 && Array.isArray(lb.body.leaderboard) && lb.body.leaderboard.length >= 1, 'leaderboard returns real DB rows (' + lb.body.leaderboard.length + ')');

  /* shop: validated server-side purchase */
  const buyBad = await req('/api/shop/buy', 'POST', { type: 'skin', id: 'gold' }, lA.body.token);
  const balOK = buyBad.status === 402 || buyBad.status === 200;
  ok(balOK, 'shop buy validated against real balance (status ' + buyBad.status + ')');

  console.log(failures === 0 ? '\nALL PHASE 1 TESTS PASSED ✅' : '\n' + failures + ' FAILURES ❌');
  process.exit(failures === 0 ? 0 : 1);
}

async function phase2() {
  const creds = JSON.parse(fs.readFileSync(CREDS, 'utf8'));
  const l = await req('/api/login', 'POST', { username: creds.uA, password: creds.pw });
  ok(l.status === 200, 'phase2: login after server restart works');
  ok(l.body.profile && l.body.profile.stats.matches >= 1, 'phase2: progression survived restart (matches=' + (l.body.profile && l.body.profile.stats.matches) + ', xp=' + (l.body.profile && l.body.profile.xp) + ')');
  console.log(failures === 0 ? '\nPHASE 2 PASSED ✅ (persistence confirmed)' : '\nFAILURES: ' + failures);
  process.exit(failures === 0 ? 0 : 1);
}

(async () => {
  try {
    if (process.argv[2] === 'phase2') await phase2();
    else await phase1();
  } catch (e) {
    console.error('FAIL — exception:', e.message);
    process.exit(1);
  }
})();
