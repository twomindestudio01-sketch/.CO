# ARENA — Next-Gen Upgrade Plan (Free Fire feel, original identity)

Goal: make ARENA *feel* like a modern mobile BR (snappy gunplay, third-person
camera, readable loot, vehicles/airdrops, ranked tension) while keeping 100%
original identity — no FF/PUBG assets, logos, maps, or UI copies.

## 1. Tech stack recommendation (honest)

| Option | Verdict |
|---|---|
| **Current: Canvas 2D + WebSocket server** (this repo) | Ship FF-*feel* fast, runs everywhere incl. low-end Android browsers, shared server already works cross-platform. Limit: true 3D models/animation depth. **Keep for now.** |
| **Three.js (WebGL) in the same HTML client** | Best next step if we want real 3D in browser without Unity: real 3D characters/map, same server protocol, same APK (Capacitor). Medium rewrite of renderer only; gameplay/server logic ports over. |
| **Unity 6** | Best long-term 3D (URP, animation, Addressables) but needs Unity Hub on a dev machine + team time; Netcode doesn't support WebGL, so WS protocol (already built) is still required. Revisit when resources allow. |

Decision: **(a)** juice the current renderer to FF feel now (done in v6, below);
**(b)** evaluate Three.js renderer as v7/v8; Unity remains the documented
long-term path (`ANDROID.md`).

## 2. Priority order (what matters most first)

1. **Gunplay feel** — recoil, ADS, hitmarkers, tracers, muzzle flash, damage numbers. ✅ v6
2. **Camera** — FRONT third-person with ADS zoom (1.55×), recoil pitch kick,
   smooth follow. ✅ v6 (TOP stays for low-end devices)
3. **Zone readability** — electric blue wall + storm tint/flicker, shrink warning. ✅ v6
4. **Loot readability** — rarity rings (white/green/blue/purple/gold) + airdrops. ✅ v6
5. **Vehicles** — moto/jeep/rickshaw, E to enter, W/A/S/D drive, hit-wall slowdown. ✅ v6 (local; server sync next)
6. **Movement feel** — inertia/acceleration smoothing, sprint dust. ✅ v6
7. **Modes** — Clash Squad (4v4 rounds) + Ranked ladder on existing systems (next milestone; design below).
8. **3D renderer** — Three.js spike (one map slice) to validate perf on budget Android.

## 3. Gunplay tuning (implemented values, per category)

| Gun | Category | Spread | ADS factor | Recoil kick | Feel target |
|---|---|---|---|---|---|
| Pistol P9 | Pistol | 0.035 | ×0.35 | low (0.14) | snappy pop, sidearm-if |
| SMG Viper | SMG | 0.085 | ×0.35 | low | hip-fire shredding close range |
| AK-X | AR | 0.045 | ×0.35 | med (0.14) | all-rounder, tap heads at mid |
| Shotgun Boom | Shotgun | 0.17 ×8 pellets | ×0.75 (less) | high (0.4) | ADS barely helps — door fights |
| Sniper AWM | Sniper | 0.002 | ×0.35 | max (0.55) | one-shot favorite, scope sway via bloom |
| LMG Titan | LMG | 0.09 | ×0.35 | med | suppression, big mag |
| Burst Scar-3 | AR burst | 0.03 ×3 | ×0.35 | med | controlled bursts |
| Energy VX-9 | Special (gold loot) | 0.018 | ×0.35 | med | airdrop-tier prize |

Feel rules implemented: ADS tightens spread & reduces recoil 55%, slows move
×0.55; recoil = camera pitch kick + crosshair bloom that decays (~0.1s);
hitmarker ✕ (white hit / red kill) + tick sound; damage numbers already in
place; muzzle flash particle; tracers visible in both views.

Next tuning pass (v7 candidates): per-gun ADS sway (sin drift), first-shot
accuracy bonus, crouch accuracy bonus, variable ADS zoom per gun (sniper 2.2×).

## 4. Map/world (v6 shipped + next)

Shipped: houses with interiors (enterable, loot inside), trees/rocks cover,
rarity-coded loot, vehicles parked around map, periodic airdrops (parachute
crate → rare gun + med + shield), electric zone wall + outside tint.

Next: named POIs with signboards (original names, desi flavor: "Chai Dhaba",
"Petrol Pump", "Truck Adda"), roads (so vehicles have routes), loot tables by
POI tier (military = purple/gold chances), destructible crates, swimming
disabled (keep scope), day tint variation per level (already 6 maps).

## 5. Modes roadmap

- **Classic BR** ✅ (100 local / 8 online server-authoritative, expandable)
- **Clash Squad (next):** 4v4, first to 5 round wins, buy phase with gold
  earned per round, respawn between rounds, small map zone. Reuses: teams
  (party system!), round timer, buy menu (store code). Server: match rounds
  state machine. This is the #1 requested mode — build after vehicle sync.
- **Ranked:** RP points from placement/kills (server-side, anti-fake),
  tiers Bronze→Grandmaster, seasonal reset. Leaderboard API exists; RP
  formula next.
- **Training** ✅ (respawn + invuln, aim-assist friendly)

## 6. Local (PK/IN) flavor without copying

- 🛺 **Rickshaw** vehicle (done — slow, iconic, fun), plus moto/jeep.
- Desi voice/text flavor in lobby banners and killfeed lines ("Kya scene hai!"),
  Urdu+English mix already in UI.
- POI names: Chai Dhaba (heal + loot), Truck Adda, Petrol Pump (vehicle spawns).
- Skins: cricket jersey set, truck-art painted gun skin (bright floral) —
  cosmetic only, transparent gold prices (store policy unchanged).
- Events: "Biryani Drop" — airdrop renamed in event weeks with bonus meds.
  (Cosmetic naming only; no gameplay advantage.)

## 7. Performance budget (low-end Android)

Target: 60fps on Moto G-class. Rules: particle pooling via caps (already
gfxParticles LOD), no shadowBlur in hot loops (zone uses strokes, not blur),
vehicles/crates culled off-screen, FRONT view culls behind-camera (`cz`),
minimap throttled at LOW graphics, adaptive resolution later (Three.js spike).

## 8. v6 shipped checklist

ADS (RMB hold / 🎯 ADS touch button, zoom + spread + recoil cut) • recoil
pitch kick + bloom • hitmarkers • muzzle flash • inertia movement + sprint
dust • electric blue zone (top ring + front wall flicker) • loot rarity rings
(white→gold) • vehicles moto/jeep/rickshaw (E enter/exit, WASD drive, house
collision slow-down) • airdrops every ~85s (parachute crate → rare gun/med/shield)
• touch ENTER/LOOT button • roundRect polyfill.
Known v6 limits: vehicles/airdrops are LOCAL-mode only (online matches
spawn none until server sync is built); bots don't drive; vehicle has no HP;
ADS in TOP view = spread only (zoom is FRONT).
