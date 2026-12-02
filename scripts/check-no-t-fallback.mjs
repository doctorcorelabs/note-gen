// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork. See LICENSE and FORK.md.
//
// No-t-fallback gate (DA-16-09, G-F2-6 W8).
//
// Usage: node scripts/check-no-t-fallback.mjs [--root <dir>]
//
// Fails when source code still contains the `t('key') || 'English'`
// pattern: a literal English fallback next to a catalog lookup. The
// catalog plus the zh fallback merge (FALLBACK_LOCALE) own the text;
// a literal fallback duplicates catalog wording in code, so a catalog
// wording change never reaches the fallback, and it fakes safety
// against a missing key.
//
// Sites that predate this gate are grandfathered in
// scripts/check-no-t-fallback-allowlist.json (exact matched text, one
// entry per site). New occurrences fail the gate; burn the allowlist
// down by fixing the listed sites, never by extending it for new code.
//
// Exit 0 when no non-allowlisted match; exit 1 otherwise; exit 2 on
// usage or file errors. Stdlib only, no install needed.

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = dirname(fileURLToPath(import.meta.url));
let root = resolve(scriptDir, '..');
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i += 1) {
  if (argv[i] === '--root' && argv[i + 1]) {
    root = resolve(argv[i + 1]);
    i += 1;
  } else if (argv[i] === '--help' || argv[i] === '-h') {
    console.log('Usage: node scripts/check-no-t-fallback.mjs [--root <dir>]');
    process.exit(0);
  } else {
    console.error(`Argumen tidak dikenal: ${argv[i]}`);
    process.exit(2);
  }
}

const allowlistPath = join(scriptDir, 'check-no-t-fallback-allowlist.json');
let allowlist = [];
try {
  allowlist = JSON.parse(readFileSync(allowlistPath, 'utf-8'));
} catch {
  console.error(`Allowlist tidak terbaca: ${allowlistPath}`);
  process.exit(2);
}
const allowed = new Set(allowlist.map((entry) => entry.match));

const PATTERN = /\bt\((['"])[^'"]+\1\)\s*\|\|\s*(['"])/g;

function* walk(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.next' || entry.name === 'out') continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(path);
    else if (/\.(ts|tsx)$/.test(entry.name)) yield path;
  }
}

const srcDir = join(root, 'src');
let failures = 0;
for (const path of walk(srcDir)) {
  const text = readFileSync(path, 'utf-8');
  const lines = text.split('\n');
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    let match;
    PATTERN.lastIndex = 0;
    while ((match = PATTERN.exec(line)) !== null) {
      const snippet = line.slice(match.index).trim();
      const key = `${relative(root, path)}:${index + 1}:${snippet}`;
      if (allowed.has(snippet)) continue;
      failures += 1;
      console.error(`FAIL ${key}`);
    }
  }
}

if (failures > 0) {
  console.error(`\nHasil: GAGAL (${failures} pola t() || fallback di luar allowlist)`);
  process.exit(1);
}
console.log('Hasil: LULUS (0 pola t() || fallback di luar allowlist)');
