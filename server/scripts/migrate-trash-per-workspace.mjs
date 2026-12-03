// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork, licensed under the GNU General Public License v3.
// See LICENSE and FORK.md.

// Legacy trash migration CLI (Fase 2, wave G-F2-3, S-P0-14).
// Design: desain-isolasi-multi-account.md sections 4.2 and 5;
// decisions AD-1112 (D3, D5) and AD-1113 (gate DA-09-N01).
//
// Moves legacy trash entries out of the old single trash root
// into the per-workspace trash directory of the first-install
// account:
//
//   <trash-parent>/<uuid>/            (legacy, before)
//   <trash-parent>/<userId>/<workspaceId>/<uuid>/   (after)
//
// The trash parent is the explicit TRASH_ROOT knob, or the
// derived sibling default `.notegen-trash-<12-hex>` next to the
// workspace root (the 12-hex suffix is the first 12 hex of the
// SHA-256 of the resolved root path), mirroring
// services/workspace/trash.ts. Legacy entries are recognized by
// a valid meta.json (v 1, id equal to the directory name);
// directories without one (per-workspace user directories,
// junk) are left alone. A legacy entry whose deletedBy is null
// is attributed to the first-install account (D5): its meta is
// rewritten atomically before the move. After migration, null
// never passes the ownership filter.
//
// The target identity (userId, workspaceId) is read from the
// database, never guessed: the first user (users ordered by
// created_at, then id) and that user's default workspace by the
// resolveDefaultWorkspaceId rule (workspace_members row first,
// owned-workspace fallback). --user-id/--workspace-id flags
// override the lookup for offline plan runs; dry-run and apply
// refuse when the database identity disagrees with the flags.
// The script refuses (exit 2, writes nothing) when the install
// holds zero or more than one user: it is written for the
// single-account install, and attributing legacy trash across
// accounts must be a human decision, not a default.
//
// Run with the server STOPPED (maintenance window, DA-09-N01):
// apply requires --confirm-server-stopped. The old trash parent
// is left in place after the move (now holding only user
// directories and skipped junk); the operator removes it
// explicitly after post-migration verification passes (desain
// section 5 step 4). A rerun is a no-op success when every
// legacy entry is already at its destination.
//
// Modes:
//   plan    Offline when --user-id/--workspace-id are given.
//           Lists the moves. Never connects to a database unless
//           identity must be resolved from it, never writes.
//   dry-run Plan plus read-only database checks (identity
//           resolution, user count, destination writability
//           probe). Never writes. Exit 2 on any refusal.
//   apply   Dry-run checks plus the moves. Requires
//           --confirm-server-stopped. Idempotent: already
//           migrated entries are skipped, a rerun whose moves
//           are all done is a no-op success.
//
// Required flags: --workspace-root <path>.
// Optional: --trash-root <path>, --user-id <uuid>,
// --workspace-id <uuid>, --confirm-server-stopped (apply only).
// DATABASE_URL comes from the environment only; it is never
// printed, and no secret value is ever printed. Output is
// counts, ids, and paths only.
//
// Exit codes: 0 success, 2 fail-closed refusal, 1 unexpected error.

import { createHash } from 'node:crypto';
import { access, constants as fsConstants, mkdir, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve, sep } from 'node:path';
import postgres from 'postgres';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const META_FILE = 'meta.json';

class Refusal extends Error {
  constructor(message) {
    super(message);
    this.name = 'Refusal';
  }
}

function parseArgs(argv) {
  const args = { mode: argv[2] };
  for (let i = 3; i < argv.length; i += 1) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (flag === '--workspace-root') args.workspaceRoot = value;
    else if (flag === '--trash-root') args.trashRoot = value;
    else if (flag === '--user-id') args.userId = value;
    else if (flag === '--workspace-id') args.workspaceId = value;
    else if (flag === '--confirm-server-stopped') args.confirmServerStopped = true;
    else if (flag.startsWith('--')) {
      throw new Refusal(`unknown flag: ${flag}`);
    } else {
      throw new Refusal(`unexpected argument: ${flag}`);
    }
    if (flag !== '--confirm-server-stopped') {
      i += 1;
    }
  }
  return args;
}

function isEnoent(error) {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'ENOENT'
  );
}

// Meta validation mirroring services/workspace/trash.ts
// parseMetadata: same field rules, without the workspace path
// check (the script only needs id, originalPath, and deletedBy;
// the service re-validates the entry on first use).
function parseLegacyMeta(raw, expectedId) {
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return null;
  }
  if (
    parsed.v !== 1 ||
    parsed.id !== expectedId ||
    typeof parsed.originalPath !== 'string' ||
    parsed.originalPath === '' ||
    typeof parsed.name !== 'string' ||
    parsed.name === '' ||
    (parsed.kind !== 'file' && parsed.kind !== 'folder') ||
    typeof parsed.size !== 'number' ||
    !Number.isInteger(parsed.size) ||
    parsed.size < 0 ||
    typeof parsed.entryCount !== 'number' ||
    !Number.isInteger(parsed.entryCount) ||
    parsed.entryCount < 1 ||
    (parsed.revision !== null && typeof parsed.revision !== 'string') ||
    typeof parsed.deletedAt !== 'string' ||
    Number.isNaN(Date.parse(parsed.deletedAt)) ||
    (parsed.deletedBy !== null && typeof parsed.deletedBy !== 'string')
  ) {
    return null;
  }
  return parsed;
}

// Realpath the nearest existing ancestor and rejoin the missing
// tail (the trash parent may not exist yet). Mirrors
// services/workspace/trash.ts realpathOrAncestor. Never creates
// anything.
async function realpathOrAncestor(target) {
  let candidate = target;
  const tail = [];
  for (;;) {
    try {
      const real = await realpath(candidate);
      return tail.length === 0 ? real : join(real, ...tail);
    } catch (error) {
      if (!isEnoent(error)) {
        throw error;
      }
      const parent = dirname(candidate);
      if (parent === candidate) {
        throw new Error(`cannot resolve path: ${target}`);
      }
      tail.unshift(basename(candidate));
      candidate = parent;
    }
  }
}

async function resolveTrashParent(rootReal, trashRootOverride) {
  if (trashRootOverride !== undefined && trashRootOverride !== '') {
    const resolved = resolve(trashRootOverride);
    const real = await realpathOrAncestor(resolved);
    if (real === rootReal || real.startsWith(rootReal + sep)) {
      throw new Refusal('trash parent must not equal the workspace root or sit inside it');
    }
    return real;
  }
  const suffix = createHash('sha256').update(rootReal, 'utf8').digest('hex').slice(0, 12);
  return join(dirname(rootReal), `.notegen-trash-${suffix}`);
}

// The first-install account and its default workspace, read from
// the database. The workspace rule mirrors
// services/db/workspace.ts resolveDefaultWorkspaceId: a
// workspace_members row first (ordered by workspace created_at,
// then id), then an owned workspace. Refuses when the install
// does not hold exactly one user.
async function resolveIdentityFromDb(databaseUrl) {
  const sql = postgres(databaseUrl, { max: 1 });
  try {
    const users = await sql`SELECT id FROM users ORDER BY created_at ASC, id ASC`;
    if (users.length === 0) {
      throw new Refusal('no users in the database; nothing to attribute legacy trash to');
    }
    if (users.length > 1) {
      throw new Refusal(
        `the database holds ${users.length} users; this script only migrates single-account installs`,
      );
    }
    const userId = users[0].id;
    const memberRows = await sql`
      SELECT wm.workspace_id AS "workspaceId"
      FROM workspace_members wm
      INNER JOIN workspaces w ON wm.workspace_id = w.id
      WHERE wm.user_id = ${userId}
      ORDER BY w.created_at ASC, w.id ASC
      LIMIT 1`;
    if (memberRows.length > 0) {
      return { userId, workspaceId: memberRows[0].workspaceId };
    }
    const ownedRows = await sql`
      SELECT id FROM workspaces
      WHERE owner_user_id = ${userId}
      ORDER BY created_at ASC, id ASC
      LIMIT 1`;
    if (ownedRows.length > 0) {
      return { userId, workspaceId: ownedRows[0].id };
    }
    throw new Refusal(`user ${userId} has no workspace in the database`);
  } finally {
    await sql.end({ timeout: 5 });
  }
}

async function resolveIdentity(args) {
  const flagsGiven = args.userId !== undefined || args.workspaceId !== undefined;
  if (args.userId !== undefined && !UUID_PATTERN.test(args.userId)) {
    throw new Refusal('--user-id is not a valid UUID');
  }
  if (args.workspaceId !== undefined && !UUID_PATTERN.test(args.workspaceId)) {
    throw new Refusal('--workspace-id is not a valid UUID');
  }
  if (flagsGiven && args.userId !== undefined && args.workspaceId !== undefined) {
    return { userId: args.userId, workspaceId: args.workspaceId, fromFlags: true };
  }
  if (flagsGiven) {
    throw new Refusal('--user-id and --workspace-id must be given together');
  }
  const databaseUrl = process.env.DATABASE_URL;
  if (databaseUrl === undefined || databaseUrl === '') {
    throw new Refusal(
      'identity flags are missing and DATABASE_URL is not set; pass --user-id and --workspace-id, or set DATABASE_URL',
    );
  }
  const resolved = await resolveIdentityFromDb(databaseUrl);
  return { ...resolved, fromFlags: false };
}

async function scanLegacyEntries(trashParent) {
  let dirents;
  try {
    dirents = await readdir(trashParent, { withFileTypes: true });
  } catch (error) {
    if (isEnoent(error)) {
      return { entries: [], skipped: 0 };
    }
    throw error;
  }
  const entries = [];
  let skipped = 0;
  for (const dirent of dirents) {
    if (!dirent.isDirectory() || !UUID_PATTERN.test(dirent.name)) {
      skipped += 1;
      continue;
    }
    let raw;
    try {
      raw = await readFile(join(trashParent, dirent.name, META_FILE), 'utf8');
    } catch {
      skipped += 1;
      continue;
    }
    const meta = parseLegacyMeta(raw, dirent.name);
    if (meta === null) {
      skipped += 1;
      continue;
    }
    entries.push({ id: dirent.name, dir: join(trashParent, dirent.name), meta });
  }
  return { entries, skipped };
}

async function destinationState(destDir, entryId, userId) {
  let raw;
  try {
    raw = await readFile(join(destDir, META_FILE), 'utf8');
  } catch (error) {
    if (isEnoent(error)) {
      return { kind: 'absent' };
    }
    throw error;
  }
  const meta = parseLegacyMeta(raw, entryId);
  if (meta === null) {
    return { kind: 'conflict', reason: 'destination holds an entry whose metadata does not parse' };
  }
  if (meta.deletedBy !== userId) {
    return { kind: 'conflict', reason: 'destination entry belongs to a different user' };
  }
  return { kind: 'already' };
}

async function writeMetaAtomic(entryDir, meta) {
  const tmpPath = join(entryDir, `.${META_FILE}.tmp-${Date.now()}-${process.pid}`);
  try {
    await writeFile(tmpPath, JSON.stringify(meta), 'utf8');
    await rename(tmpPath, join(entryDir, META_FILE));
  } catch (error) {
    await rm(tmpPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function probeWritable(trashParent) {
  let candidate = trashParent;
  for (;;) {
    try {
      await access(candidate, fsConstants.W_OK);
      return true;
    } catch (error) {
      if (error.code !== 'ENOENT') return false;
      const parent = dirname(candidate);
      if (parent === candidate) return false;
      candidate = parent;
    }
  }
}

function printPlan(identity, trashParent, entries, skipped, alreadyMigrated) {
  console.log(`target user: ${identity.userId}`);
  console.log(`target workspace: ${identity.workspaceId}`);
  console.log(`trash parent: ${trashParent}`);
  console.log(`legacy entries: ${entries.length}`);
  console.log(`already migrated: ${alreadyMigrated}`);
  console.log(`skipped (not legacy entries): ${skipped}`);
  for (const entry of entries) {
    // A null deletedBy is attributed to the target user (D5). A
    // non-null deletedBy that is not the target user is kept as
    // is: the entry is preserved under the new layout, but the
    // ownership filter keeps it invisible to the target user
    // until an operator attributes it explicitly.
    let note = '';
    if (entry.meta.deletedBy === null) {
      note = ' (deletedBy null -> attributed to target user)';
    } else if (entry.meta.deletedBy !== identity.userId) {
      note = ` (deletedBy ${entry.meta.deletedBy} kept; not visible to target user until attributed)`;
    }
    console.log(`  move ${entry.id} ${entry.meta.originalPath}${note}`);
  }
}

async function main() {
  const args = parseArgs(process.argv);
  if (args.mode !== 'plan' && args.mode !== 'dry-run' && args.mode !== 'apply') {
    throw new Refusal('mode must be plan, dry-run, or apply');
  }
  if (args.workspaceRoot === undefined || args.workspaceRoot === '') {
    throw new Refusal('--workspace-root is required');
  }
  if (args.mode === 'apply' && args.confirmServerStopped !== true) {
    throw new Refusal('apply requires --confirm-server-stopped (the server must be stopped)');
  }
  console.log('WARNING: run this script only while the server is stopped (maintenance window, DA-09-N01).');
  const rootReal = await realpath(args.workspaceRoot);
  const trashParent = await resolveTrashParent(rootReal, args.trashRoot);
  const identity = await resolveIdentity(args);
  if (args.mode === 'dry-run' || args.mode === 'apply') {
    if (identity.fromFlags) {
      const databaseUrl = process.env.DATABASE_URL;
      if (databaseUrl !== undefined && databaseUrl !== '') {
        const dbIdentity = await resolveIdentityFromDb(databaseUrl);
        if (dbIdentity.userId !== identity.userId || dbIdentity.workspaceId !== identity.workspaceId) {
          throw new Refusal('flag identity disagrees with the database identity; refusing');
        }
      }
    }
    const writable = await probeWritable(trashParent);
    if (!writable) {
      throw new Refusal(`trash parent is not writable: ${trashParent}`);
    }
  }
  const { entries, skipped } = await scanLegacyEntries(trashParent);
  const destDir = join(trashParent, identity.userId, identity.workspaceId);
  let alreadyMigrated = 0;
  const toMove = [];
  for (const entry of entries) {
    const state = await destinationState(join(destDir, entry.id), entry.id, identity.userId);
    if (state.kind === 'already') {
      alreadyMigrated += 1;
      continue;
    }
    if (state.kind === 'conflict') {
      throw new Refusal(`entry ${entry.id}: ${state.reason}`);
    }
    toMove.push(entry);
  }
  if (args.mode === 'plan' || args.mode === 'dry-run') {
    printPlan(identity, trashParent, toMove, skipped, alreadyMigrated);
    console.log(`${args.mode}: ${toMove.length} moves, 0 written.`);
    return;
  }
  await mkdir(destDir, { recursive: true });
  let moved = 0;
  for (const entry of toMove) {
    if (entry.meta.deletedBy === null) {
      await writeMetaAtomic(entry.dir, { ...entry.meta, deletedBy: identity.userId });
    }
    await rename(entry.dir, join(destDir, entry.id));
    const verifyRaw = await readFile(join(destDir, entry.id, META_FILE), 'utf8');
    const verified = parseLegacyMeta(verifyRaw, entry.id);
    // The expected owner is the original deletedBy when set, or
    // the target user when the entry's deletedBy was null (D5).
    const expectedDeletedBy = entry.meta.deletedBy ?? identity.userId;
    if (verified === null || verified.deletedBy !== expectedDeletedBy) {
      throw new Error(`post-move verification failed for entry ${entry.id}`);
    }
    moved += 1;
    const keptNote =
      entry.meta.deletedBy !== null && entry.meta.deletedBy !== identity.userId
        ? ` (deletedBy ${entry.meta.deletedBy} kept; not visible to target user until attributed)`
        : '';
    console.log(`  moved ${entry.id} ${entry.meta.originalPath}${keptNote}`);
  }
  console.log(`apply: moved ${moved}, already migrated ${alreadyMigrated}, skipped ${skipped}.`);
  console.log(
    'The old trash parent is left in place; remove it explicitly only after post-migration verification passes (desain section 5 step 4).',
  );
}

main().catch((error) => {
  if (error instanceof Refusal) {
    console.error(`refused: ${error.message}`);
    process.exitCode = 2;
    return;
  }
  console.error(`error: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
