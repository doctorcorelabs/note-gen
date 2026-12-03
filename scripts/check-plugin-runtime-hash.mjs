#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork. See LICENSE and FORK.md.
//
// Post-build gate for the plugin worker bundle (DA14-N15, DA14-N01).
// The runtime loads /plugin-runtime.js by fixed name, so a stale
// cached bundle would silently run old plugin code. This gate proves
// the artifact on disk is exactly what the current sources build:
//
//   1. the artifact exists at public/plugin-runtime.js (or --artifact),
//   2. it contains no "terminal" string (DA14-N01-a: the stale bundle
//      that leaked terminal access into the web worker),
//   3. rebuilding the worker entry with the same esbuild flags as
//      `pnpm plugin-runtime:build` to a scratch file produces the
//      byte-identical hash (determinism / drift check: a hand-edited
//      or stale artifact fails here).
//
// Wired into `pnpm build` right after `plugin-runtime:build`, so a
// bad bundle fails fast before the expensive next build. The served
// copy under out/ is refreshed by next build from public/, so the
// gate checks the source of truth only. No sourcemap is emitted by
// the build, so build:prune-maps does not touch the artifact.
// Exits 0 on pass, 1 on any failure. No writes to the build output;
// the rebuild goes to a temp directory.
//
// Usage:
//   node scripts/check-plugin-runtime-hash.mjs [--artifact <path>]

import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const run = promisify(execFile)
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const ENTRY = 'src/lib/plugins/runtime/plugin-runtime.worker.ts'
const ESBUILD_FLAGS = [
  '--bundle',
  '--format=esm',
  '--platform=browser',
  '--target=es2022',
  '--minify',
  '--log-level=warning',
]

function fail(message) {
  console.error(`check-plugin-runtime-hash: FAIL: ${message}`)
  process.exit(1)
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

async function main() {
  const args = process.argv.slice(2)
  let artifact = join(ROOT, 'public', 'plugin-runtime.js')
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--artifact' && args[i + 1]) artifact = resolve(args[++i])
    else if (args[i] === '--help') {
      console.log('Usage: node scripts/check-plugin-runtime-hash.mjs [--artifact <path>]')
      return
    } else fail(`unknown argument: ${args[i]}`)
  }

  let artifactBytes
  try {
    await stat(artifact)
    artifactBytes = await readFile(artifact)
  } catch {
    fail(`artifact not found: ${artifact} (run pnpm plugin-runtime:build first)`)
  }

  const text = artifactBytes.toString('utf8')
  if (text.includes('terminal')) {
    fail(`artifact contains a "terminal" string (DA14-N01-a): ${artifact}`)
  }

  const scratch = await mkdtemp(join(tmpdir(), 'plugin-runtime-check-'))
  let rebuiltBytes
  try {
    const rebuilt = join(scratch, 'plugin-runtime.js')
    const esbuild = join(ROOT, 'node_modules', '.bin', 'esbuild')
    await run(esbuild, [join(ROOT, ENTRY), ...ESBUILD_FLAGS, `--outfile=${rebuilt}`], { cwd: ROOT })
    rebuiltBytes = await readFile(rebuilt)
  } catch (error) {
    await rm(scratch, { recursive: true, force: true })
    fail(`rebuild failed: ${error instanceof Error ? error.message : String(error)}`)
  }
  await rm(scratch, { recursive: true, force: true })
  const artifactHash = sha256(artifactBytes)
  const rebuiltHash = sha256(rebuiltBytes)
  if (artifactHash !== rebuiltHash) {
    fail(
      `artifact hash ${artifactHash} does not match a fresh rebuild ${rebuiltHash}; ` +
        'the artifact is stale or hand-edited, rebuild with pnpm plugin-runtime:build',
    )
  }
  console.log(`check-plugin-runtime-hash: OK: ${artifact} sha256=${artifactHash}`)
}

main().catch((error) => fail(error instanceof Error ? error.message : String(error)))
