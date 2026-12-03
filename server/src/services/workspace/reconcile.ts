// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork, licensed under the GNU General Public License v3.
// See LICENSE and FORK.md.

// Workspace reconciliation service (V3-05, wave 3B overlap).
//
// Compares the on-disk workspace tree against the files index and
// reports the drift, following desain-workspace-api.md section 4.3.
// Reconciliation repairs the index only; it never writes, moves, or
// deletes a file on disk. The one exception in the design (cleaning
// stale `.notegen-tmp-*` files) is not implemented in this slice.
//
// Index seam (read this before wiring): the real index lands in
// V3-06. This module consumes the index through the
// ReconcileIndexPort interface below, a READ port over the same
// `files` table the V3-04b write path upserts
// (services/workspace/write-index-pg.ts). The V3-04b
// WorkspaceIndexPort (write-ports.ts) has no list operation, so
// this module defines its own read port instead of reusing that
// interface; V3-06 implements ReconcileIndexPort over Postgres and
// may merge the two ports by amendment. This module must never
// import the Postgres adapter directly: tests run against a fake
// index, and production wiring is the integrator's step.
//
// Row vocabulary: path, contentHash (hex SHA-256 of the content
// bytes alone, files.content_hash), sizeBytes, and version, copied
// from the `files` table. The table has no mtime column, so the
// size-plus-mtime fast path in desain 4.3 step 3 cannot run
// against this schema: every disk file is hashed. A fast path
// needs a schema amendment that adds a stored mtime first.
//
// Drift categories (desain 4.3 step 4):
// - orphanDisk: on disk, no active index row.
// - phantomIndex: active index row, nothing on disk at that path.
// - hashMismatch: present in both, content hash differs.
// - metadataMismatch: hash matches but the stored sizeBytes
//   differs from disk. Version alone is never drift: version is an
//   index-internal counter with no disk counterpart. An index row
//   whose path names a disk directory is not drift either: directory
//   rows are not owned by this slice, and the write path never
//   creates them.
//
// Repairs: the optional ReconcileRepairPort applies the diff to
// the index. When no repair port is injected, or when dryRun is
// true, no repair is attempted and the report honestly records
// driftRepaired 0 with driftRemaining equal to driftFound. This
// slice never claims a repair it did not perform. The repair port
// is the V3-06 seam for index mutation plus event publication
// (desain 4.3 step 5); lock-aware skipping (skippedLocked) belongs
// to that implementation, and this slice always reports 0 because
// it takes no per-path locks itself.
//
// Job records live in the in-memory ReconcileJobRegistry. That is
// acceptable for MVP per the V3-05 brief: persistence is NOT
// required and is NOT implemented. A restart loses the running and
// last-run state, and a job in flight at restart simply never
// completes. No job queue schema is invented here: a run is one
// async function call guarded by the single-flight registry.

import { constants as fsConstants, lstat, open, readdir, realpath, stat } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { ApiError } from '../../plugins/envelope.js';
import { contentHash } from '../../lib/revision.js';

export const RECONCILE_JOB_ID_PREFIX = 'rec-';
export const DRIFT_PATHS_LIMIT = 100;

export type DriftCategory = 'orphanDisk' | 'phantomIndex' | 'hashMismatch' | 'metadataMismatch';

// One active row of the files index, as the reconcile read port
// returns it. Only the fields the diff needs; the row id and
// mimeType are not consulted.
export interface ReconcileIndexRow {
  path: string;
  contentHash: string;
  sizeBytes: number;
  version: number;
}

// Read port over the files index. V3-06 implements this over
// Postgres (all active rows for one workspace, deletedAt null).
// The workspace id comes from the session, never from the client.
export interface ReconcileIndexPort {
  listActiveRows(workspaceId: string): Promise<readonly ReconcileIndexRow[]>;
}

// One file found on disk during the tree walk: the same snapshot
// feeds both the hash and the size, so the two can never describe
// different moments of a file that changed mid-scan.
export interface DiskFileEntry {
  path: string;
  sizeBytes: number;
  contentHash: string;
}

export interface DriftEntry {
  path: string;
  category: DriftCategory;
  disk: DiskFileEntry | null;
  index: ReconcileIndexRow | null;
}

// Repair port: applies a computed diff to the index. The return
// value is the number of drift entries actually repaired; the
// caller clamps it to the range 0 to drift.length. Event
// publication and per-path locking are the implementation's job
// (desain 4.3 steps 5 and 7). Absent until V3-06 wires it.
export interface ReconcileRepairPort {
  applyRepairs(workspaceId: string, drift: readonly DriftEntry[]): Promise<{ repaired: number }>;
}

export interface DriftCategories {
  orphanDisk: number;
  phantomIndex: number;
  hashMismatch: number;
  metadataMismatch: number;
}

export interface ReconcileDiff {
  entries: DriftEntry[];
  categories: DriftCategories;
  filesScanned: number;
  indexRowsChecked: number;
}

// Last-run report shape, mirroring the `lastRun` object of
// GET /api/workspace/reconcile in desain 4.5. The GET route is a
// separate V3-05 part and reads this report from the shared
// registry; this module only produces and stores it.
export interface ReconcileReport {
  jobId: string;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  filesScanned: number;
  indexRowsChecked: number;
  driftFound: number;
  driftRepaired: number;
  driftRemaining: number;
  skippedLocked: number;
  categories: DriftCategories;
  dryRun: boolean;
  driftPaths: string[];
  driftPathsTruncated: boolean;
  status: 'completed';
}

export function createReconcileJobId(): string {
  return `${RECONCILE_JOB_ID_PREFIX}${randomUUID()}`;
}

// Code-unit comparison, case sensitive, no locale (same ordering
// rule as the read service).
function compareStrings(a: string, b: string): number {
  if (a === b) {
    return 0;
  }
  return a < b ? -1 : 1;
}

// Pure diff: disk entries and index rows in, classified drift out.
// Directory paths on disk suppress phantomIndex for index rows
// that name them (see the module comment).
export function computeReconcileDiff(
  diskFiles: readonly DiskFileEntry[],
  indexRows: readonly ReconcileIndexRow[],
  diskDirectories: ReadonlySet<string>,
): ReconcileDiff {
  const indexByPath = new Map<string, ReconcileIndexRow>();
  for (const row of indexRows) {
    // The unique partial index on (workspace_id, path) forbids two
    // active rows for one path; last wins defensively so a corrupt
    // port result degrades to one comparison instead of a crash.
    indexByPath.set(row.path, row);
  }
  const diskByPath = new Map<string, DiskFileEntry>();
  for (const file of diskFiles) {
    diskByPath.set(file.path, file);
  }
  const entries: DriftEntry[] = [];
  for (const file of diskFiles) {
    const row = indexByPath.get(file.path);
    if (row === undefined) {
      entries.push({ path: file.path, category: 'orphanDisk', disk: file, index: null });
    } else if (row.contentHash !== file.contentHash) {
      entries.push({ path: file.path, category: 'hashMismatch', disk: file, index: row });
    } else if (row.sizeBytes !== file.sizeBytes) {
      entries.push({ path: file.path, category: 'metadataMismatch', disk: file, index: row });
    }
  }
  for (const row of indexRows) {
    if (!diskByPath.has(row.path) && !diskDirectories.has(row.path)) {
      entries.push({ path: row.path, category: 'phantomIndex', disk: null, index: row });
    }
  }
  entries.sort((a, b) => compareStrings(a.path, b.path));
  const categories: DriftCategories = {
    orphanDisk: 0,
    phantomIndex: 0,
    hashMismatch: 0,
    metadataMismatch: 0,
  };
  for (const entry of entries) {
    categories[entry.category] += 1;
  }
  return {
    entries,
    categories,
    filesScanned: diskFiles.length,
    indexRowsChecked: indexRows.length,
  };
}

async function readFileNoFollow(fsPath: string): Promise<Buffer | null> {
  let handle;
  try {
    handle = await open(fsPath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error) {
      const code = (error as { code?: unknown }).code;
      if (code === 'ENOENT' || code === 'ELOOP' || code === 'ENOTDIR') {
        return null;
      }
    }
    throw error;
  }
  try {
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

export interface WorkspaceTreeSnapshot {
  files: DiskFileEntry[];
  directories: Set<string>;
}

// Walk the workspace tree (desain 4.3 step 1): recursive from the
// root, skipping dot-segment entries, symlinks (never followed,
// never reported as drift), and non-file non-directory entries.
// Temporary `.notegen-tmp-*` files start with a dot, so the dot
// rule skips them too. Trash lives outside the root and is never
// walked. Files that vanish mid-scan are absent from the snapshot,
// not drift. A missing or unreadable root answers 503
// service_unavailable, the same mapping the read service uses.
export async function scanWorkspaceTree(workspaceRoot: string): Promise<WorkspaceTreeSnapshot> {
  let rootReal: string;
  try {
    rootReal = await realpath(workspaceRoot);
  } catch {
    throw ApiError.serviceUnavailable();
  }
  let rootStats;
  try {
    rootStats = await stat(rootReal);
  } catch {
    throw ApiError.serviceUnavailable();
  }
  if (!rootStats.isDirectory()) {
    throw ApiError.serviceUnavailable();
  }
  const files: DiskFileEntry[] = [];
  const directories = new Set<string>();
  const stack: string[] = [''];
  while (stack.length > 0) {
    const current = stack.pop() as string;
    const currentFs = current === '' ? rootReal : join(rootReal, ...current.split('/'));
    const dirents = await readdir(currentFs, { withFileTypes: true });
    for (const dirent of dirents) {
      if (dirent.name.startsWith('.')) {
        continue;
      }
      const childPath = current === '' ? dirent.name : `${current}/${dirent.name}`;
      const childFs = join(currentFs, dirent.name);
      let childStats;
      try {
        childStats = await lstat(childFs);
      } catch {
        continue;
      }
      if (childStats.isSymbolicLink()) {
        continue;
      }
      if (childStats.isDirectory()) {
        directories.add(childPath);
        stack.push(childPath);
      } else if (childStats.isFile()) {
        const bytes = await readFileNoFollow(childFs);
        if (bytes === null) {
          continue;
        }
        files.push({ path: childPath, sizeBytes: bytes.length, contentHash: contentHash(bytes) });
      }
    }
  }
  files.sort((a, b) => compareStrings(a.path, b.path));
  return { files, directories };
}

export interface ReconcileScanInput {
  jobId: string;
  workspaceId: string;
  workspaceRoot: string;
  index: ReconcileIndexPort;
  repairs?: ReconcileRepairPort;
  dryRun: boolean;
  startedAt: Date;
}

// One full scan: walk disk, read the index, diff, and (unless this
// is a dry run or no repair port is wired) apply repairs through
// the port. Throws when the walk or the index read fails; the
// caller records the failure on the job. Never touches disk
// contents: the only mutation path is the repair port, which
// writes the index, never files.
export async function runReconcileScan(input: ReconcileScanInput): Promise<ReconcileReport> {
  const snapshot = await scanWorkspaceTree(input.workspaceRoot);
  const rows = await input.index.listActiveRows(input.workspaceId);
  const diff = computeReconcileDiff(snapshot.files, rows, snapshot.directories);
  let repaired = 0;
  if (!input.dryRun && input.repairs !== undefined && diff.entries.length > 0) {
    const result = await input.repairs.applyRepairs(input.workspaceId, diff.entries);
    repaired = Math.max(0, Math.min(diff.entries.length, result.repaired));
  }
  const finishedAt = new Date();
  const driftPaths = diff.entries.slice(0, DRIFT_PATHS_LIMIT).map((entry) => entry.path);
  return {
    jobId: input.jobId,
    startedAt: input.startedAt.toISOString(),
    finishedAt: finishedAt.toISOString(),
    durationMs: finishedAt.getTime() - input.startedAt.getTime(),
    filesScanned: diff.filesScanned,
    indexRowsChecked: diff.indexRowsChecked,
    driftFound: diff.entries.length,
    driftRepaired: repaired,
    driftRemaining: diff.entries.length - repaired,
    skippedLocked: 0,
    categories: diff.categories,
    dryRun: input.dryRun,
    driftPaths,
    driftPathsTruncated: diff.entries.length > DRIFT_PATHS_LIMIT,
    status: 'completed',
  };
}

export type ReconcileJobStatus = 'running' | 'completed' | 'failed';

export interface ReconcileJobRecord {
  jobId: string;
  // Workspace id of the requesting identity (AD-1112 D4): the
  // owner whose jobs this record belongs to. Every registry read
  // is keyed by it, so one workspace never sees another's jobs
  // or reports.
  ownerKey: string;
  status: ReconcileJobStatus;
  full: boolean;
  dryRun: boolean;
  startedAt: string;
  finishedAt: string | null;
  report: ReconcileReport | null;
}

// In-memory, single-flight job registry. At most one job runs at a
// time per OWNER (workspace id): tryStart is a synchronous
// check-and-set per owner, so a second POST while the caller's own
// run is in flight is rejected 409 without ever queueing (kontrak
// 3.1, desain 4.5), while another workspace's POST is accepted
// (AD-1112 D4, desain isolasi 4.4). The registry is process memory
// only: nothing here survives a restart, by design for MVP (see
// the module comment). The integrator MUST share one registry
// instance between the POST route in this slice and the future GET
// status route, or the GET route will see an empty registry.
//
// Owner scoping (Fase 2, G-F2-6, desain isolasi 4.4): every read
// accessor takes an ownerKey, the workspace id of the requesting
// identity, and sees only that owner's jobs: its running job, its
// last completed report (including driftPaths), its finished
// history for the repeated-path rule, and its own failure streak.
// A null ownerKey means no identity system is wired at all (no
// DATABASE_URL): the accessors then answer the global aggregate
// view. That view is safe because POST can never start a job
// without an identity resolver, so the registry is empty by
// construction in that deployment; the GET route passes null only
// in that case. Callers with an identity MUST pass its workspace
// id, never null.
//
// W4-WIRE addition: the registry also keeps the two most recent
// finished records plus the consecutive-failure streak, so the GET
// status route can evaluate the desain 4.5 alert rules that span
// runs (same path drifting in two consecutive full scans, two
// total failures in a row). The history is additive: tryStart,
// complete, fail, running, lastRecord, lastReport, and waitForIdle
// keep their exact prior behavior, now per owner.
interface OwnerBucket {
  runningJob: ReconcileJobRecord | null;
  lastFinished: ReconcileJobRecord | null;
  finishedRecords: ReconcileJobRecord[];
  failureStreak: number;
  idleWaiters: Array<() => void>;
}

function newOwnerBucket(): OwnerBucket {
  return {
    runningJob: null,
    lastFinished: null,
    finishedRecords: [],
    failureStreak: 0,
    idleWaiters: [],
  };
}

export class ReconcileJobRegistry {
  private buckets = new Map<string, OwnerBucket>();

  private bucket(ownerKey: string): OwnerBucket {
    let bucket = this.buckets.get(ownerKey);
    if (bucket === undefined) {
      bucket = newOwnerBucket();
      this.buckets.set(ownerKey, bucket);
    }
    return bucket;
  }

  // The bucket holding the running job with this id, if any. Job
  // ids are random UUIDs, unique across owners, so a lookup by id
  // alone is unambiguous.
  private runningBucket(jobId: string): OwnerBucket | null {
    for (const bucket of this.buckets.values()) {
      if (bucket.runningJob !== null && bucket.runningJob.jobId === jobId) {
        return bucket;
      }
    }
    return null;
  }

  tryStart(
    jobId: string,
    ownerKey: string,
    full: boolean,
    dryRun: boolean,
    startedAt: Date,
  ): ReconcileJobRecord | null {
    const bucket = this.bucket(ownerKey);
    if (bucket.runningJob !== null) {
      return null;
    }
    const record: ReconcileJobRecord = {
      jobId,
      ownerKey,
      status: 'running',
      full,
      dryRun,
      startedAt: startedAt.toISOString(),
      finishedAt: null,
      report: null,
    };
    bucket.runningJob = record;
    return record;
  }

  complete(jobId: string, report: ReconcileReport): void {
    const bucket = this.runningBucket(jobId);
    if (bucket === null || bucket.runningJob === null) {
      return;
    }
    bucket.runningJob.status = 'completed';
    bucket.runningJob.finishedAt = report.finishedAt;
    bucket.runningJob.report = report;
    bucket.lastFinished = bucket.runningJob;
    bucket.runningJob = null;
    this.recordFinished(bucket, bucket.lastFinished);
    bucket.failureStreak = 0;
    this.notifyIdle(bucket);
  }

  fail(jobId: string, finishedAt: Date): void {
    const bucket = this.runningBucket(jobId);
    if (bucket === null || bucket.runningJob === null) {
      return;
    }
    bucket.runningJob.status = 'failed';
    bucket.runningJob.finishedAt = finishedAt.toISOString();
    bucket.lastFinished = bucket.runningJob;
    bucket.runningJob = null;
    this.recordFinished(bucket, bucket.lastFinished);
    bucket.failureStreak += 1;
    this.notifyIdle(bucket);
  }

  private recordFinished(bucket: OwnerBucket, record: ReconcileJobRecord): void {
    bucket.finishedRecords.unshift(record);
    if (bucket.finishedRecords.length > 2) {
      bucket.finishedRecords.length = 2;
    }
  }

  running(ownerKey: string | null): ReconcileJobRecord | null {
    if (ownerKey !== null) {
      return this.buckets.get(ownerKey)?.runningJob ?? null;
    }
    for (const bucket of this.buckets.values()) {
      if (bucket.runningJob !== null) {
        return bucket.runningJob;
      }
    }
    return null;
  }

  lastRecord(ownerKey: string | null): ReconcileJobRecord | null {
    if (ownerKey !== null) {
      return this.buckets.get(ownerKey)?.lastFinished ?? null;
    }
    let newest: ReconcileJobRecord | null = null;
    for (const bucket of this.buckets.values()) {
      const candidate = bucket.lastFinished;
      if (
        candidate !== null &&
        (newest === null ||
          (candidate.finishedAt !== null &&
            (newest.finishedAt === null || candidate.finishedAt > newest.finishedAt)))
      ) {
        newest = candidate;
      }
    }
    return newest;
  }

  lastReport(ownerKey: string | null): ReconcileReport | null {
    return this.lastRecord(ownerKey)?.report ?? null;
  }

  // The two most recent finished records, most recent first. An
  // empty array means no job has finished yet. Failed records are
  // included with a null report; callers that need reports filter
  // by status. A null owner merges every owner's history, most
  // recent first, capped at two.
  finishedHistory(ownerKey: string | null): readonly ReconcileJobRecord[] {
    if (ownerKey !== null) {
      return [...(this.buckets.get(ownerKey)?.finishedRecords ?? [])];
    }
    const merged: ReconcileJobRecord[] = [];
    for (const bucket of this.buckets.values()) {
      merged.push(...bucket.finishedRecords);
    }
    merged.sort((a, b) => {
      if (a.finishedAt === b.finishedAt) return 0;
      if (a.finishedAt === null) return 1;
      if (b.finishedAt === null) return -1;
      return a.finishedAt < b.finishedAt ? 1 : -1;
    });
    return merged.slice(0, 2);
  }

  // The newest completed report, skipping a failed tail: a failed
  // run has no report, but the last completed scan still describes
  // the known drift state. Null when no job has completed yet.
  lastCompletedReport(ownerKey: string | null): ReconcileReport | null {
    for (const record of this.finishedHistory(ownerKey)) {
      if (record.status === 'completed' && record.report !== null) {
        return record.report;
      }
    }
    return null;
  }

  // Consecutive total failures, reset by the next completed run.
  // Two in a row is a critical alert (desain 4.5 alert table).
  // A null owner answers the worst streak across owners.
  consecutiveFailures(ownerKey: string | null): number {
    if (ownerKey !== null) {
      return this.buckets.get(ownerKey)?.failureStreak ?? 0;
    }
    let worst = 0;
    for (const bucket of this.buckets.values()) {
      worst = Math.max(worst, bucket.failureStreak);
    }
    return worst;
  }

  waitForIdle(ownerKey: string | null): Promise<void> {
    if (ownerKey !== null) {
      const bucket = this.buckets.get(ownerKey);
      if (bucket === undefined || bucket.runningJob === null) {
        return Promise.resolve();
      }
      return new Promise((resolve) => {
        bucket.idleWaiters.push(resolve);
      });
    }
    const busy = [...this.buckets.values()].filter((bucket) => bucket.runningJob !== null);
    if (busy.length === 0) {
      return Promise.resolve();
    }
    return Promise.all(
      busy.map(
        (bucket) =>
          new Promise<void>((resolve) => {
            bucket.idleWaiters.push(resolve);
          }),
      ),
    ).then(() => undefined);
  }

  private notifyIdle(bucket: OwnerBucket): void {
    const waiters = bucket.idleWaiters;
    bucket.idleWaiters = [];
    for (const resolve of waiters) {
      resolve();
    }
  }
}
