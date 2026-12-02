// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork, licensed under the GNU General Public License v3.
// See LICENSE and FORK.md.

// Per-route bundle budget check (DA-27-F02). Reads the route table
// printed by `next build` (First Load JS, gzip) from a saved build
// log and compares it against scripts/gates/bundle-budgets.json.
//
// Usage:
//   pnpm build > build.log 2>&1
//   node scripts/gates/bundle-budget-check.mjs --log build.log
//   [--budgets scripts/gates/bundle-budgets.json]
//
// Budgets are no-regression ceilings (measured value + 5 percent).
// Exit 0 when every routed budget passes; exit 1 when any route
// exceeds its budget. Routes in the log without a budget are
// reported, not failed; budgets with no matching route warn.

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

function parseArgs(argv) {
  const args = { budgets: 'scripts/gates/bundle-budgets.json', log: null };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--budgets') {
      args.budgets = argv[i + 1];
      i += 1;
    } else if (argv[i] === '--log') {
      args.log = argv[i + 1];
      i += 1;
    } else if (argv[i] === '--help' || argv[i] === '-h') {
      console.log('Usage: node scripts/gates/bundle-budget-check.mjs --log <build log> [--budgets <json>]');
      process.exit(0);
    }
  }
  return args;
}

function toKb(value, unit) {
  if (unit === 'MB') return value * 1000;
  if (unit === 'kB') return value;
  return value / 1000;
}

function matchBudget(route, budgets) {
  if (Object.prototype.hasOwnProperty.call(budgets, route)) return route;
  let best = null;
  for (const pattern of Object.keys(budgets)) {
    if (!pattern.endsWith('/*')) continue;
    const prefix = pattern.slice(0, -1);
    if (route.startsWith(prefix) && (best === null || prefix.length > best.slice(0, -1).length)) {
      best = pattern;
    }
  }
  return best;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.log) {
    console.error('bundle-budget-check: --log is required.');
    process.exit(2);
  }
  const config = JSON.parse(readFileSync(resolve(args.budgets), 'utf8'));
  const budgets = config.budgets || {};
  const log = readFileSync(resolve(args.log), 'utf8');
  const routePattern = /^[├└┌] ○ (\S+)\s+([\d.]+)\s+(kB|MB|B)\s+([\d.]+)\s+(kB|MB|B)\s*$/;
  const sharedPattern = /^\+ First Load JS shared by all\s+([\d.]+)\s+(kB|MB)\s*$/;
  const failures = [];
  const seen = new Set();
  let checked = 0;
  for (const line of log.split('\n')) {
    const shared = line.match(sharedPattern);
    if (shared) {
      const valueKb = toKb(parseFloat(shared[1]), shared[2]);
      seen.add('shared');
      checked += 1;
      if (budgets.shared !== undefined && valueKb > budgets.shared) {
        failures.push(`shared First Load JS ${valueKb.toFixed(0)} kB exceeds budget ${budgets.shared} kB.`);
      }
      continue;
    }
    const route = line.match(routePattern);
    if (!route) continue;
    const name = route[1];
    const valueKb = toKb(parseFloat(route[4]), route[5]);
    const pattern = matchBudget(name, budgets);
    if (pattern === null) continue;
    seen.add(pattern);
    checked += 1;
    if (valueKb > budgets[pattern]) {
      failures.push(`${name} First Load JS ${valueKb.toFixed(0)} kB exceeds budget ${budgets[pattern]} kB (pattern ${pattern}).`);
    }
  }
  for (const pattern of Object.keys(budgets)) {
    if (!seen.has(pattern)) {
      console.log(`bundle-budget-check: WARNING: no route matched budget pattern ${pattern}.`);
    }
  }
  if (checked === 0) {
    console.error('bundle-budget-check: FAIL: no route table found in the log.');
    process.exit(2);
  }
  if (failures.length > 0) {
    for (const failure of failures) {
      console.error(`bundle-budget-check: FAIL: ${failure}`);
    }
    process.exit(1);
  }
  console.log(`bundle-budget-check: PASS: ${checked} route budgets within limits.`);
}

main();
