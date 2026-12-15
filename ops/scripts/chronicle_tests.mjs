#!/usr/bin/env node
/**
 * World chronicle tests — daily headlines written from the simulation.
 *
 * src/sim/chronicle.js turns what happened in the world on one day (trader
 * snapshots before/after, the day's trips and rescues, market pressure) into a
 * few newspaper headlines. It must be a pure function of world state: same
 * input, same words, no clock and no Math.random.
 *
 * Fully offline, no browser.
 */

import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { failed++; console.log(`  ✗ ${name}\n      ${e.message}`); }
}
function assert(cond, msg) { if (!cond) throw new Error(msg); }
function assertEqual(a, b, msg) {
  if (a !== b) throw new Error(`${msg}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);
}

function withNoClock(fn) {
  const RealDate = Date;
  const realRandom = Math.random;
  class TrapDate extends RealDate {
    constructor(...args) {
      if (args.length === 0) throw new Error('new Date() called inside chronicle logic');
      super(...args);
    }
    static now() { throw new Error('Date.now() called inside chronicle logic'); }
  }
  Math.random = () => { throw new Error('Math.random() called inside chronicle logic'); };
  globalThis.Date = TrapDate;
  try { return fn(); }
  finally { Math.random = realRandom; globalThis.Date = RealDate; }
}

const ch = await import('../../src/sim/chronicle.js');
const ws = await import('./world_service.mjs');

const NAMES = {
  items: { grain: 'Grain', silver: 'Silver Ore', ink: 'Demon Ink' },
  cities: { ashport: 'Ashport', ironholt: 'Ironholt', valdenmere: 'Valdenmere' },
};
const trader = (id, name, gold, gearTier = 0, focus = null) => ({ id, name, gold, gearTier, focus });
const snap = (day, traders, pressure = {}) => ({ day, traders, pressure });
const kinds = facts => facts.map(f => f.kind).sort();

// ── Module shape ────────────────────────────────────────────────────────────
console.log('\nchronicle: module');

test('exports detectFacts, chronicleDay, writeHeadline, crownHolder and CHRONICLE_RULES', () => {
  for (const k of ['detectFacts', 'chronicleDay', 'writeHeadline', 'crownHolder']) assertEqual(typeof ch[k], 'function', k);
  assert(ch.CHRONICLE_RULES && typeof ch.CHRONICLE_RULES === 'object', 'CHRONICLE_RULES');
});

test('chronicle.js uses no clock, no Math.random and no DOM', () => {
  const src = readFileSync(join(ROOT, 'src/sim/chronicle.js'), 'utf8');
  assert(!/Math\.random\(/.test(src), 'Math.random');
  assert(!/Date\.now\(|new Date\(/.test(src), 'clock');
  assert(!/\b(document|window)\./.test(src), 'DOM');
});

// ── detectFacts ─────────────────────────────────────────────────────────────
console.log('\nchronicle: detectFacts');

test('a quiet day with nothing notable gives no facts', () => {
  const a = snap(1, [trader('a', 'Ann', 100), trader('b', 'Bo', 90)]);
  const b = snap(2, [trader('a', 'Ann', 104), trader('b', 'Bo', 92)]);
  assertEqual(ch.detectFacts(a, b, { trips: [], rescues: [] }).length, 0, 'facts');
});

test('gear upgrade, milestone and new leader are spotted', () => {
  const a = snap(4, [trader('a', 'Ann', 900, 1), trader('b', 'Bo', 950, 1)]);
  const b = snap(5, [trader('a', 'Ann', 1100, 2), trader('b', 'Bo', 960, 1)]);
  const facts = ch.detectFacts(a, b, { trips: [], rescues: [] });
  assertEqual(kinds(facts).join(), 'milestone,new_leader,upgrade', 'kinds');
  const up = facts.find(f => f.kind === 'upgrade');
  assertEqual(up.trader, 'a', 'upgrade trader'); assertEqual(up.tier, 2, 'upgrade tier');
  assertEqual(facts.find(f => f.kind === 'milestone').amount, 1000, 'milestone amount');
  const lead = facts.find(f => f.kind === 'new_leader');
  assertEqual(lead.trader, 'a', 'leader'); assertEqual(lead.previous, 'b', 'previous leader');
});

test('the crown only changes hands on a clear overtake, counting cargo as wealth', () => {
  const m = ch.CHRONICLE_RULES.crownMargin;
  const list = [trader('a', 'Ann', 100), trader('b', 'Bo', Math.floor(100 * m) - 1)];
  assertEqual(ch.crownHolder('a', list), 'a', 'a narrow lead keeps the holder');
  list[1].gold = Math.ceil(100 * m) + 1;
  assertEqual(ch.crownHolder('a', list), 'b', 'a clear lead takes the crown');
  const buying = [{ ...trader('a', 'Ann', 20), worth: 220 }, trader('b', 'Bo', 150)];
  assertEqual(ch.crownHolder('a', buying), 'a', 'gold spent on cargo still counts');
  assertEqual(ch.crownHolder(null, buying), 'a', 'no holder yet: the richest');
  const a = { ...snap(3, [trader('a', 'Ann', 100), trader('b', 'Bo', 105)]), leader: 'a' };
  const b = { ...snap(4, [trader('a', 'Ann', 100), trader('b', 'Bo', 105)]), leader: 'a' };
  assertEqual(ch.detectFacts(a, b, { trips: [], rescues: [] }).length, 0, 'no new leader news while the crown stays');
});

test('a milestone is only news the day it is first crossed', () => {
  const a = snap(5, [trader('a', 'Ann', 1100)]);
  const b = snap(6, [trader('a', 'Ann', 1300)]);
  assert(!kinds(ch.detectFacts(a, b, { trips: [], rescues: [] })).includes('milestone'), 'no repeat');
});

test('the best haul and the worst loss of the day are reported, small trips are not', () => {
  const a = snap(2, [trader('a', 'Ann', 100), trader('b', 'Bo', 100)]);
  const b = snap(3, [trader('a', 'Ann', 100), trader('b', 'Bo', 100)]);
  const R = ch.CHRONICLE_RULES;
  const trips = [
    { trader: 'a', from: 'ironholt', to: 'ashport', item: 'silver', profit: R.bigHaul + 40, empty: false },
    { trader: 'a', from: 'ashport', to: 'ironholt', item: 'grain', profit: R.bigHaul + 5, empty: false },
    { trader: 'b', from: 'ashport', to: 'valdenmere', item: 'grain', profit: R.badTrip - 10, empty: false },
    { trader: 'b', from: 'valdenmere', to: 'ashport', item: 'grain', profit: 3, empty: false },
  ];
  const facts = ch.detectFacts(a, b, { trips, rescues: [] });
  const hauls = facts.filter(f => f.kind === 'big_haul');
  assertEqual(hauls.length, 1, 'one haul per day');
  assertEqual(hauls[0].profit, R.bigHaul + 40, 'best haul');
  assertEqual(hauls[0].item, 'silver', 'haul item');
  const losses = facts.filter(f => f.kind === 'bad_trip');
  assertEqual(losses.length, 1, 'one loss');
  assertEqual(losses[0].trader, 'b', 'loss trader');
});

test('without a big haul, the best ordinary trip is small arrival news', () => {
  const a = snap(2, [trader('a', 'Ann', 100)]);
  const b = snap(3, [trader('a', 'Ann', 100)]);
  const trips = [
    { trader: 'a', from: 'ashport', to: 'ironholt', item: 'grain', profit: 12, empty: false },
    { trader: 'a', from: 'ironholt', to: 'ashport', item: 'silver', profit: 20, empty: false },
    { trader: 'a', from: 'ashport', to: 'ironholt', item: 'ink', profit: 900, empty: true },
  ];
  const facts = ch.detectFacts(a, b, { trips, rescues: [] });
  assertEqual(kinds(facts).join(), 'arrival', 'kinds');
  assertEqual(facts[0].item, 'silver', 'best loaded trip');
  assert(facts[0].weight < ch.CHRONICLE_RULES.bigHaul, 'arrival is light news');
  const losing = ch.detectFacts(a, b, { trips: [{ ...trips[0], profit: -3 }], rescues: [] });
  assertEqual(losing.length, 0, 'a small loss is not news');
});

test('a stranded rescue is hard-times news', () => {
  const a = snap(2, [trader('a', 'Ann', 10)]);
  const b = snap(3, [trader('a', 'Ann', 30)]);
  const facts = ch.detectFacts(a, b, { trips: [], rescues: ['a'] });
  assertEqual(kinds(facts).join(), 'hard_times', 'kinds');
});

test('one focus change is a switch; two traders turning to one item is a rush', () => {
  const a = snap(7, [trader('a', 'Ann', 300, 0, 'grain'), trader('b', 'Bo', 300, 0, 'ink'), trader('c', 'Cy', 300, 0, 'grain')]);
  const one = snap(8, [trader('a', 'Ann', 300, 0, 'silver'), trader('b', 'Bo', 300, 0, 'ink'), trader('c', 'Cy', 300, 0, 'grain')]);
  assertEqual(kinds(ch.detectFacts(a, one, { trips: [], rescues: [] })).join(), 'focus_switch', 'single switch');
  const two = snap(8, [trader('a', 'Ann', 300, 0, 'silver'), trader('b', 'Bo', 300, 0, 'silver'), trader('c', 'Cy', 300, 0, 'grain')]);
  const facts = ch.detectFacts(a, two, { trips: [], rescues: [] });
  assertEqual(kinds(facts).join(), 'rush', 'rush replaces the separate switches');
  assertEqual(facts[0].item, 'silver', 'rush item');
  assertEqual(facts[0].traders.length, 2, 'rush traders');
});

test('a first focus pick is not a switch', () => {
  const a = snap(1, [trader('a', 'Ann', 100, 0, null)]);
  const b = snap(2, [trader('a', 'Ann', 100, 0, 'grain')]);
  assertEqual(ch.detectFacts(a, b, { trips: [], rescues: [] }).length, 0, 'facts');
});

test('market pressure crossing the shift line is a shortage or glut, once', () => {
  const R = ch.CHRONICLE_RULES;
  const hi = R.marketShift + 0.01;
  const t = [trader('a', 'Ann', 100)];
  const a = snap(3, t, { 'ashport:grain': 0.01, 'ironholt:silver': 0 });
  const b = snap(4, t, { 'ashport:grain': hi, 'ironholt:silver': -hi });
  const facts = ch.detectFacts(a, b, { trips: [], rescues: [] });
  assertEqual(kinds(facts).join(), 'glut,shortage', 'kinds');
  const s = facts.find(f => f.kind === 'shortage');
  assertEqual(s.city, 'ashport', 'shortage city'); assertEqual(s.item, 'grain', 'shortage item');
  const c = snap(5, t, { 'ashport:grain': hi + 0.02, 'ironholt:silver': -hi });
  assertEqual(ch.detectFacts(b, c, { trips: [], rescues: [] }).length, 0, 'no repeat while it stays past the line');
});

// ── Headlines ───────────────────────────────────────────────────────────────
console.log('\nchronicle: headlines');

const ctx = { seed: 7, day: 5, names: NAMES, traders: { a: 'Ann', b: 'Bo' } };

test('writeHeadline names the people, goods and places in plain words', () => {
  const text = ch.writeHeadline({ kind: 'big_haul', trader: 'a', from: 'ironholt', to: 'ashport', item: 'silver', profit: 140 }, ctx);
  assert(text.includes('Ann'), `trader name in "${text}"`);
  assert(text.includes('Silver Ore'), `item name in "${text}"`);
  assert(text.includes('140'), `profit in "${text}"`);
  const g = ch.writeHeadline({ kind: 'shortage', city: 'ashport', item: 'grain', pressure: 0.08 }, ctx);
  assert(g.includes('Ashport') && g.includes('Grain'), `city + item in "${g}"`);
});

test('writeHeadline is deterministic and varies its wording', () => {
  const fact = { kind: 'upgrade', trader: 'a', tier: 2 };
  assertEqual(ch.writeHeadline(fact, ctx), ch.writeHeadline(fact, ctx), 'same input, same words');
  const seen = new Set();
  for (let day = 1; day <= 40; day++) seen.add(ch.writeHeadline(fact, { ...ctx, day }));
  assert(seen.size >= 2, `expected more than one wording, got ${[...seen].join(' | ')}`);
});

test('unknown ids fall back to readable words, never "undefined"', () => {
  const text = ch.writeHeadline({ kind: 'big_haul', trader: 'zed', from: 'nowhere', to: 'elsewhere', item: 'widget', profit: 99 }, ctx);
  assert(!/undefined|NaN|null|\[object/.test(text), text);
});

test('a trip with no known origin is worded without one', () => {
  for (let day = 1; day <= 30; day++) {
    for (const kind of ['big_haul', 'arrival', 'bad_trip']) {
      const text = ch.writeHeadline({ kind, trader: 'a', from: null, to: 'ashport', item: 'silver', profit: 90 }, { ...ctx, day });
      assert(!/far town/.test(text), `${kind} day ${day}: "${text}"`);
    }
  }
});

test('chronicleDay ranks by weight, caps the count and fills a quiet day', () => {
  const facts = [
    { kind: 'focus_switch', trader: 'a', from: 'grain', to: 'silver', weight: 10 },
    { kind: 'new_leader', trader: 'b', previous: 'a', gold: 900, weight: 90 },
    { kind: 'upgrade', trader: 'a', tier: 2, weight: 50 },
    { kind: 'milestone', trader: 'b', amount: 500, weight: 40 },
  ];
  const day = ch.chronicleDay({ day: 5, facts, seed: 7, names: NAMES, traders: ctx.traders, max: 3 });
  assertEqual(day.day, 5, 'day');
  assertEqual(day.headlines.map(h => h.kind).join(), 'new_leader,upgrade,milestone', 'top 3 by weight');
  assert(day.headlines.every(h => typeof h.text === 'string' && h.text.length > 10), 'texts');
  const quiet = ch.chronicleDay({ day: 6, facts: [], seed: 7, names: NAMES, traders: ctx.traders });
  assertEqual(quiet.headlines.length, 1, 'one filler headline');
  assertEqual(quiet.headlines[0].kind, 'quiet', 'quiet kind');
});

// ── simulateTraders integration ─────────────────────────────────────────────
console.log('\nchronicle: simulateTraders({ chronicle: true })');

const sim = (o) => withNoClock(() => ws.simulateTraders(o));

test('no chronicle unless asked (trader report unchanged)', () => {
  assertEqual(sim({ days: 3, seed: 7 }).chronicle, undefined, 'chronicle key');
});

test('one chronicle day per game-day, each with headlines', () => {
  const r = sim({ days: 12, seed: 7, chronicle: true });
  assertEqual(r.chronicle.length, 12, 'days');
  r.chronicle.forEach((d, i) => {
    assertEqual(d.day, i + 1, `day ${i}`);
    assert(d.headlines.length >= 1 && d.headlines.length <= ch.CHRONICLE_RULES.maxHeadlines, `day ${d.day} count`);
  });
});

test('short runs date every arrival inside the run', () => {
  // days=1: the last step is 30s, wholly inside day 1.
  const r = sim({ days: 1, seed: 7, chronicle: true });
  assertEqual(r.chronicle.length, 1, 'one day');
});

test('the chronicle replays word for word', () => {
  const a = JSON.stringify(sim({ days: 20, seed: 3, chronicle: true }).chronicle);
  const b = JSON.stringify(sim({ days: 20, seed: 3, chronicle: true }).chronicle);
  assertEqual(a, b, 'replay');
});

test('a month of news is varied and clean', () => {
  for (const seed of [1, 7, 42]) {
    const r = sim({ days: 30, seed, chronicle: true });
    const all = r.chronicle.flatMap(d => d.headlines);
    const k = new Set(all.map(h => h.kind));
    assert(k.size >= 5, `seed ${seed}: only ${[...k].join(', ')}`);
    const quiet = r.chronicle.filter(d => d.headlines[0].kind === 'quiet').length;
    assert(quiet <= 10, `seed ${seed}: ${quiet} quiet days of 30`);
    const leads = all.filter(h => h.kind === 'new_leader').length;
    assert(leads <= 10, `seed ${seed}: the lead changed ${leads} times in 30 days`);
    for (const h of all) assert(!/undefined|NaN|null|\[object/.test(h.text), `seed ${seed}: "${h.text}"`);
  }
});

test('every day gets its fair share of news (60s steps vs 90s days)', () => {
  // Days are 90s, steps 60s: bucketing by step put 1 step in even days and 2 in odd
  // ones, so even days came out ~3x quieter. Trips are dated by their arrival time.
  const r = sim({ days: 200, seed: 7, chronicle: true });
  const quiet = parity => r.chronicle.filter(d => d.day % 2 === parity && d.headlines[0].kind === 'quiet').length;
  const even = quiet(0), odd = quiet(1);
  assert(even <= odd * 1.6 + 4 && odd <= even * 1.6 + 4, `quiet days: even ${even}, odd ${odd}`);
});

test('the paper quotes one wealth figure: the leader and milestone numbers agree', () => {
  // Ann has most of her wealth in cargo: 200 gold + 1100 of goods.
  const a = snap(4, [{ ...trader('a', 'Ann', 300), worth: 900 }, trader('b', 'Bo', 950)]);
  const b = snap(5, [{ ...trader('a', 'Ann', 200), worth: 1300 }, trader('b', 'Bo', 950)]);
  const facts = ch.detectFacts(a, b, { trips: [], rescues: [] });
  assertEqual(facts.find(f => f.kind === 'new_leader')?.gold, 1300, 'leader worth');
  assertEqual(facts.find(f => f.kind === 'milestone')?.amount, 1000, 'milestone on worth, not purse gold');
});

test('asking for a chronicle does not change the economy', () => {
  const plain = sim({ days: 15, seed: 5 });
  const withNews = sim({ days: 15, seed: 5, chronicle: true });
  delete withNews.chronicle;
  assertEqual(JSON.stringify(withNews), JSON.stringify(plain), 'report');
});

// ── CLI ─────────────────────────────────────────────────────────────────────
console.log('\nchronicle: CLI');

test('chronicle_report prints the simulated chronicle as JSON', () => {
  const r = spawnSync('node', [join(ROOT, 'ops/scripts/chronicle_report.mjs'), '--days', '5', '--seed', '4'], { encoding: 'utf8' });
  assertEqual(r.status, 0, `exit code (stderr: ${r.stderr})`);
  const out = JSON.parse(r.stdout);
  assertEqual(JSON.stringify(out.chronicle), JSON.stringify(sim({ days: 5, seed: 4, chronicle: true }).chronicle), 'chronicle');
});

test('chronicle_report --text prints a readable gazette', () => {
  const r = spawnSync('node', [join(ROOT, 'ops/scripts/chronicle_report.mjs'), '--days', '3', '--seed', '4', '--text'], { encoding: 'utf8' });
  assertEqual(r.status, 0, `exit code (stderr: ${r.stderr})`);
  for (const d of [1, 2, 3]) assert(r.stdout.includes(`Day ${d}`), `Day ${d} in output`);
});

test('chronicle_report rejects bad --days', () => {
  const r = spawnSync('node', [join(ROOT, 'ops/scripts/chronicle_report.mjs'), '--days', '0'], { encoding: 'utf8' });
  assertEqual(r.status, 2, 'exit code');
});

// ── Live editions (world_state.chronicle) ───────────────────────────────────
console.log('\nchronicle: live editions');

const liveTraders = (goldA, goldB, gearA = 0) => [
  { id: 'a', name: 'Ann', gold: goldA, worth: goldA, gearTier: gearA, focus: 'grain' },
  { id: 'b', name: 'Bo', gold: goldB, worth: goldB, gearTier: 0, focus: 'ink' },
];
const edition = (stored, traders, extra = {}) => ch.nextEdition(stored, {
  traders, pressure: {}, trips: [], rescues: [], at: '2026-12-15T10:00:00.000Z', seed: 9, names: NAMES, ...extra,
});

test('advanceSnapshot carries the best worth and the crown forward', () => {
  const s1 = ch.advanceSnapshot(null, { day: 1, traders: liveTraders(100, 90), pressure: {} });
  assertEqual(s1.leader, 'a', 'first leader');
  assertEqual(s1.traders[0].peakWorth, 100, 'peak');
  const s2 = ch.advanceSnapshot(s1, { day: 2, traders: liveTraders(60, 105), pressure: {} });
  assertEqual(s2.traders[0].peakWorth, 100, 'peak kept after a dip');
  assertEqual(s2.leader, 'b', 'clear overtake (105 > 60 × margin)');
});

test('nextEdition starts a chronicle from nothing and numbers editions', () => {
  const e1 = edition(undefined, liveTraders(100, 90));
  assertEqual(e1.editions.length, 1, 'one edition');
  assertEqual(e1.editions[0].edition, 1, 'numbered from 1');
  assertEqual(e1.editions[0].at, '2026-12-15T10:00:00.000Z', 'stamped');
  assert(e1.last && Array.isArray(e1.last.traders), 'keeps the snapshot for next time');
  const e2 = edition(e1, liveTraders(1100, 90, 1), { at: '2026-12-15T14:00:00.000Z' });
  assertEqual(e2.editions[1].edition, 2, 'second edition');
  const kinds2 = e2.editions[1].headlines.map(h => h.kind);
  assert(kinds2.includes('upgrade') && kinds2.includes('milestone'), `news since the last edition: ${kinds2}`);
});

test('nextEdition reports the trips and rescues it was given', () => {
  const e1 = edition(undefined, liveTraders(100, 90));
  const e2 = edition(e1, liveTraders(100, 90), {
    trips: [{ trader: 'a', from: 'ironholt', to: 'ashport', item: 'silver', profit: 120, empty: false }],
    rescues: ['b'],
  });
  const kinds = e2.editions[1].headlines.map(h => h.kind);
  assert(kinds.includes('big_haul') && kinds.includes('hard_times'), `kinds ${kinds}`);
  assert(e2.editions[1].headlines.some(h => h.text.includes('Ann') && h.text.includes('Silver Ore')), 'names from the snapshot');
});

test('nextEdition keeps only the newest editions', () => {
  let st;
  for (let i = 0; i < ch.CHRONICLE_LIVE.keepEditions + 5; i++) st = edition(st, liveTraders(100 + i, 90));
  assertEqual(st.editions.length, ch.CHRONICLE_LIVE.keepEditions, 'capped');
  assertEqual(st.editions.at(-1).edition, ch.CHRONICLE_LIVE.keepEditions + 5, 'numbering continues');
});

test('nextEdition survives junk in the stored column (it is publicly writable)', () => {
  for (const junk of [null, 'x', 42, [], { editions: 'no', last: 7 }, { editions: [null, { edition: 'x' }], last: { traders: 'no' } }]) {
    const st = edition(junk, liveTraders(100, 90));
    assertEqual(st.editions.length, 1, `junk ${JSON.stringify(junk)}`);
  }
});

test('nextEdition is deterministic', () => {
  const a = JSON.stringify(edition(edition(undefined, liveTraders(100, 90)), liveTraders(400, 90, 1)));
  const b = JSON.stringify(edition(edition(undefined, liveTraders(100, 90)), liveTraders(400, 90, 1)));
  assertEqual(a, b, 'same input, same edition');
});

test('a junk edition number cannot freeze the numbering', () => {
  const junk = { editions: [{ edition: 2 ** 53, headlines: [{ kind: 'x', text: 'spam' }] }, { edition: 1e300, headlines: [{ kind: 'x', text: 'spam' }] }] };
  assertEqual(ch.readEditions(junk).length, 0, 'absurd edition numbers dropped');
  const st = edition(junk, liveTraders(100, 90));
  assertEqual(st.editions.at(-1).edition, 1, 'numbering restarts');
});

test('a forged best-worth cannot silence milestones forever', () => {
  const forged = { editions: [], last: { traders: [{ id: 'a', name: 'Ann', gold: 100, peakWorth: 1e12 }, { id: 'b', name: 'Bo', gold: 90 }] } };
  const st = edition(forged, liveTraders(1100, 90));
  assert(st.editions.at(-1).headlines.some(h => h.kind === 'milestone'), `milestone still reported: ${JSON.stringify(st.editions.at(-1).headlines)}`);
});

test('skipQuiet: a tick with nothing to report adds no edition but moves the snapshot on', () => {
  const e1 = edition(undefined, liveTraders(100, 90), { trips: [{ trader: 'a', from: 'ashport', to: 'ironholt', item: 'grain', profit: 15, empty: false }] });
  const e2 = edition(e1, liveTraders(101, 90), { skipQuiet: true });
  assertEqual(e2.editions.length, 1, 'no quiet edition stored');
  assertEqual(e2.last.traders[0].gold, 101, 'snapshot updated');
  const e3 = edition(e2, liveTraders(101, 90));
  assertEqual(e3.editions.at(-1).headlines[0].kind, 'quiet', 'without skipQuiet a quiet edition is written');
});

test('readEditions returns clean editions, newest first', () => {
  let st;
  for (let i = 0; i < 4; i++) st = edition(st, liveTraders(100 + 300 * i, 90));
  const read = ch.readEditions(st, 2);
  assertEqual(read.length, 2, 'limit');
  assertEqual(read[0].edition, 4, 'newest first');
  assert(read[0].headlines.length >= 1, 'headlines');
});

test('readEditions drops or trims anything malformed', () => {
  const long = 'x'.repeat(1000);
  const stored = { editions: [
    null, 'junk', { edition: 'two' },
    { edition: 3, at: 5, headlines: [{ kind: 'quiet', text: 'ok' }, { text: 12 }, null, { kind: 'big_haul', text: long }] },
    { edition: 4, at: '2026-12-15T10:00:00Z', headlines: 'nope' },
  ] };
  const read = ch.readEditions(stored);
  assertEqual(read.length, 1, 'only edition 3 has headlines');
  assertEqual(read[0].at, null, 'non-string time dropped');
  assertEqual(read[0].headlines.length, 2, 'bad headlines dropped');
  assert(read[0].headlines[1].text.length <= ch.CHRONICLE_LIVE.maxTextLength, 'long text trimmed');
  assertEqual(ch.readEditions(null).length, 0, 'null');
  assertEqual(ch.readEditions({ editions: new Array(50).fill({ edition: 1, headlines: [{ kind: 'q', text: 't' }] }) }).length,
    ch.CHRONICLE_LIVE.keepEditions, 'never more than keepEditions');
});

// ── Wiring (live ticker + game) ─────────────────────────────────────────────
console.log('\nchronicle: wiring');

const wsSrc = readFileSync(join(ROOT, 'ops/scripts/world_service.mjs'), 'utf8');
const mainSrc = readFileSync(join(ROOT, 'src/main.js'), 'utf8');

test('the world ticker loads and saves world_state.chronicle', () => {
  const load = wsSrc.slice(wsSrc.indexOf('async function loadWorldState'), wsSrc.indexOf('// The id of the newest trade event'));
  assert(/select=[^'"]*\bchronicle\b/.test(load), 'loadWorldState selects chronicle');
  const main = wsSrc.slice(wsSrc.indexOf('async function main()'));
  assert(/nextEdition\(/.test(main), 'main() writes an edition');
  assert(/chronicle:\s/.test(main.slice(main.indexOf("world_state?id=eq.main"))), 'the world_state PATCH carries chronicle');
});

test('a trader reset starts the chronicle snapshot afresh', () => {
  const main = wsSrc.slice(wsSrc.indexOf('async function main()'));
  const reset = main.slice(main.indexOf('if (RESET_TRADERS ||'), main.indexOf('} else {', main.indexOf('if (RESET_TRADERS ||')));
  assert(/last:\s*null/.test(reset) || /chronicleReset/.test(reset), 'reset path clears the stored chronicle snapshot');
  assert(/skipQuiet:\s*true/.test(main), 'live ticks skip quiet editions');
});

test('the live catch-up and simulateTraders record trips the same way', () => {
  const main = wsSrc.slice(wsSrc.indexOf('async function main()'));
  const sim = wsSrc.slice(wsSrc.indexOf('function simulateTraders'), wsSrc.indexOf('function buildTraderReport'));
  for (const [name, body] of [['main', main], ['simulateTraders', sim]]) {
    assert(/tripProbe\(/.test(body) && /newTrips\(/.test(body), `${name} uses tripProbe/newTrips`);
  }
});

test('the game reads the chronicle through readEditions and escapes it', () => {
  assert(/world_state\?id=eq\.main&select=[^`'"]*\bchronicle\b/.test(mainSrc), 'world_state sync selects chronicle');
  assert(/sim\/chronicle\.js\?v=/.test(mainSrc), 'chronicle.js loaded with the build version');
  assert(/readEditions\(/.test(mainSrc), 'uses readEditions');
  const board = mainSrc.slice(mainSrc.indexOf('function chronicleBoardHtml'));
  assert(board.length > 0 && /htmlEscape\(h\.text\)/.test(board.slice(0, 1500)), 'headline text is escaped');
});

console.log(`\nResults: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
