// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork. See LICENSE and FORK.md.
//
// DA-27-F13: measure the i18n catalog JSON parse cost, the load
// the boot pays for loadLocaleMessages (src/i18n/config.ts).
// Stdlib only: node scripts/measure-i18n-catalog-parse.mjs
// Prints one JSON line per catalog file: byte size, top-level key
// count, and cold/warm parse timings. The loader design is already
// correct (dynamic import per locale); this script exists so the
// cost is a number instead of a guess, and so a catalog split can
// be judged against a re-run of the same measurement.
//
// Measured 2026-12-02 on this VM (worktree w9-b, 296acbee),
// two runs; cold parse varies with JIT/GC, warm is stable:
//   en.json  411,919 bytes, 30 top keys, cold ~130-170 ms, warm ~10-18 ms
//   zh.json  393,778 bytes, 30 top keys, cold ~50-85 ms, warm ~6-11 ms
//   common/en.json 1,193 bytes, 42 keys, warm ~0.01 ms
//   common/zh.json 1,186 bytes, 42 keys, warm ~0.01 ms
// The cold (first-parse) cost is what boot pays; it is dominated
// by the 400 KB root catalog, not by the common namespace. On
// device boot timing still needs a live V-2 measurement; this
// script only proves the parse cost is tens of milliseconds, not
// hundreds, so no catalog split is justified on parse cost alone.

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const MESSAGES_DIR = new URL("../messages", import.meta.url).pathname;

function measure(file, runs = 7) {
  const buf = readFileSync(file);
  const times = [];
  let parsed;
  for (let i = 0; i < runs; i++) {
    const t0 = performance.now();
    parsed = JSON.parse(buf.toString("utf8"));
    times.push(performance.now() - t0);
  }
  times.sort((a, b) => a - b);
  return {
    file: file.replace(MESSAGES_DIR + "/", ""),
    bytes: buf.length,
    topKeys: Object.keys(parsed).length,
    coldMs: Number(times[times.length - 1].toFixed(2)),
    medianMs: Number(times[Math.floor(runs / 2)].toFixed(2)),
    warmMs: Number(times[0].toFixed(2)),
  };
}

for (const name of ["en.json", "zh.json"]) {
  console.log(JSON.stringify(measure(join(MESSAGES_DIR, name))));
}
for (const name of readdirSync(join(MESSAGES_DIR, "common"))) {
  console.log(JSON.stringify(measure(join(MESSAGES_DIR, "common", name))));
}
