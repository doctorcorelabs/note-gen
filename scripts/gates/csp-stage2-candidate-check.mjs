// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork, licensed under the GNU General Public License v3.
// See LICENSE and FORK.md.

// Pre-flip check for the CSP Stage 2 enforcement candidate (G44,
// DA-25-03; AD-140 items 2, 3, 5). The Caddyfile.prod comment holding
// the candidate is STALE (it still claims style-src is the only
// difference, still lists font-src with data:, and still ends with
// report-to csp-endpoint), so this script does NOT trust the comment:
// it takes the proposed enforcement string as an argument and checks
// it against the live Report-Only header in the same file.
//
// Usage:
//   node scripts/gates/csp-stage2-candidate-check.mjs \
//     --candidate "default-src 'self'; script-src 'self'; ..."
//     [--caddyfile infra/Caddyfile.prod]
//
// Checks (all must pass, exit 0):
//   1. The candidate differs from the active Report-Only header in
//      exactly two directives: script-src and font-src.
//   2. style-src keeps 'unsafe-inline' (AD-140 K-12b DIPERLUKAN).
//   3. font-src has no data: token (AD-140 K-12f).
//   4. No report-to directive (AD-140 item 5: it suppresses delivery).
//   5. No upgrade-insecure-requests (removed from the live header
//      1 Dec 2026).
//   6. report-uri is present and identical to the active header.
// The stale candidate comment is reported as a drift warning only;
// the comment is rewritten at flip time from
// fase2/g-f2-6/w9/g44-kandidat-tahap-2.md, which holds the corrected
// text verbatim.

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

function parseArgs(argv) {
  const args = { caddyfile: 'infra/Caddyfile.prod', candidate: null };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--candidate') {
      args.candidate = argv[i + 1];
      i += 1;
    } else if (argv[i] === '--caddyfile') {
      args.caddyfile = argv[i + 1];
      i += 1;
    } else if (argv[i] === '--help' || argv[i] === '-h') {
      console.log('Usage: node scripts/gates/csp-stage2-candidate-check.mjs --candidate "<header>" [--caddyfile <path>]');
      process.exit(0);
    }
  }
  return args;
}

function parseDirectives(header) {
  const map = new Map();
  for (const part of header.split(';')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const [name, ...values] = trimmed.split(/\s+/);
    map.set(name, values);
  }
  return map;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.candidate) {
    console.error('csp-stage2-candidate-check: --candidate is required.');
    process.exit(2);
  }
  const caddyPath = resolve(args.caddyfile);
  const text = readFileSync(caddyPath, 'utf8');
  const activeMatch = text.match(/header Content-Security-Policy-Report-Only "([^"]+)"/);
  if (!activeMatch) {
    console.error('csp-stage2-candidate-check: active Report-Only header not found in Caddyfile.');
    process.exit(2);
  }
  const active = parseDirectives(activeMatch[1]);
  const candidate = parseDirectives(args.candidate);
  const failures = [];

  const activeNames = new Set(active.keys());
  const candidateNames = new Set(candidate.keys());
  const differing = [];
  for (const name of new Set([...activeNames, ...candidateNames])) {
    const a = (active.get(name) || []).join(' ');
    const c = (candidate.get(name) || []).join(' ');
    if (a !== c || active.has(name) !== candidate.has(name)) differing.push(name);
  }
  const expectedDiffs = ['font-src', 'script-src'];
  const diffOk = differing.length === expectedDiffs.length && expectedDiffs.every((d) => differing.includes(d));
  if (!diffOk) {
    failures.push(`differing directives are [${differing.join(', ')}], expected exactly [font-src, script-src].`);
  }
  if (!(candidate.get('style-src') || []).includes("'unsafe-inline'")) {
    failures.push("style-src must keep 'unsafe-inline' (AD-140 K-12b).");
  }
  if ((candidate.get('font-src') || []).includes('data:')) {
    failures.push('font-src must not contain data: (AD-140 K-12f).');
  }
  if (candidate.has('report-to')) {
    failures.push('candidate must not contain report-to (AD-140 item 5).');
  }
  if (candidate.has('upgrade-insecure-requests')) {
    failures.push('candidate must not contain upgrade-insecure-requests (removed from the live header 1 Dec 2026).');
  }
  const activeReportUri = (active.get('report-uri') || []).join(' ');
  const candidateReportUri = (candidate.get('report-uri') || []).join(' ');
  if (!candidateReportUri || candidateReportUri !== activeReportUri) {
    failures.push(`report-uri must be present and equal to the active header (${activeReportUri || 'missing'}).`);
  }

  // Drift warning only: the in-file candidate comment is known stale
  // until the enforcement slot rewrites it from the corrected text.
  if (text.includes('report-to csp-endpoint') || text.includes('Satu-satunya selisih')) {
    console.log('csp-stage2-candidate-check: WARNING: the Tahap 2 candidate comment in Caddyfile.prod is still stale (report-to / "Satu-satunya selisih"); rewrite it from fase2/g-f2-6/w9/g44-kandidat-tahap-2.md at flip time.');
  }

  if (failures.length > 0) {
    for (const failure of failures) {
      console.error(`csp-stage2-candidate-check: FAIL: ${failure}`);
    }
    process.exit(1);
  }
  console.log('csp-stage2-candidate-check: PASS: candidate differs from the active header only in script-src and font-src.');
}

main();
