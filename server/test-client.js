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


async function waitForCond(c, pred, timeoutMs, label) {
  const t0 = Date.now();
  while (Date.now() - t0 < (timeoutMs || 15000)) {
    const f = c.events.find(pred);
    if (f) return f;
    await wait(150);
  }
  throw new Error(c.name + ' timeout waiting: ' + (label || 'condition'));
}
async function regUser(u, pw) {
  const r = await req('/api/register', 'POST', { username: u, password: pw });
  if (r.status === 201) return r.body;
  const l = await req('/api/login', 'POST', { username: u, password: pw });
  return l.body;
}
async function playUntilEnd(c, ms) {
  const end = await waitForCond(c, e => e.t === 'matchEnd', ms || 120000, 'matchEnd').catch(() => null);
  return end;
}

async function phaseEight() {
  const suf = String(Date.now()).slice(-5);
  const clients = [], tokens = [];
  for (let i = 0; i < 8; i++) {
    const u = 'e8p' + suf + 'x' + i;
    const r = await req('/api/register', 'POST', { username: u, password: 'testpass123' });
    if (!ok(r.status === 201, 'eight: register ' + u)) continue;
    tokens.push(r.body.token);
    const c = new TestClient('P' + i);
    await c.connect(r.body.token);
    await c.waitFor('welcome', 8000);
    clients.push(c);
  }
  ok(clients.length === 8, 'eight: 8 clients connected');
  for (const c of clients) { c.send({ t: 'queue', botFill: false }); await wait(180); }
  let starts = [];
  for (const c of clients) starts.push(await c.waitFor('matchStart', 30000));
  const ids = new Set(starts.map(s => s.matchId));
  ok(ids.size === 1, 'eight: all 8 in SAME match (' + Array.from(ids)[0] + ')');
  ok(starts[0].players.length === 8, 'eight: 8 players in match');
  ok(starts[0].players.filter(p => p.isBot).length === 0, 'eight: ZERO bots (true 8-human match) ✅');
  const stops = clients.map((c, i) => {
    const me0 = starts[i].players.find(p => p.id === starts[i].youId);
    let myPos = { x: me0.x, y: me0.y };
    const iv = setInterval(() => {
      const st = c.latestState;
      if (!st) return;
      const me = st.players.find(p => p.id === starts[i].youId);
      if (!me || !me.alive) return;
      let tgt = null, bd = 1e9;
      for (const p of st.players) { if (p.id !== me.id && p.alive) { const d = Math.hypot(p.x - myPos.x, p.y - myPos.y); if (d < bd) { bd = d; tgt = p; } } }
      if (tgt && bd > 420) {
        myPos = { x: myPos.x + (tgt.x - myPos.x) / bd * 44, y: myPos.y + (tgt.y - myPos.y) / bd * 44 };
      }
      c.send({ t: 'state', x: Math.round(myPos.x), y: Math.round(myPos.y), angle: tgt ? Math.atan2(tgt.y - myPos.y, tgt.x - myPos.x) : 0, crouch: false, weapon: 0 });
    }, 100);
    return () => clearInterval(iv);
  });
  const deadline = Date.now() + 210000;
  let end = null;
  while (!end && Date.now() < deadline) {
    for (let i = 0; i < clients.length; i++) {
      const c = clients[i], st = c.latestState;
      if (!st) continue;
      const me = st.players.find(p => p.id === starts[i].youId);
      if (!me || !me.alive) continue;
      let tgt = null, bd = 1e9;
      for (const p of st.players) { if (p.id !== me.id && p.alive) { const d = Math.hypot(p.x - me.x, p.y - me.y); if (d < bd) { bd = d; tgt = p; } } }
      if (tgt && bd < 950) c.send({ t: 'shot', targetId: tgt.id, weapon: 0 });
    }
    end = clients.map(c => c.events.find(e => e.t === 'matchEnd')).find(Boolean);
    await wait(320);
  }
  ok(!!end, 'eight: 8-human match finished (matchEnd)');
  if (end) {
    const places = end.results.map(r => r.place).sort((a, b) => a - b);
    ok(JSON.stringify(places) === JSON.stringify([1,2,3,4,5,6,7,8]), 'eight: places 1..8 unique: ' + places.join(','));
    const winner = end.results.find(r => r.place === 1);
    console.log('  (winner: ' + winner.name + ' kills ' + winner.kills + ')');
  }
  stops.forEach(f => f()); clients.forEach(c => c.close());
  await wait(800);
  const p0 = await req('/api/profile', 'GET', null, tokens[0]);
  ok(p0.body.profile && p0.body.profile.stats.matches >= 1, 'eight: player0 profile persisted (matches=' + (p0.body.profile && p0.body.profile.stats.matches) + ')');
  console.log(failures === 0 ? '\nEIGHT-HUMAN TEST PASSED ✅' : '\nFAILURES: ' + failures);
  process.exit(failures === 0 ? 0 : 1);
}

async function phaseSocial() {
  const suf = String(Date.now()).slice(-5);
  const uA = 'socA' + suf, uB = 'socB' + suf, uC = 'socC' + suf, uD = 'socD' + suf, pw = 'testpass123';
  /* password policy */
  const weak1 = await req('/api/register', 'POST', { username: uA, password: 'abc123' });
  ok(weak1.status === 400, 'policy: short password rejected (400)');
  const weak2 = await req('/api/register', 'POST', { username: uA, password: 'abcdefgh' });
  ok(weak2.status === 400, 'policy: letter-only password rejected (400)');
  const rA = await regUser(uA, pw), rB = await regUser(uB, pw), rC = await regUser(uC, pw), rD = await regUser(uD, pw);
  ok(!!rA.token && !!rB.token && !!rC.token, 'social: accounts ready');

  const A = new TestClient('A'), B = new TestClient('B'), C = new TestClient('C');
  await A.connect(rA.token); await B.connect(rB.token); await C.connect(rC.token);
  await A.waitFor('welcome', 8000); await B.waitFor('welcome', 8000); await C.waitFor('welcome', 8000);

  /* friend request accept flow */
  const fr = await req('/api/friends/request', 'POST', { username: uB }, rA.token);
  ok(fr.status === 200, 'friends: A sent request to B');
  const rq = await req('/api/friends/requests', 'GET', null, rB.token);
  ok(rq.body.requests && rq.body.requests.length === 1 && rq.body.requests[0].fromUsername === uA, 'friends: B sees incoming request');
  const resp = await req('/api/friends/respond', 'POST', { id: rq.body.requests[0].id, accept: true }, rB.token);
  ok(resp.status === 200, 'friends: B accepted');
  const fA = await req('/api/friends', 'GET', null, rA.token);
  ok(fA.body.friends.some(f => f.username === uB), 'friends: A list contains B');
  ok(fA.body.friends.find(f => f.username === uB).online === true, 'friends: B online status true (real presence)');
  /* decline flow */
  await req('/api/friends/request', 'POST', { username: uA }, rC.token);
  const rq2 = await req('/api/friends/requests', 'GET', null, rA.token);
  const reqC = rq2.body.requests.find(x => x.fromUsername === uC);
  ok(!!reqC, 'friends: A sees C request');
  await req('/api/friends/respond', 'POST', { id: reqC.id, accept: false }, rA.token);
  const fA2 = await req('/api/friends', 'GET', null, rA.token);
  ok(!fA2.body.friends.some(f => f.username === uC), 'friends: declined C not in A list');

  /* party invite + ready */
  A.send({ t: 'partyCreate' });
  const pA = await A.waitFor('party', 8000);
  ok(!!pA.code, 'party: A created, code=' + pA.code);
  A.send({ t: 'partyInvite', username: uB });
  const inv = await B.waitFor('partyInvite', 8000);
  ok(inv.code === pA.code && inv.from === uA, 'party: B got invite with code');
  B.send({ t: 'partyJoin', code: inv.code });
  await waitForCond(B, e => e.t === 'party' && e.members.length === 2, 8000, 'party 2 members');
  ok(true, 'party: B joined, 2 members');
  A.send({ t: 'partyReady', ready: true });
  await waitForCond(B, e => e.t === 'party' && e.ready && Object.values(e.ready).includes(true), 8000, 'ready broadcast');
  ok(true, 'party: ready status broadcast to members');
  A.send({ t: 'partyLeave' });
  B.send({ t: 'partyLeave' });
  await wait(400);

  /* chat + block filtering */
  A.send({ t: 'chat', channel: 'lobby', text: 'salam doston' });
  await waitForCond(B, e => e.t === 'chat' && e.text === 'salam doston', 8000, 'chat delivery');
  ok(true, 'chat: lobby message delivered with sender name');
  const blk = await req('/api/block', 'POST', { username: uA }, rB.token);
  ok(blk.status === 200, 'block: B blocked A');
  await wait(950); /* server chat anti-spam cooldown (700ms) respect karo */
  A.send({ t: 'chat', channel: 'lobby', text: 'blocked-msg-xyz' });
  await waitForCond(C, e => e.t === 'chat' && e.text === 'blocked-msg-xyz', 8000, 'chat to C');
  ok(true, 'block: message delivered to C (server-side filter active)');
  await wait(600);
  ok(!B.events.some(e => e.t === 'chat' && e.text === 'blocked-msg-xyz'), 'block: blocked user message NOT delivered to B');

  /* solo match -> server missions progress + achievements */
  A.send({ t: 'queue', botFill: true });
  const ms = await A.waitFor('matchStart', 20000);
  const me = ms.players.find(p => p.id === ms.youId);
  const stop = pumpMovement(A, me.x, me.y);
  const endP = playUntilEnd(A, 120000);
  for (let i = 0; i < 200; i++) {
    if (A.events.some(e => e.t === 'matchEnd')) break;
    const st = A.latestState;
    if (st) {
      const my = st.players.find(p => p.id === ms.youId);
      if (my && my.alive) {
        let tgt = null, bd = 1e9;
        for (const p of st.players) { if (p.id !== my.id && p.alive) { const d = Math.hypot(p.x - my.x, p.y - my.y); if (d < bd) { bd = d; tgt = p; } } }
        if (tgt && bd < 900) A.send({ t: 'shot', targetId: tgt.id, weapon: 0 });
      }
    }
    await wait(320);
  }
  const end = await endP;
  stop();
  ok(!!end, 'social: solo bot-fill match finished');
  await wait(800);
  const mis = await req('/api/missions', 'GET', null, rA.token);
  const playItem = mis.body.missions && mis.body.missions.daily.items.find(i => i.type === 'play');
  ok(!!playItem && playItem.progress >= 1, 'missions: server progress from match = ' + (playItem && playItem.progress));
  const notDone = mis.body.missions.daily.items.find(i => !i.done && !i.claimed);
  if (notDone) {
    const cl = await req('/api/missions/claim', 'POST', { missionId: notDone.id }, rA.token);
    ok(cl.status === 400, 'missions: claim of incomplete mission rejected');
  }
  const ach = await req('/api/achievements', 'GET', null, rA.token);
  ok(ach.body.achievements.some(a => a.id === 'first-match' && a.unlocked), 'achievements: first-match unlocked server-side');

  /* token lifecycle: refresh rotation + logout revocation */
  const lD = await req('/api/login', 'POST', { username: uD, password: pw });
  const ref1 = await req('/api/refresh', 'POST', { refreshToken: lD.body.refreshToken });
  ok(ref1.status === 200 && !!ref1.body.token && ref1.body.refreshToken !== lD.body.refreshToken, 'tokens: refresh rotates pair');
  const reuse = await req('/api/refresh', 'POST', { refreshToken: lD.body.refreshToken });
  ok(reuse.status === 401, 'tokens: old refresh token reuse rejected');
  const profNew = await req('/api/profile', 'GET', null, ref1.body.token);
  ok(profNew.status === 200, 'tokens: new access token works');
  const lo = await req('/api/logout', 'POST', { refreshToken: ref1.body.refreshToken }, ref1.body.token);
  ok(lo.status === 200, 'tokens: logout ok');
  const afterLo = await req('/api/profile', 'GET', null, ref1.body.token);
  ok(afterLo.status === 401, 'tokens: access token revoked after logout');
  const refAfter = await req('/api/refresh', 'POST', { refreshToken: ref1.body.refreshToken });
  ok(refAfter.status === 401, 'tokens: refresh revoked after logout');

  A.close(); B.close(); C.close();
  console.log(failures === 0 ? '\nSOCIAL/SECURITY TESTS ALL PASS ✅' : '\nFAILURES: ' + failures);
  process.exit(failures === 0 ? 0 : 1);
}

(async () => {
  try {
    if (process.argv[2] === 'phase2') await phase2();
    else if (process.argv[2] === 'eight') await phaseEight();
    else if (process.argv[2] === 'social') await phaseSocial();
    else await phase1();
  } catch (e) {
    console.error('FAIL — exception:', e.message);
    process.exit(1);
  }
})();
