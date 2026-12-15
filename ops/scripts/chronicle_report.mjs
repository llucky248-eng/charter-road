#!/usr/bin/env node
/**
 * Headless world chronicle: a few newspaper headlines per game-day.
 *
 * Runs the AI traders for N game-days in memory (world_service.simulateTraders
 * with { chronicle: true }) and prints what the world "newspaper" wrote each
 * day. No browser, no remote DB, no clock: the same seed reads the same.
 *
 * Usage:
 *   node ops/scripts/chronicle_report.mjs [--days N] [--seed S] [--pretty] [--text] [--no-pressure]
 *
 * JSON by default ({ days, seed, chronicle: [{ day, headlines: [{ kind, text }] }] });
 * --text prints a readable gazette instead.
 */

import { simulateTraders } from './world_service.mjs';

function parseArgs(argv) {
  const out = { days: 30, seed: 1, pretty: false, text: false, pressure: true };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    switch (a) {
      case '--days':   out.days = Number(argv[++i]); break;
      case '--seed':   out.seed = Number(argv[++i]); break;
      case '--pretty': out.pretty = true; break;
      case '--text':   out.text = true; break;
      case '--no-pressure': out.pressure = false; break;
      case '--help':
      case '-h':       out.help = true; break;
      default:         console.error(`Unknown argument: ${a}`); out.error = true;
    }
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
if (args.help || args.error) {
  console.error('Usage: node ops/scripts/chronicle_report.mjs [--days N] [--seed S] [--pretty] [--text] [--no-pressure]');
  process.exit(args.error ? 2 : 0);
}
if (!Number.isInteger(args.days) || args.days < 1 || args.days > 3650) {
  console.error('--days must be an integer from 1 to 3650'); process.exit(2);
}
if (!Number.isInteger(args.seed)) {
  console.error('--seed must be an integer'); process.exit(2);
}

const report = simulateTraders({ days: args.days, seed: args.seed, pressure: args.pressure, chronicle: true });
if (args.text) {
  const lines = [`The Charter Road Chronicle — ${args.days} day(s), seed ${args.seed}`, ''];
  for (const d of report.chronicle) {
    lines.push(`Day ${d.day}`);
    for (const h of d.headlines) lines.push(`  • ${h.text}`);
  }
  process.stdout.write(lines.join('\n') + '\n');
} else {
  const out = { days: report.days, seed: report.seed, pressureFeedback: report.pressureFeedback, chronicle: report.chronicle };
  process.stdout.write(JSON.stringify(out, null, args.pretty ? 2 : 0) + '\n');
}
