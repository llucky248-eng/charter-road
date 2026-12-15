// World chronicle: a few newspaper headlines per game-day, written from what
// the simulation did that day. Shared by the headless report
// (ops/scripts/chronicle_report.mjs via world_service.simulateTraders) and,
// later, the live ticker and the in-game news board.
//
// Pure: no DOM, no network, no clock, no Math.random. Wording is picked with a
// hash of (seed, day, kind, subject), so the same day always reads the same.
// Unit-tested by ops/scripts/chronicle_tests.mjs.
//
// Inputs:
//   snapshot = { day, leader?, traders: [{ id, name, gold, worth?, peakWorth?, gearTier, focus }], pressure: { 'city:item': p } }
//   worth = gold + what the cargo on board cost (defaults to gold): every wealth
//   figure in the paper (leader, milestones) is worth. leader = crownHolder().
//   dayLog   = { trips: [{ trader, from, to, item, profit, empty }], rescues: [traderId, …] }

import { hashSeed } from './trader_core.js';

export const CHRONICLE_RULES = {
  bigHaul: 50,                              // trip profit that makes the paper
  badTrip: -20,                             // trip loss that makes the paper
  milestones: [250, 500, 1000, 2500, 5000, 10000],
  marketShift: 0.06,                        // |pressure| that counts as a shortage / glut
  crownMargin: 1.1,                         // a challenger must be 10% richer to take the lead
  maxHeadlines: 3,
};

// ── Facts ───────────────────────────────────────────────────────────────────

const byId = list => Object.fromEntries((list || []).map(t => [t.id, t]));

const worthOf = t => t.worth ?? t.gold;

// Richest trader (ties go to the first in list order, so it is stable).
function leaderOf(traders) {
  let best = null;
  for (const t of traders || []) if (!best || worthOf(t) > worthOf(best)) best = t;
  return best;
}

// Who holds the "richest trader" crown after today. The holder keeps it until a
// challenger is crownMargin richer, so a trader who just spent gold on cargo
// doesn't lose the lead (and the paper doesn't print a new leader every day).
export function crownHolder(holderId, traders) {
  const list = traders || [];
  const holder = list.find(t => t.id === holderId);
  const top = leaderOf(list);
  if (!holder || !top) return top ? top.id : null;
  return worthOf(top) > worthOf(holder) * CHRONICLE_RULES.crownMargin ? top.id : holder.id;
}

export function detectFacts(prev, next, dayLog = {}) {
  const R = CHRONICLE_RULES;
  const facts = [];
  const before = byId(prev?.traders);
  const trips = (dayLog.trips || []).filter(tr => !tr.empty);

  // Best haul and worst loss of the day (one each).
  let best = null, worst = null;
  for (const tr of trips) {
    if (tr.profit >= R.bigHaul && (!best || tr.profit > best.profit)) best = tr;
    if (tr.profit <= R.badTrip && (!worst || tr.profit < worst.profit)) worst = tr;
  }
  if (best) facts.push({ kind: 'big_haul', ...pickTrip(best), weight: 50 + Math.min(30, best.profit / 10) });
  else {
    // No big haul: the day's best ordinary trip is small news (a filler before "quiet").
    let top = null;
    for (const tr of trips) if (tr.profit > 0 && (!top || tr.profit > top.profit)) top = tr;
    if (top) facts.push({ kind: 'arrival', ...pickTrip(top), weight: 10 });
  }
  if (worst) facts.push({ kind: 'bad_trip', ...pickTrip(worst), weight: 45 });

  // Stranded rescues.
  for (const id of new Set(dayLog.rescues || [])) facts.push({ kind: 'hard_times', trader: id, weight: 80 });

  const switches = {}; // item → [trader ids that turned to it today]
  for (const t of next?.traders || []) {
    const p = before[t.id];
    if (!p) continue;
    if ((t.gearTier || 0) > (p.gearTier || 0)) {
      facts.push({ kind: 'upgrade', trader: t.id, tier: t.gearTier, weight: 55 + 5 * t.gearTier });
    }
    const peak = Math.max(worthOf(p), p.peakWorth ?? worthOf(p));
    const crossed = R.milestones.filter(m => peak < m && worthOf(t) >= m);
    if (crossed.length) {
      const amount = crossed[crossed.length - 1];
      facts.push({ kind: 'milestone', trader: t.id, amount, weight: 35 + 5 * R.milestones.indexOf(amount) });
    }
    if (p.focus && t.focus && t.focus !== p.focus) (switches[t.focus] ||= []).push({ trader: t.id, from: p.focus });
  }
  for (const [item, who] of Object.entries(switches)) {
    if (who.length >= 2) facts.push({ kind: 'rush', item, traders: who.map(w => w.trader), weight: 85 });
    else facts.push({ kind: 'focus_switch', trader: who[0].trader, from: who[0].from, to: item, weight: 25 });
  }

  // A new richest trader.
  const oldLead = prev?.leader ?? leaderOf(prev?.traders)?.id ?? null;
  const newLead = next?.leader ?? crownHolder(oldLead, next?.traders);
  if ((next?.traders || []).length >= 2 && oldLead && newLead && oldLead !== newLead) {
    const t = (next.traders || []).find(x => x.id === newLead);
    facts.push({ kind: 'new_leader', trader: newLead, previous: oldLead, gold: t ? worthOf(t) : 0, weight: 90 });
  }

  // Markets that crossed the shortage / glut line today (not every day they stay past it).
  const pp = prev?.pressure || {}, np = next?.pressure || {};
  for (const key of Object.keys(np).sort()) {
    const was = pp[key] || 0, now = np[key];
    const [city, item] = key.split(':');
    if (now >= R.marketShift && was < R.marketShift) {
      facts.push({ kind: 'shortage', city, item, pressure: now, weight: 45 + 200 * Math.abs(now) });
    } else if (now <= -R.marketShift && was > -R.marketShift) {
      facts.push({ kind: 'glut', city, item, pressure: now, weight: 45 + 200 * Math.abs(now) });
    }
  }
  return facts;
}

function pickTrip(tr) {
  return { trader: tr.trader, from: tr.from, to: tr.to, item: tr.item, profit: tr.profit };
}

// ── Words ───────────────────────────────────────────────────────────────────

const TEMPLATES = {
  big_haul: [
    '{t} hauls {item} from {from} to {to} and pockets {n} gold',
    'A fine run: {t} turns {item} into {n} gold on the {from} road',
    '{to} buys up {t}\'s {item}: {n} gold in profit',
  ],
  arrival: [
    '{t} brings {item} to {to} and clears {n} gold',
    'From the {from} road: {t} sells {item} in {to}, {n} gold in profit',
    '{t}\'s cart of {item} reaches {to}, {n} gold the richer',
  ],
  bad_trip: [
    '{t} sells {item} at a loss in {to}, {n} gold down',
    'Bad luck on the road: {t} loses {n} gold carrying {item}',
    '{to} pays poorly for {item}; {t} is out {n} gold',
  ],
  hard_times: [
    '{t} falls on hard times and needs a helping hand',
    'Empty purse: {t} is stranded until friends chip in',
    'Hard times for {t}, who cannot afford a single cart of goods',
  ],
  upgrade: [
    '{t} rolls out a new {gear}',
    'Business is good: {t} upgrades to a {gear}',
    'Heads turn as {t} trades up to a {gear}',
  ],
  milestone: [
    '{t} is now worth {n} gold',
    '{t}\'s fortune passes {n} gold for the first time',
    'Fortune smiles on {t}: worth {n} gold and rising',
  ],
  focus_switch: [
    '{t} gives up on {from} and turns to {to}',
    'Change of plans: {t} now chases {to}',
    '{t} bets on {to} after a tired run of {from}',
  ],
  rush: [
    '{item} rush! {who} all race to trade it',
    'Everyone wants {item}: {who} turn to it on the same day',
    'Talk of the roads: {who} pile into {item}',
  ],
  new_leader: [
    '{t} is now the richest trader on the roads, ahead of {prev}',
    'New fortune at the top: {t}, worth {n} gold, overtakes {prev}',
    '{prev} loses the crown; {t} leads the traders',
  ],
  shortage: [
    '{item} runs short in {city}; prices climb',
    'Traders strip {city} of {item}',
    '{city} markets cry out for {item}',
  ],
  glut: [
    '{city} drowns in {item}; prices tumble',
    'Too much {item} in {city} — buyers name their price',
    'Carts of {item} pile up unsold in {city}',
  ],
  quiet: [
    'A quiet day on the roads',
    'Caravans roll on; no great news today',
    'All quiet in the markets',
  ],
};

// 'iron_marek' → 'Iron Marek': readable even when a name is missing.
const titleCase = (id, fallback) => (id == null ? fallback : String(id).split(/[_\s-]+/).filter(Boolean)
  .map(w => w[0].toUpperCase() + w.slice(1)).join(' ')) || fallback;

function listNames(names) {
  if (names.length <= 1) return names.join('');
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

export function writeHeadline(fact, { seed = 0, day = 0, names = {}, traders = {} } = {}) {
  const trader = id => traders[id] || titleCase(id, 'a trader');
  const item = id => names.items?.[id] || titleCase(id, 'goods');
  const city = id => names.cities?.[id] || titleCase(id, 'a far town');
  const gear = tier => names.gear?.[tier] || `tier ${tier} cart`;
  const options = TEMPLATES[fact.kind] || TEMPLATES.quiet;
  const subject = fact.trader ?? fact.item ?? fact.city ?? '';
  const pick = options[hashSeed(seed, day, fact.kind, subject) % options.length];
  const isSwitch = fact.kind === 'focus_switch';
  const vars = {
    t: trader(fact.trader),
    prev: trader(fact.previous),
    who: listNames((fact.traders || []).map(trader)),
    item: item(isSwitch ? fact.to : fact.item),
    from: isSwitch ? item(fact.from) : city(fact.from),
    to: isSwitch ? item(fact.to) : city(fact.to),
    city: city(fact.city),
    gear: gear(fact.tier),
    n: String(Math.abs(Math.round(fact.profit ?? fact.amount ?? fact.gold ?? 0))),
  };
  const text = pick.replace(/\{(\w+)\}/g, (_, k) => vars[k] ?? '');
  return text[0].toUpperCase() + text.slice(1);
}

// The day's paper: the heaviest facts first, one per kind, at most `max`.
export function chronicleDay({ day, facts = [], seed = 0, names = {}, traders = {}, max = CHRONICLE_RULES.maxHeadlines }) {
  const ranked = facts
    .map((f, i) => ({ f, i }))
    .sort((a, b) => (b.f.weight || 0) - (a.f.weight || 0) || a.i - b.i);
  const kinds = new Set();
  const chosen = [];
  for (const { f } of ranked) {
    if (chosen.length >= max) break;
    if (kinds.has(f.kind)) continue;
    kinds.add(f.kind);
    chosen.push(f);
  }
  if (!chosen.length) chosen.push({ kind: 'quiet' });
  const ctx = { seed, day, names, traders };
  return {
    day,
    headlines: chosen.map(f => ({ kind: f.kind, text: writeHeadline(f, ctx) })),
  };
}
