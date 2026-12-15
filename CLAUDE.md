# Charter Road — Claude Code Memory

## Long-term goal

Charter Road is designed to be a **fully autonomous, self-running world simulation**. Markets, cities, AI traders, economy, events, hunger, and banking must operate without a human player present. This enables AI agents to play the game for testing, balance tuning, and emergent-behaviour research.

**Next headless milestone (partially reached):** an AI agent can run a single local command (no browser, no remote DB) and receive a JSON economy report for N simulated game-days. Deterministic slices exist for the **mining economy** — `npm run mining:report -- --days N` (pure `ops/scripts/lib/mining.mjs`) — and for **AI traders with market-pressure feedback** — `npm run traders:report -- --days N` (`simulateTraders` in `world_service.mjs`). The traders' days are also written up as daily newspaper headlines — `npm run chronicle:report -- --days N [--text]` (pure `src/sim/chronicle.js`). Hunger, banking and events still need an offline path — see below.

## Headless constraint

Every mechanic added must be expressible as a **deterministic function of world state**:
- No `prompt()` or modal-blocking UI required to advance the simulation
- No `Date.now()` in core game logic (pass time as a parameter)
- Player UI is a layer on top; the simulation layer beneath must be browser-free

Current headless infrastructure:
- `ops/scripts/world_service.mjs` — cron-style world ticker (**Supabase-backed**: requires `SUPABASE_URL` + `SUPABASE_KEY` env vars and network egress; cannot run in an offline container). Hardcoded anon key (the `SUPABASE_KEY` default near the top of the file) — verify RLS is enabled on the Supabase project before treating this as safe to commit.
- `ops/scripts/trade_sim.mjs` — AI trader simulation (also Supabase-backed)
- `ops/scripts/qa_gameplay_sim.mjs` — automated player sim

**What's missing for the milestone:** a *whole-world* in-memory simulation path that accepts `--days N` and writes a JSON report without touching a remote DB. **Mining** (`mining_report.mjs`) and **AI traders** (`trader_report.mjs`, including market pressure via `aggregatePressure`, the offline mirror of SQL `aggregate_economy`) already do this offline. Hunger, banking and events would need `world_service.mjs` to gain a local-state mode too.

## Test-first rule

Every feature must have a **failing test written before implementation** (red → green → ship).

**Test placement:**
| What to test | File |
|---|---|
| Pure logic (math, data transforms) | `ops/scripts/unit_tests.mjs` |
| Economy / balance / price curves | `ops/scripts/economy_parity_test.mjs` |
| Mining sim (sites, metal variants, rarity pricing, production, shipping) | `ops/scripts/mining_tests.mjs` |
| 3D renderer pure helpers (ground/prop mapping, camera rig, sun, building specs) | `ops/scripts/world3d_tests.mjs` |
| AI trader brain (route picking, seeded RNG, `tickTrader` determinism) | `ops/scripts/trader_tests.mjs` |
| World chronicle (daily headlines: fact detection, wording, `simulateTraders({chronicle})`, CLI) | `ops/scripts/chronicle_tests.mjs` |
| UI / interaction / visual | `ops/scripts/qa_selftest.mjs` |

## Version-bump rule

**Any commit that touches `src/main.js` must include a version bump.** Run before staging:

```
node ops/scripts/bump_version.mjs +patch
git add src/main.js index.html
```

The pre-commit hook enforces this: it blocks if `src/main.js` is staged but the version hasn't changed from the last commit. `npm run deploy` calls `bump_version.mjs` automatically — use it for releases to main. For feature-branch commits, bump manually before `git add`.

## Review-before-done rule

**Run `/code-review` on the current diff before reporting ANY task as done**, then
address the findings. This applies to every kind of change, not just game features:

- **Game logic** (`src/main.js`, economy, simulation) — also write the failing test first, then implement until green (see Test-first rule above)
- **Harness / ops / tooling** (`ops/scripts/**`, `.github/workflows/**`, `deploy.sh`, git hooks, `package.json`) — these have no game-logic test to catch regressions, so the review is the only safety net. Review with the same rigor as a feature.
- **Docs / config** (`CLAUDE.md`, `RUNBOOK.md`) — a lighter review still applies: check the claims are accurate and not stale.

The review is not optional and not a formality: if it surfaces a real issue, fix it before closing the task.

## Harness

### Quick reference

```
npm run setup        # install pre-commit version-guard hook (one-time)
npm run smoke        # local smoke check — no Python, no browser
npm run test:unit    # unit + parity tests (fast, offline, no browser)
npm run qa:selftest  # Playwright end-to-end (desktop + mobile)
npm run qa:player-sim -- --steps 4000 --seed 7 --pretty  # autonomous bot; discovers stuck/balance/qol issues
npm run deploy       # bump version + commit + push + poll Pages live
```

See `ops/RUNBOOK.md` for the full 8-step TDD loop and emergency rollback.

### Local dev

| Script | What it does | Constraints |
|---|---|---|
| `ops/scripts/serve_local.sh` | Starts static HTTP server, writes PID to `.server.pid` | Requires Python 3; reads `PORT`/`HOST` env (defaults 8080 / 127.0.0.1) |
| `ops/scripts/kill_local_server.sh` | Kills server from `.server.pid` | Needs `.server.pid` to exist |
| `ops/scripts/smoke_local.sh` | Starts server, validates HTML build tag + loader match `src/main.js` version | Requires Python 3 + curl |
| `ops/scripts/smoke_local.mjs` | Same smoke check, embedded Node server | **Offline, no Python** — this is what `npm run smoke` calls |
| `ops/scripts/iterate.sh` | Bumps patch, runs smoke, prints next steps | Calls bump_version + smoke_local.mjs |

### Version management

| Script | What it does |
|---|---|
| `ops/scripts/bump_version.mjs` | Atomically updates version in `src/main.js` (`NPC_DIAG_BUILD`, `version:`) and `index.html` (`HTML build:`, `?v=` loader). Arg: `+patch` (default) or explicit `vX.Y.Z`. **Never edit versions manually.** |
| `ops/scripts/read_expected_version.mjs` | Reads current version from `src/main.js`, prints to stdout. Used by deploy pipeline. |

### Testing

| Script | What it does | Constraints |
|---|---|---|
| `ops/scripts/unit_tests.mjs` | Pure-function unit tests: hash, price, save validation/migration, DB mock, smoothing | **Fully offline, no browser** |
| `ops/scripts/economy_parity_test.mjs` | Validates client (`src/main.js`) and server (`world_service.mjs`) economy constants match | Imports `world_service.mjs`; offline but reads both files |
| `ops/scripts/mining_tests.mjs` | Mining redesign: 2 sites, metal variants, rarity-based pricing, NPC+player production, warehouse conservation, trader+player shipping, deterministic report | Imports `lib/mining.mjs`; **fully offline, no browser** |
| `ops/scripts/player_sim_tests.mjs` | Unit tests for the autonomous player-sim brain (`lib/player_ai.mjs`): `decideAction` policy + `detectStuck`/`detectBalance`/`detectQoL` detectors | Imports `lib/player_ai.mjs`; **fully offline, no browser** |
| `ops/scripts/balance_regression_test.mjs` | Economy health guardrails on the **real** `world_service` model (neutralised drift/events/pressure): no dead trade goods, item-lane dominance <5×, ≥3 goods within 2× of the top lane, focused trader net-positive over 30 days. Fails CI if a price tweak re-breaks route balance. | Imports `world_service.mjs`; **fully offline, no browser** |
| `ops/scripts/trader_tests.mjs` | AI trader brain: seeded RNG, `decideRoute` personalities, a multi-tick `tickTrader` run that must replay identically with `Math.random`/`Date` trapped, a guard that route picking exists only in `src/sim/trader_core.js`, and `simulateTraders` checks (replay, report shape, everyone trades, diversity guardrail: ≥6 items, top item ≤40%, HHI ≤0.25 over 30 days, ≤10% empty-cart trips over 30 days, every trader richer after 120 days with no rescues, upgrade reserve, module state restored, CLI output; `aggregatePressure` behaviour + SQL constant parity; pressure builds and replays deterministically; stuck-trader rescue; no same-tick strategy herds; focus-switch hysteresis; live pressure aggregation: `foldTradeEvents`/`parsePressureRows`/`newestEventId`, gentler `PRESSURE_AGG`, healthy traders with pressure on, browser `PRESSURE_PER_UNIT`/`PRESSURE_CLAMP` parity, SQL safeupdate-proof + marker-row-safe + not granted to anon, nothing calls the RPC, world-sim `concurrency`; trip profit audit (`cargo_cost`); gold sink: `livingCost`, rich traders upgrade, wealth levels off over 10 years; catch-up ticks: `catchUpSeconds`, `advanceTraders` (in-memory pressure, no trade_events, deterministic, `tailFold`/`startMs`), `pressureDiffRows`, `foldTradeEvents` leftovers in one decay, catch-up skipped when state didn't load, strategy log on change only) | **Fully offline, no browser** |
| `ops/scripts/chronicle_tests.mjs` | World chronicle (`src/sim/chronicle.js`): `detectFacts` (big haul / arrival / bad trip, hard times, gear upgrade, gold milestone once per peak, focus switch vs same-day rush, new leader with `crownHolder` hysteresis and cargo counted as wealth, shortage/glut when pressure crosses `marketShift`), `writeHeadline` (names, deterministic varied wording, no `undefined`), `chronicleDay` (ranked, one per kind, capped, quiet filler), `simulateTraders({chronicle:true})` (one paper per day, replay, varied month, economy unchanged), `chronicle_report` CLI; live editions: `advanceSnapshot`, `nextEdition` (numbering, cap, junk-proof, deterministic), `readEditions` sanitising; wiring checks for the ticker load/PATCH and the game board | **Fully offline, no browser** |
| `ops/scripts/world3d_tests.mjs` | Pure helpers of the three.js renderer (`src/world3d_core.js`): tile→ground/prop mapping, camera rig framing, sun arc, building palette parity with `main.js`, renderer preference, walk-cycle easing (`strideAmp`; characters only stride while really moving) | **Fully offline, no browser** (loads the module via a `data:` import) |
| `ops/scripts/qa_selftest.mjs` | Playwright: desktop (1280×720) + mobile (iPhone 12), waits for `window.__QA.status='pass'`. `chronicle-board`: injected editions show newest-first on the contracts board, markup stays text (`__QA.api.setChronicle`). Also `renderer-3d` (3D boots on SwiftShader, non-blank frame, w2s↔s2w round trip, real click paths to the clicked tile) and `renderer-2d-optout` (`?r=2d`) | Requires Playwright + chromium; auto-starts server on port 8080; `QA_URL` env overrides |
| `ops/scripts/qa_city_walk.mjs` | Teleports player into cities, performs random click-move sequences, checks bounds | Requires Playwright + `window.__QA.api` |
| `ops/scripts/qa_gameplay_sim.mjs` | Measures trade cycles to reach endgame (gear maxed + rep 7 + 500g) | Requires Playwright + `window.__QA.api` |
| `ops/scripts/qa_mobile_dialog_layout.mjs` | Checks modal proportions on iPhone 12; saves screenshots to `ops/screenshots/` | Requires Playwright |
| `ops/scripts/qa_player_speed.mjs` | Verifies player move speed ≈90 px/sec ±20%, faster than fastest trader | Requires Playwright |
| `ops/scripts/qa_player_sim.mjs` | **Autonomous player simulation for issue discovery.** Plays the real game like a human through `window.__QA.api` — walks city-to-city with the game's A* auto-nav, reads live market prices off the DOM, trades on margin, mines to recover when broke, buys gear when flush — while detectors flag **stuck** (auto-nav freezes, economic softlock), **balance** (negative gold, runaway wealth, bankruptcy), and **qol** (dead-click loops, event theme-integrity) issues. Emits a grouped findings report; exits non-zero on any high-severity find. `npm run qa:player-sim -- --steps 4000 --seed 7 [--pretty] [--json]`. Decision/detector logic is the offline-tested `lib/player_ai.mjs`. | Requires Playwright + `window.__QA.api`; auto-starts server on 8080; `QA_URL`/argv override; `PW_EXECUTABLE_PATH` env picks a pre-provisioned browser |
| `ops/scripts/lib/player_ai.mjs` | Pure brain for the player-sim: `decideAction(obs)` (human-greedy trade/mine/gear policy), `detectStuck`/`detectBalance`/`detectQoL`/`runDetectors`, and `ITEM_ORDER`/`CITIES` mirrored from `src/main.js`. Deterministic; no browser. | **Fully offline** — unit-tested by `player_sim_tests.mjs` |

### Deploy pipeline

| Script | What it does | Constraints |
|---|---|---|
| `ops/scripts/deploy.sh` | `bump_version` → commit → `git push -u origin <branch>` (3-retry backoff) → poll `pages_check` up to 90s | Requires network + git push access |
| `ops/scripts/pages_check.mjs` | Fetches live GitHub Pages, validates version in HTML build tag + loader. Arg: version string (required). | Requires network; queries `https://llucky248-eng.github.io/charter-road/` |
| `ops/scripts/screenshot_pages.mjs` | Takes desktop + mobile screenshots of live Pages → `ops/artifacts/v<version>/` | Requires Playwright + network; arg: version string (required) |

### Mining simulation (offline, deterministic)

The redesigned mining economy is a pure function of world state — no browser, no DB.

| Script | What it does | Constraints |
|---|---|---|
| `ops/scripts/lib/mining.mjs` | Pure module: 2 mining sites (`MINE_SITES`), metal variants (`METALS`: copper/silver) with rarity-based prices, per-city multipliers (`METAL_CITY_MULTS`), NPC+player production, trader+player shipping, and `simulateMiningEconomy({days,seed,player})`. **Pricing + site constants mirror `src/main.js` + `world_service.mjs`. `mining_tests.mjs` checks `mining.mjs` against `world_service.mjs` (metal prices) and `src/main.js` (site coords/hubs); `economy_parity_test.mjs` checks `main.js`↔`world_service`. Edit all copies together.** | **Fully offline; no `Date.now`/`Math.random`** |
| `ops/scripts/mining_report.mjs` | Headless `--days N` JSON economy report. `npm run mining:report -- --days 30 --seed 7 [--pretty] [--player <siteId> --swings K --ships K]` | **Fully offline, no browser** |

In the live game (`src/main.js`): the two sites are carved onto the map as taggable
ore veins, `playerMineNode` drops the site's metal variant, and copper/silver are
real market goods (cheapest at their hub city, dearer elsewhere) so server traders
and the player both ship them for profit.

### 3D world renderer (three.js)

The world (terrain, walls, buildings, trees, water, carriages, characters) is drawn by
three.js; the HUD, minimap and menus stay on the 2D canvas, which sits transparent on top.

| File | What it does |
|---|---|
| `src/world3d.js` | ES module, dynamically imported by `main.js` (`boot3D`). `createWorld3D(host, core)` (main.js passes the `?v=`-versioned `world3d_core.js`, so there is one copy per build) → `{render(frame), project, projectBillboard, unproject, stats, dispose}`. Ground is painted lazily per 32×32-tile chunk **with `main.js`'s own `drawTile` art**; walls/trees/hills are instanced props; buildings come from `cityBuildings` slots; people are cel-shaded 3D characters built from `characterParts` (other online players are still billboards). |
| `src/world3d_core.js` | Pure helpers (no three/DOM) — unit-tested by `world3d_tests.mjs`. City life is planned here too: `findTileRooms` (walled rooms that aren't slots, e.g. the bank → real 3D buildings), `planCityDecor` (lamps, fountain, stalls, benches, trees, flowers, crates, pennants — never on roads/gates/footprints/door steps), `townsfolkRoutes`/`walkerAt` (decorative walkers on city roads; not tappable, not game entities). `characterParts(look)` is the one 3D character rig for the player, NPCs and townsfolk (same body/size for everyone; hats per role; merchant kit only for the player) — `main.js` sends looks (`_playerChibiOpts`, `_NPC_STYLE_OPTS`), not painters. In 2D both are drawn at the shared `FIGURE_SCALE`. The overworld is dressed here too, visual only (the tile map is never changed): `terrainCategory`/`terrainColor`/`vnoise` drive the organic ground painter (wilderness painted per pixel with noise-blended borders; city tiles keep `drawTile` art), `hillDepthMap`/`cornerHeight` raise hill ranges into terrain (corners touching any walkable tile stay at 0, so nothing walkable changes height), `bridgeAt` finds river crossings, `wildDecorFor` places wilderness props (fields, reeds, lilies, forest-edge trees, pines, knolls, boulders, rare windmills). `strideAmp(prev, walking, dt)` eases the walk cycle in and out (no leg snap on start/stop); `syncCharacter` only strides above `WALK_MIN_SPEED` of real movement, so nobody walks in place against a wall or behind a menu. AI trader wagons carry `t.facing` (set as they move and on server sync) so both renderers point them the way they drive. `carriageStruggle(kind, t)` makes the 3D carriage sink and rock in swamp and lurch in forest (main.js sends `frame.player.struggle`; the 2D overlay adds the mud/leaf particles). Building palette, ore colours and carriage `HORSE_PAL`/`WAGON_PAL` mirror `main.js` (tests enforce parity — edit both together). |
| `vendor/three/r170/three.module.min.js` | three.js r170, vendored (no CDN at runtime). The revision is in the path so an upgrade is a new URL — put a new version in a new folder. |

Rules: world-anchored overlays and tap input must go through `w2s`/`w2sLift`/`s2w` in `main.js`,
never `x - camera.x`, or they drift in 3D. `?r=2d` opts out (remembered in `localStorage`
`cr_renderer`; `?r=3d` restores); missing WebGL2 or a runtime three.js error falls back to 2D.
`__QA.renderer()` reports `pending|active|off|failed` + scene stats. Keep `#world3d`, `#game` and `#ui-root`
without z-index: as positioned siblings they stack in DOM order, so HTML dialogs stay clickable
(`renderer-3d` QA checks this). CI syntax-checks these modules (and `src/sim/trader_core.js`, `src/sim/chronicle.js`) with `node --input-type=module --check`.

### AI trader brain (shared, deterministic)

| File | What it does |
|---|---|
| `src/sim/trader_core.js` | The one route-picker for AI traders (`decideRoute` with aggressive / cautious / opportunist personalities, optional `crowd` anti-herding filter — only the browser fallback passes it today). Routes are scored in **gold per minute** (travel + mean city rest) with units capped by the trader's `gold`, so traders never pick cargo they can't afford. Also `ROUTE_SECONDS`/`routeSeconds` (the one travel-time table), `makeRng`/`hashSeed`/`traderRng` (seeded RNG) and `cityDwellSeconds`. Pure: callers pass prices, market pressure and an rng in. Used by `world_service.mjs` (real routes) and by `main.js`'s offline fallback (dynamic `import`, `?v=`-versioned; until it loads the fallback waits, and the QA trader check awaits `TRADER_CORE_READY`). `src/sim/package.json` marks the folder as ES modules so Node can import it. |
| `src/sim/chronicle.js` | **World chronicle**: turns one simulated day (trader snapshots before/after, the day's trips and rescues, market pressure) into up to 3 newspaper headlines. `detectFacts(prev, next, {trips, rescues})` → facts; `chronicleDay({day, facts, seed, names, traders})` ranks them (one per kind) and words them via `writeHeadline` (template picked by `hashSeed(seed, day, kind, subject)`). `crownHolder` keeps the "richest trader" crown until a challenger is `crownMargin` (10%) richer. Thresholds in `CHRONICLE_RULES`. Pure, no clock/random; `simulateTraders({ chronicle: true })` adds a `chronicle` array (off by default, so the trader report is unchanged). **Live:** each `world_service` tick that catches up writes one edition with `nextEdition(stored, {traders, pressure, trips, rescues, at, seed, names})` to `world_state.chronicle` (`{ editions: [{edition, at, headlines}] (newest 12, `CHRONICLE_LIVE`), last: snapshot }`; added 2026-12-15, `ops/multiplayer_migration.sql` §7, 64 KB `CHECK` cap). Trips come from the same `tripProbe`/`newTrips` as `simulateTraders`. The game loads `chronicle.js` (`?v=`-versioned, `CHRONICLE_CORE`), reads the column in its world_state sync, shows the newest 2 editions in a **📰 Road Chronicle** section of every city's contracts board (`chronicleBoardHtml`) and toasts a new edition. `world_state` is publicly writable, so the column is only read through `readEditions` (shape-checked, 160-char cap) and escaped; QA `chronicle-board` checks this. A wording whose place is unknown (`from: null`) is skipped. |
| `ops/scripts/chronicle_report.mjs` | Headless gazette: `npm run chronicle:report -- --days 30 --seed 7 [--text] [--pretty] [--no-pressure]`. JSON `{days, seed, pressureFeedback, chronicle:[{day, headlines:[{kind, text}]}]}`; `--text` prints it as readable lines. |
| `ops/scripts/trader_report.mjs` | Headless `--days N` JSON trader report: per-trader gold/profit/trips/gear, item trip shares, top routes, diversity (`distinctItems`, `topItemShare`, `hhi` — loaded trips only), stranded `rescues` and `emptyTrips` per trader, `strategy` (`switches`, `herds`). `npm run traders:report -- --days 30 --seed 7 [--pretty] [--no-pressure]`. Wraps `simulateTraders({days, seed, pressure})` in `world_service.mjs`: neutral start (no events/pressure/drift/discount), 90 simulated seconds per game-day, module state restored afterwards. Market pressure is on by default: every 300 simulated seconds trade events are folded in by `aggregatePressure` (constants in `PRESSURE_AGG`: 0.002/unit, ±0.15 clamp, 0.85 decay; `trader_tests` checks them against SQL `aggregate_economy()` in `ops/supabase_schema.sql`). **Live, the world ticker aggregates pressure itself** each tick (`aggregateMarketPressure` → pure `foldTradeEvents`): it reads `trade_events` past a watermark stored in `world_state.contract_regen.__agg_last_event_id` (`readAggWatermark`/`writeAggWatermark`; a non-integer value re-initialises) and upserts changed rows; the first run skips the old backlog. The database also had its own **pg_cron jobs** — `world-tick` (job 1, `SELECT world_tick()` every 10 min: an old SQL trader ticker that wrote `world_traders`, `market_economy`, `trade_events`) and `economy-aggregate` (job 2, `SELECT aggregate_economy()` hourly). They fought this ticker (drained reset traders, rewrote the pressure marker) and were **paused on 2026-10-29** (`cron.alter_job(…, active := false)`; functions kept). Don't re-enable them while `world_service.mjs` is the ticker; check with `select jobid, jobname, active from cron.job;`. The SQL RPC is no longer called (its deployed copy failed on every run); see `ops/RUNBOOK.md`. The report's `market` block gives the pressure range. The trader health guardrails in `trader_tests` run with `pressure: false` (base economy). |

Gear upgrades (`tryGearUpgrade`) require cost + `upgradeReserve(tier)` — enough gold left to fill the new cart with the cheapest goods — so an upgrade never strands a trader. A trader that would still hold `LIVING_COSTS.comfort` after paying skips the payback check.

**Trip profit** (`profit_history`, `total_profit`) is revenue minus what the cargo cost at departure (`cargo_cost`, a `world_traders` column; NULL on old rows falls back to an estimate). It used to re-price the cargo at the source on arrival, which hid ~64% of real profit and showed 21% of trips as losses (4% really were); strategy reviews, cautious route picks and gear payback all read it. `trader_tests` audits every trip against the gold it really moved.

**Gold sink:** on every arrival a trader pays living costs, `livingCost(gold)` = 3% of the gold above a 3000g comfort line (`LIVING_COSTS`). The gold leaves the economy (not paid to a treasury). Without it, live traders hoarded ~140k gold in five days; now wealth levels off near comfort + trip profit / rate (a few thousand). The report gives `livingCosts` per trader and in `totals`; live runs log it per trader.

Strategy reviews (`reviewStrategy`, scored by `focusScores`) share a live `focus` board within a tick, so traders reviewing in the same tick see each other's new picks instead of all diving into the same "uncontested" item; a niche pivot must also beat the current focus by `FOCUS_SWITCH_MARGIN` (25%) unless the current item is crowded, and copying the leader is skipped when 2+ traders already hold its item. Live ticks review traders in id order (deterministic). The stranded rescue fires when a trader can't afford one unit of the cheapest *profitable* cargo from its city (`stuckRescueGold`), not just the global cheapest unit — the old bar left live traders shuttling empty carts forever. The report's `strategy` block counts focus `switches` and same-step `herds`.

**Supabase free-plan budget** (500 MB DB, ~5 GB/month egress; API requests are not capped): a live run makes the same handful of requests however long it catches up (one fewer than before: trader trade events are no longer inserted). Trader trades are folded into pressure in memory (`advanceTraders` → `aggregatePressure`) and are **not** inserted into `trade_events`; only player trades add rows there (prune them by hand, see `ops/RUNBOOK.md`). `trader_strategy_log` stores focus *changes* only. `simulateTraders` and the live tick share the same `advanceTraders` stepping loop.

`world_service.mjs`'s `tickTrader(t, elapsed, { nowIso, peers })` is exported and deterministic: random choices come from `traderRng` (world seed + day + trader id + trip count), timestamps from `nowIso`, and `main()` is the only place that reads the clock. Other world systems (events, treasury) still use `Math.random`/`new Date()`; pressure aggregation takes `nowIso` from `main()`.

### Simulation (Supabase-backed — requires network)

These scripts **cannot run in an offline container**. All require `SUPABASE_URL` + `SUPABASE_KEY` env vars.

| Script | What it does |
|---|---|
| `ops/scripts/world_service.mjs` | Cron world ticker: ticks AI traders, market drift, hunger, bank solvency, events, contracts. Exports economy constants consumed by `economy_parity_test.mjs`. **Hardcoded anon key (`SUPABASE_KEY` default near the top of the file) — confirm RLS is on before committing.** Run once with `RESET_TRADERS=1` (or `--reset-traders`) to re-seed every AI trader to a fresh state (`makeSeedTrader`) — use after an economy rebalance so traders re-learn routes instead of carrying stale gold/gear/strategy state. |
| `ops/scripts/trade_sim.mjs` | Tests trading strategies over N days, finds profitable routes, flags balance issues. Mirrors trade-goods economy from `src/main.js`; dominance verdict uses the same item-lane metric as `balance_regression_test.mjs`. |

### Code generation (optional network)

| Script | What it does | Constraints |
|---|---|---|
| `ops/scripts/generate_npc_dialogue.mjs` | Generates `assets/npc_dialogue.json` via OpenAI API; falls back to hardcoded lines if no key. Args: `--date YYYY-MM-DD`, `--out <path>`. | `OPENAI_API_KEY` env optional; `NPC_MODEL` env (default `gpt-5.2-mini`) |

### CI workflows

| File | Triggers | Jobs |
|---|---|---|
| `.github/workflows/test.yml` | `push` (all branches), `pull_request` | **test**: Node 24, lint + `npm run test:unit`; **enforce-test-first**: PR-only, blocks merge if `src/main.js` changed without touching a test file; **qa**: PR + main, Playwright chromium |
| `.github/workflows/world-sim.yml` | Cron every 5 min + manual dispatch | **tick**: runs `world_service.mjs` with Supabase secrets (`concurrency: world-sim`, one tick at a time). GitHub runs the 5-min schedule only ~5×/day in practice, so each run **catches up** the real gap since the last one (`catchUpSeconds`, capped at 8h) in memory via `advanceTraders`. |

### Git hook

`ops/scripts/hooks/pre-commit` — blocks a commit where `src/main.js` is staged but `index.html` version doesn't match. Install once with `npm run setup`. Uses POSIX `sed` (works on macOS + Linux).

## Version source of truth

`NPC_DIAG_BUILD` in `src/main.js` is the authoritative version.
`ops/scripts/bump_version.mjs` updates all three locations atomically:
- `src/main.js` — `NPC_DIAG_BUILD` + `version:`
- `index.html` — `HTML build:` tag + dynamic loader fallback `'?v=X.Y.Z'`

Never edit versions manually.
