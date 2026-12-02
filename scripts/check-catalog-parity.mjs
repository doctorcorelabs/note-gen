// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork. See LICENSE and FORK.md.
//
// Catalog parity gate (DA-16-13).
//
// Usage: node scripts/check-catalog-parity.mjs [--root <dir>]
//
// Checks, for both catalog pairs (main: messages/en.json and
// messages/zh.json; common: messages/common/en.json and
// messages/common/zh.json):
//   - no duplicate raw keys (JSON.parse hides them, so this script
//     parses with its own small parser that reports duplicates),
//   - no non-string leaves,
//   - no empty values (except the W-1 allowlist),
//   - key parity both directions,
//   - no CJK characters in English values (except the W-2 allowlist
//     of autonyms),
//   - ICU placeholder ARGUMENT parity between locales (except the
//     W-3 allowlist),
//   - no forbidden placeholder styles (__NAME__, %s/%d, {0},
//     ${...}).
//
// What this gate does NOT check: the baseline regime (missing/new
// keys against baseline-katalog.json) and the per-batch claims
// regime. Those stay in the fase1 packet script
// (fase1/paket/scripts/cjk-key-check.mjs), which runs outside CI
// as part of wave verification.
//
// Relation to src/i18n/messages-icu.spec.ts (in the unit job): the
// spec already asserts key parity and that every string parses as
// ICU. This gate adds the checks the spec does not cover:
// duplicates, non-string leaves, empty values, CJK in English,
// argument parity, and forbidden placeholder styles.
//
// Exit 0 when FAIL=0 (warnings allowed); exit 1 when any FAIL;
// exit 2 on usage or file errors. Stdlib only, no install needed.

import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = dirname(fileURLToPath(import.meta.url));
let root = resolve(scriptDir, '..');
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i += 1) {
  if (argv[i] === '--root' && argv[i + 1]) {
    root = resolve(argv[i + 1]);
    i += 1;
  } else if (argv[i] === '--help' || argv[i] === '-h') {
    console.log('Usage: node scripts/check-catalog-parity.mjs [--root <dir>]');
    process.exit(0);
  } else {
    console.error(`Argumen tidak dikenal: ${argv[i]}`);
    process.exit(2);
  }
}

let failCount = 0;
let warnCount = 0;
const failures = [];
const warnings = [];

function fail(code, msg) {
  failCount += 1;
  failures.push(`[FAIL] ${code}: ${msg}`);
}
function warn(code, msg) {
  warnCount += 1;
  warnings.push(`[WARN] ${code}: ${msg}`);
}

// ---------------------------------------------------------------------------
// Allowlists. Provenance in comments; each entry is a known exception
// from the fase1 packet checks, not a free pass for new keys.
// ---------------------------------------------------------------------------

// W-1: empty values known from the Run 2 catalog check.
const ALLOW_EMPTY = new Set([
  'app.fileDrop.dragActiveTitle',
  'app.fileDrop.dragActiveTitleMobile',
  'editor.imageGeneration.inlineEditingGenerating',
  'editor.imageGeneration.inlineEditingWaiting',
  'editor.imageGeneration.uploadingPreview',
  // da-16 K-04/Bagian C: 5 kunci agentPrompt kosong yang didokumentasikan
  // sebagai nilai kosong yang diizinkan (bukan pesan yang hilang).
  'article.emptyState.onboarding.agentPrompt.requirement1',
  'article.emptyState.onboarding.agentPrompt.requirement2',
  'article.emptyState.onboarding.agentPrompt.requirement3',
  'article.emptyState.onboarding.agentPrompt.requirement4',
  'article.emptyState.onboarding.agentPrompt.outro',
]);

// W-2: CJK in English values. Autonyms that must stay in the source
// script (language names as written in that language). The three
// outputLanguage* autonyms are documented as correct in da-16
// (Bagian C: katalog en bersih dari CJK kecuali 3 autonym ini).
const ALLOW_CJK_EN = new Set([
  'language.displayName',
  'settings.general.language.zh',
  'settings.language.zh',
  'record.chat.note.outputLanguageZh',
  'record.chat.note.outputLanguageZhTW',
  'record.chat.note.outputLanguageJa',
]);

// W-3: ICU placeholder mismatch. DA-16-07 (group A item): the zh
// value of this key uses the legacy __PATH__ style instead of the
// {path} argument. Remove this entry when DA-16-07 lands, and fix
// the zh value to use {path}.
const ALLOW_PLACEHOLDER = new Set([
  'editor.slashCommand.imageUpload.savePath',
]);

const CJK_RE = /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\u3040-\u30FF\uAC00-\uD7AF]/;

// {0} numerik, interpolasi ${}. Pengecualian: nilai zh W-3 (__PATH__).
const FORBIDDEN_PLACEHOLDERS = [
  { name: '__NAME__', re: /__[A-Z][A-Z0-9_]*__/ },
  { name: '%s/%d', re: /%[sd]/ },
  { name: '{0}', re: /\{\d+\}/ },
  { name: '${...}', re: /\$\{/ },
];

// ---------------------------------------------------------------------------
// JSON parser with duplicate detection (JSON.parse hides duplicates).
// Ported from fase1/paket/scripts/cjk-key-check.mjs.
// ---------------------------------------------------------------------------

function parseJsonWithDuplicates(text, label) {
  let i = 0;
  const duplicates = [];
  const n = text.length;

  function error(msg) {
    throw new Error(`${label}: JSON tidak valid pada karakter ${i}: ${msg}`);
  }
  function skipWs() {
    while (i < n && (text[i] === ' ' || text[i] === '\t' || text[i] === '\n' || text[i] === '\r')) i += 1;
  }
  function parseString() {
    const start = i;
    i += 1;
    while (i < n) {
      const ch = text[i];
      if (ch === '\\') { i += 2; continue; }
      if (ch === '"') { i += 1; return JSON.parse(text.slice(start, i)); }
      i += 1;
    }
    error('string tidak ditutup');
    return '';
  }
  function parseNumber() {
    const start = i;
    while (i < n && /[-0-9.eE+]/.test(text[i])) i += 1;
    const num = Number(text.slice(start, i));
    if (Number.isNaN(num)) error('angka tidak valid');
    return num;
  }
  function parseValue(path) {
    skipWs();
    if (i >= n) error('akhir berkas tak terduga');
    const ch = text[i];
    if (ch === '{') return parseObject(path);
    if (ch === '[') return parseArray(path);
    if (ch === '"') return parseString();
    if (ch === 't' && text.startsWith('true', i)) { i += 4; return true; }
    if (ch === 'f' && text.startsWith('false', i)) { i += 5; return false; }
    if (ch === 'n' && text.startsWith('null', i)) { i += 4; return null; }
    if (ch === '-' || (ch >= '0' && ch <= '9')) return parseNumber();
    error(`karakter tak terduga '${ch}'`);
    return null;
  }
  function parseObject(path) {
    i += 1; // '{'
    const obj = {};
    const seen = new Set();
    skipWs();
    if (text[i] === '}') { i += 1; return obj; }
    for (;;) {
      skipWs();
      if (text[i] !== '"') error('kunci objek harus string');
      const key = parseString();
      if (seen.has(key)) duplicates.push({ path, key });
      seen.add(key);
      skipWs();
      if (text[i] !== ':') error('harapan titik dua sesudah kunci');
      i += 1;
      const childPath = path ? `${path}.${key}` : key;
      obj[key] = parseValue(childPath);
      skipWs();
      if (text[i] === ',') { i += 1; continue; }
      if (text[i] === '}') { i += 1; return obj; }
      error("harapan ',' atau '}'");
    }
  }
  function parseArray(path) {
    i += 1; // '['
    const arr = [];
    skipWs();
    if (text[i] === ']') { i += 1; return arr; }
    let idx = 0;
    for (;;) {
      arr.push(parseValue(`${path}[${idx}]`));
      idx += 1;
      skipWs();
      if (text[i] === ',') { i += 1; continue; }
      if (text[i] === ']') { i += 1; return arr; }
      error("harapan ',' atau ']'");
    }
  }

  const value = parseValue('');
  skipWs();
  if (i !== n) error('konten sesudah nilai JSON teratas');
  return { value, duplicates };
}

function flatten(value) {
  const leaves = new Map();
  function walk(node, path) {
    if (node !== null && typeof node === 'object' && !Array.isArray(node)) {
      for (const [k, v] of Object.entries(node)) {
        walk(v, path ? `${path}.${k}` : k);
      }
    } else {
      leaves.set(path, node);
    }
  }
  walk(value, '');
  return leaves;
}

// ---------------------------------------------------------------------------
// ICU argument extraction: only top-level brace argument names,
// honoring ICU quotes ('...' literal, '' escape). Plural/select
// option contents (depth > 0) are not arguments. '#' is not an
// argument. Ported from fase1/paket/scripts/cjk-key-check.mjs.
// ---------------------------------------------------------------------------

function extractIcuArgs(text) {
  const args = new Set();
  let depth = 0;
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "'") {
      if (text[i + 1] === "'") { i += 2; continue; }
      const nxt = text[i + 1];
      if (nxt === '{' || nxt === '}' || nxt === '#' || nxt === '<' || nxt === '|' || nxt === "'") {
        i += 1;
        while (i < text.length && text[i] !== "'") i += 1;
        i += 1;
        continue;
      }
      i += 1;
      continue;
    }
    if (ch === '{') {
      if (depth === 0) {
        let j = i + 1;
        while (j < text.length && /\s/.test(text[j])) j += 1;
        let k = j;
        while (k < text.length && /[A-Za-z0-9_]/.test(text[k])) k += 1;
        if (k > j) args.add(text.slice(j, k));
      }
      depth += 1;
      i += 1;
      continue;
    }
    if (ch === '}') {
      if (depth > 0) depth -= 1;
      i += 1;
      continue;
    }
    i += 1;
  }
  return args;
}

function setsEqual(a, b) {
  if (a.size !== b.size) return false;
  for (const x of a) if (!b.has(x)) return false;
  return true;
}

// ---------------------------------------------------------------------------
// Pair check
// ---------------------------------------------------------------------------

function loadCatalog(rel, label) {
  let text;
  try {
    text = readFileSync(join(root, rel), 'utf-8');
  } catch (e) {
    console.error(`Tidak dapat membaca ${rel}: ${e.message}`);
    process.exit(2);
  }
  let parsed;
  try {
    parsed = parseJsonWithDuplicates(text, label);
  } catch (e) {
    console.error(e.message);
    process.exit(2);
  }
  return { leaves: flatten(parsed.value), duplicates: parsed.duplicates, rel };
}

function checkPair(name, enRel, zhRel, isMain) {
  const en = loadCatalog(enRel, `${name} en`);
  const zh = loadCatalog(zhRel, `${name} zh`);
  console.log(`Pasangan ${name}: en ${en.leaves.size} daun, zh ${zh.leaves.size} daun`);

  for (const { path, key } of en.duplicates) {
    fail('DUPLIKAT', `kunci mentah duplikat '${path ? `${path}.` : ''}${key}' (${name}, en)`);
  }
  for (const { path, key } of zh.duplicates) {
    fail('DUPLIKAT', `kunci mentah duplikat '${path ? `${path}.` : ''}${key}' (${name}, zh)`);
  }

  for (const [k, v] of en.leaves) {
    if (typeof v !== 'string') fail('NON-STRING', `daun bukan string '${k}' (${name}, en)`);
  }
  for (const [k, v] of zh.leaves) {
    if (typeof v !== 'string') fail('NON-STRING', `daun bukan string '${k}' (${name}, zh)`);
  }

  const onlyEn = [...en.leaves.keys()].filter((k) => !zh.leaves.has(k));
  const onlyZh = [...zh.leaves.keys()].filter((k) => !en.leaves.has(k));
  for (const k of onlyEn) fail('PARITAS', `kunci hanya ada di en: '${k}' (${name})`);
  for (const k of onlyZh) fail('PARITAS', `kunci hanya ada di zh: '${k}' (${name})`);

  for (const [k, v] of en.leaves) {
    if (typeof v !== 'string') continue;
    if (v === '') {
      if (ALLOW_EMPTY.has(k)) warn('KOSONG-W1', `nilai kosong allowlist W-1: '${k}' (${name}, en)`);
      else fail('KOSONG', `nilai kosong: '${k}' (${name}, en)`);
    }
    if (CJK_RE.test(v)) {
      if (ALLOW_CJK_EN.has(k)) warn('CJK-W2', `CJK di nilai en allowlist W-2: '${k}' (${name})`);
      else fail('CJK-EN', `karakter CJK di nilai en: '${k}' (${name})`);
    }
  }
  for (const [k, v] of zh.leaves) {
    if (typeof v !== 'string') continue;
    if (v === '') {
      if (ALLOW_EMPTY.has(k)) warn('KOSONG-W1', `nilai kosong allowlist W-1: '${k}' (${name}, zh)`);
      else fail('KOSONG', `nilai kosong: '${k}' (${name}, zh)`);
    }
  }

  for (const [k, vEn] of en.leaves) {
    const vZh = zh.leaves.get(k);
    if (typeof vEn !== 'string' || typeof vZh !== 'string') continue;
    const argsEn = extractIcuArgs(vEn);
    const argsZh = extractIcuArgs(vZh);
    if (!setsEqual(argsEn, argsZh)) {
      const disp = `en={${[...argsEn].join(',')}} zh={${[...argsZh].join(',')}}`;
      if (ALLOW_PLACEHOLDER.has(k)) warn('PLACEHOLDER-W3', `ketidakcocokan placeholder allowlist W-3: '${k}' ${disp} (${name})`);
      else fail('PLACEHOLDER', `ketidakcocokan argumen ICU: '${k}' ${disp} (${name})`);
    }
  }

  for (const [cat, locale] of [[en, 'en'], [zh, 'zh']]) {
    for (const [k, v] of cat.leaves) {
      if (typeof v !== 'string') continue;
      if (isMain && locale === 'zh' && ALLOW_PLACEHOLDER.has(k)) continue;
      for (const pat of FORBIDDEN_PLACEHOLDERS) {
        if (pat.re.test(v)) fail('GAYA-PLACEHOLDER', `gaya placeholder terlarang ${pat.name}: '${k}' (${name}, ${locale})`);
      }
    }
  }
}

checkPair('main', 'messages/en.json', 'messages/zh.json', true);
checkPair('common', 'messages/common/en.json', 'messages/common/zh.json', false);

for (const w of warnings) console.log(w);
for (const f of failures) console.log(f);
console.log(`\nRingkasan: FAIL=${failCount} WARN=${warnCount}`);
console.log(`Hasil: ${failCount === 0 ? 'LULUS' : 'GAGAL'}`);
process.exit(failCount === 0 ? 0 : 1);
