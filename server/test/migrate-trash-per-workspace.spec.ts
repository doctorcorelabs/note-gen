// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork, licensed under the GNU General Public License v3.
// See LICENSE and FORK.md.

// End-to-end tests for the legacy trash migration CLI
// (server/scripts/migrate-trash-per-workspace.mjs, S-P0-14).
// The script runs as a child process against temp directories;
// identity comes from --user-id/--workspace-id flags, so no
// database is needed here. The database identity path is covered
// by the dry-run checks in staging, not by this spec.

import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const execFileAsync = promisify(execFile);
const SCRIPT = fileURLToPath(new URL('../scripts/migrate-trash-per-workspace.mjs', import.meta.url));

const USER_ID = '11111111-1111-4111-8111-111111111111';
const WORKSPACE_ID = '22222222-2222-4222-8222-222222222222';
const OLD_USER_ID = '33333333-3333-4333-8333-333333333333';

interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

async function runScript(args: string[], env: Record<string, string> = {}): Promise<RunResult> {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [SCRIPT, ...args], {
      env: { ...process.env, ...env, DATABASE_URL: env['DATABASE_URL'] ?? '' },
    });
    return { code: 0, stdout, stderr };
  } catch (error) {
    const failure = error as { code?: number; stdout?: string; stderr?: string };
    return {
      code: typeof failure.code === 'number' ? failure.code : 1,
      stdout: failure.stdout ?? '',
      stderr: failure.stderr ?? '',
    };
  }
}

interface Fixture {
  parent: string;
  root: string;
  trashParent: string;
  entryA: string;
  entryB: string;
}

let fixture: Fixture | undefined;

async function seedEntry(dir: string, id: string, deletedBy: string | null): Promise<void> {
  const entryDir = join(dir, id);
  await mkdir(entryDir, { recursive: true });
  const meta = {
    v: 1,
    id,
    originalPath: 'a.md',
    name: 'a.md',
    kind: 'file',
    size: 1,
    entryCount: 1,
    revision: null,
    deletedAt: new Date().toISOString(),
    deletedBy,
  };
  await writeFile(join(entryDir, 'meta.json'), JSON.stringify(meta), 'utf8');
  await writeFile(join(entryDir, 'blob'), 'x', 'utf8');
}

async function setup(): Promise<Fixture> {
  const parent = await realpath(await mkdtemp(join(tmpdir(), 'notegen-migrate-trash-')));
  const root = join(parent, 'workspace');
  await mkdir(root, { recursive: true });
  const suffix = createHash('sha256').update(root, 'utf8').digest('hex').slice(0, 12);
  const trashParent = join(parent, `.notegen-trash-${suffix}`);
  await mkdir(trashParent, { recursive: true });
  const entryA = randomUUID();
  const entryB = randomUUID();
  await seedEntry(trashParent, entryA, OLD_USER_ID);
  await seedEntry(trashParent, entryB, null);
  // Corrupt entry: UUID directory with unparsable metadata.
  const corruptDir = join(trashParent, randomUUID());
  await mkdir(corruptDir, { recursive: true });
  await writeFile(join(corruptDir, 'meta.json'), '{not json', 'utf8');
  // Already-migrated shape: a user directory with a workspace
  // subdirectory holding an entry. It has no meta.json at its top
  // level, so the script must leave it alone.
  const userDir = join(trashParent, USER_ID, WORKSPACE_ID);
  await mkdir(userDir, { recursive: true });
  await seedEntry(userDir, randomUUID(), USER_ID);
  // Junk file at the top level.
  await writeFile(join(trashParent, 'junk.txt'), 'junk', 'utf8');
  fixture = { parent, root, trashParent, entryA, entryB };
  return fixture;
}

beforeEach(() => {
  fixture = undefined;
});

afterEach(async () => {
  if (fixture !== undefined) {
    await rm(fixture.parent, { recursive: true, force: true });
    fixture = undefined;
  }
});

async function exists(fsPath: string): Promise<boolean> {
  return (await lstat(fsPath).catch(() => null)) !== null;
}

function baseArgs(fx: Fixture): string[] {
  return [
    '--workspace-root',
    fx.root,
    '--user-id',
    USER_ID,
    '--workspace-id',
    WORKSPACE_ID,
  ];
}

describe('migrate-trash-per-workspace', () => {
  it('plan lists the moves and writes nothing', async () => {
    const fx = await setup();
    const result = await runScript(['plan', ...baseArgs(fx)]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain(`target user: ${USER_ID}`);
    expect(result.stdout).toContain(`target workspace: ${WORKSPACE_ID}`);
    expect(result.stdout).toContain(`move ${fx.entryA} a.md`);
    expect(result.stdout).toContain(`move ${fx.entryB} a.md`);
    expect(result.stdout).toContain('(deletedBy null -> attributed to target user)');
    expect(result.stdout).toContain('legacy entries: 2');
    expect(result.stdout).toContain('0 written.');
    expect(await exists(join(fx.trashParent, fx.entryA))).toBe(true);
    expect(await exists(join(fx.trashParent, fx.entryB))).toBe(true);
    expect(await exists(join(fx.trashParent, USER_ID, WORKSPACE_ID, fx.entryA))).toBe(false);
  });

  it('apply moves entries, fills null deletedBy, and leaves the old parent in place', async () => {
    const fx = await setup();
    const result = await runScript([
      'apply',
      ...baseArgs(fx),
      '--confirm-server-stopped',
    ]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('apply: moved 2, already migrated 0, skipped 3.');
    expect(result.stdout).toContain(`moved ${fx.entryA} a.md (deletedBy ${OLD_USER_ID} kept; not visible to target user until attributed)`);
    const destDir = join(fx.trashParent, USER_ID, WORKSPACE_ID);
    expect(await exists(join(destDir, fx.entryA))).toBe(true);
    expect(await exists(join(destDir, fx.entryB))).toBe(true);
    expect(await exists(join(fx.trashParent, fx.entryA))).toBe(false);
    expect(await exists(join(fx.trashParent, fx.entryB))).toBe(false);
    const metaA = JSON.parse(
      await readFile(join(destDir, fx.entryA, 'meta.json'), 'utf8'),
    ) as Record<string, unknown>;
    expect(metaA['deletedBy']).toBe(OLD_USER_ID);
    const metaB = JSON.parse(
      await readFile(join(destDir, fx.entryB, 'meta.json'), 'utf8'),
    ) as Record<string, unknown>;
    expect(metaB['deletedBy']).toBe(USER_ID);
    expect(await readFile(join(destDir, fx.entryB, 'blob'), 'utf8')).toBe('x');
    // The old parent stays (user directory, corrupt entry, junk).
    expect(await exists(fx.trashParent)).toBe(true);
    const names = await readdir(fx.trashParent);
    expect(names).toContain(USER_ID);
    expect(names).toContain('junk.txt');
    expect(result.stdout).toContain('left in place');
  });

  it('a rerun after apply is a no-op success', async () => {
    const fx = await setup();
    const first = await runScript(['apply', ...baseArgs(fx), '--confirm-server-stopped']);
    expect(first.code).toBe(0);
    const second = await runScript(['apply', ...baseArgs(fx), '--confirm-server-stopped']);
    expect(second.code).toBe(0);
    // Nothing is left at the source: moved 0. "Already migrated"
    // counts legacy entries still at the source whose destination
    // already holds them, which is 0 after a complete apply.
    expect(second.stdout).toContain('apply: moved 0, already migrated 0, skipped 3.');
    const plan = await runScript(['plan', ...baseArgs(fx)]);
    expect(plan.code).toBe(0);
    expect(plan.stdout).toContain('legacy entries: 0');
  });

  it('apply without --confirm-server-stopped refuses and writes nothing', async () => {
    const fx = await setup();
    const result = await runScript(['apply', ...baseArgs(fx)]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('--confirm-server-stopped');
    expect(await exists(join(fx.trashParent, fx.entryA))).toBe(true);
    expect(await exists(join(fx.trashParent, USER_ID, WORKSPACE_ID, fx.entryA))).toBe(false);
  });

  it('refuses without identity and without DATABASE_URL', async () => {
    const fx = await setup();
    const result = await runScript(['plan', '--workspace-root', fx.root]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('DATABASE_URL is not set');
    expect(await exists(join(fx.trashParent, fx.entryA))).toBe(true);
  });

  it('refuses an invalid user id and an unknown mode', async () => {
    const fx = await setup();
    const badId = await runScript([
      'plan',
      '--workspace-root',
      fx.root,
      '--user-id',
      'not-a-uuid',
      '--workspace-id',
      WORKSPACE_ID,
    ]);
    expect(badId.code).toBe(2);
    expect(badId.stderr).toContain('not a valid UUID');
    const badMode = await runScript(['explode', ...baseArgs(fx)]);
    expect(badMode.code).toBe(2);
    expect(badMode.stderr).toContain('mode must be plan, dry-run, or apply');
  });

  it('skips a legacy entry already at its destination', async () => {
    const fx = await setup();
    const destDir = join(fx.trashParent, USER_ID, WORKSPACE_ID);
    // entryB already sits at its destination (same id, same owner
    // after attribution) while still present at the source: a
    // rerun, or an operator copy, must not move it twice.
    await seedEntry(destDir, fx.entryB, USER_ID);
    const result = await runScript(['apply', ...baseArgs(fx), '--confirm-server-stopped']);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('apply: moved 1, already migrated 1, skipped 3.');
    expect(await exists(join(fx.trashParent, fx.entryB))).toBe(true);
    expect(await exists(join(destDir, fx.entryB))).toBe(true);
    expect(await exists(join(destDir, fx.entryA))).toBe(true);
    expect(await exists(join(fx.trashParent, fx.entryA))).toBe(false);
  });

  it('refuses when the destination already holds a foreign entry', async () => {
    const fx = await setup();
    const destDir = join(fx.trashParent, USER_ID, WORKSPACE_ID);
    await seedEntry(destDir, fx.entryA, '44444444-4444-4444-8444-444444444444');
    const result = await runScript(['apply', ...baseArgs(fx), '--confirm-server-stopped']);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('belongs to a different user');
    // The conflict is detected in the pre-pass, before any move:
    // both legacy entries are still in place.
    expect(await exists(join(fx.trashParent, fx.entryA))).toBe(true);
    expect(await exists(join(fx.trashParent, fx.entryB))).toBe(true);
    expect(await exists(join(destDir, fx.entryA))).toBe(true);
  });
});
