// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork, licensed under the GNU General Public License v3.
// See LICENSE and FORK.md.

// Workspace reconcile routes (V3-05 part 4, wave 3B overlap, plus
// the W4-WIRE status route): POST /api/workspace/reconcile (trigger)
// and GET /api/workspace/reconcile (status + last report). Both
// registrars share one ReconcileJobRegistry instance supplied by
// the reconcile registration adapter (rank 70); the GET route
// reads the registry the POST route writes, so the two must never
// receive different instances.
//
// Contract: kontrak-api-kanonis.md section 3.1 with the semantics
// of desain-workspace-api.md section 4.5. Request JSON
// `{ full, dryRun }`, both optional booleans; `full` defaults to
// true and is the only mode in MVP, so `full: false` answers 400
// validation_failed; `dryRun` defaults to false. Unknown body
// fields (including workspaceId, kontrak 1.1) answer 400
// validation_failed with details.fields (kontrak K-09). Success
// is 202 with the canonical envelope carrying
// `{ jobId, status: "running", full, dryRun, startedAt }` in ISO
// 8601 UTC. A second POST while a run is in flight answers 409
// reconcile_already_running and never queues.
//
// Auth, CSRF, and Origin are enforced by the frozen global hook
// (middleware/auth-hook.ts); this route only declares
// requiresAuth. The handler answers 202 as soon as the job is
// claimed and runs the scan in the background: it never awaits
// the scan, so a slow vault cannot hold the request open.
//
// Fail-closed wiring: when no index port, no workspace root, or
// no identity resolver is injected, the POST handler answers 503
// service_unavailable after auth passes, exactly like the write
// routes behave without ports. No fake index is ever consulted:
// with no index, every disk file would look like orphan drift.
// The reconcile adapter wires the real V3-06 index port and the
// session-to-workspace resolver by passing them to
// registerWorkspaceReconcileRoutes, and MUST pass one shared
// ReconcileJobRegistry instance to both this route and the GET
// status route (see services/workspace/reconcile.ts). No repair
// port is wired in MVP: scans report drift honestly with zero
// repairs, and driftRemaining equals driftFound until a repair
// slice lands.
//
// GET status semantics (desain-workspace-api.md section 4.5):
// `lastRun` is the newest completed report, or null when no scan
// has completed (a failed tail does not erase the last completed
// report). `driftWarning` follows the alert table: 5 or more
// remaining drift entries, or 1 percent or more of scanned files.
// `driftCritical` follows the same table: 50 or more remaining
// entries, 5 percent or more, the same path drifting in two
// consecutive full scans, or two total job failures in a row.
// `watcherDegraded` is true in MVP because no filesystem watcher
// is installed: polling is the live change path, which is the
// degraded watching mode by definition (desain 9.6). It must
// become watcher-health-driven when a watcher lands.
// `nextScheduledRunAt` is null in MVP because no periodic scan
// scheduler exists (the 15-minute scan is infra work, desain
// section 4.5 table, assumption A9); a null states that no run
// is scheduled rather than inventing a time.

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { getPrincipal } from '../middleware/auth-hook.js';
import { ApiError, successEnvelope } from '../plugins/envelope.js';
import {
  fieldError,
  rejectUnknownFields,
  requireJsonObject,
} from '../services/workspace/write-guards.js';
import type { WorkspaceIdentityResolver } from '../services/workspace/write-ports.js';
import { resolveWorkspaceRoot } from '../services/workspace/roots.js';
import {
  ReconcileJobRegistry,
  createReconcileJobId,
  runReconcileScan,
  type ReconcileIndexPort,
  type ReconcileRepairPort,
  type ReconcileReport,
} from '../services/workspace/reconcile.js';

export const RECONCILE_PATH = '/api/workspace/reconcile';

// Workspace JSON body limit from the contract catalog (kontrak 6.2:
// 64 KiB for workspace endpoints).
export const RECONCILE_BODY_LIMIT_BYTES = 64 * 1024;

export interface WorkspaceReconcileRouteDeps {
  workspaceRoot?: string;
  resolveIdentity?: WorkspaceIdentityResolver;
  index?: ReconcileIndexPort;
  repairs?: ReconcileRepairPort;
  registry?: ReconcileJobRegistry;
}

interface ReconcileRequestOptions {
  full: boolean;
  dryRun: boolean;
}

// An absent body means defaults: both fields are optional, so a
// POST with no payload is the same as `{}`. A present body must be
// a JSON object; arrays, null, and scalars answer invalid_json,
// and malformed JSON is caught by the global error handler before
// this code runs (AD-46).
function parseReconcileBody(body: unknown): ReconcileRequestOptions {
  const record = body === undefined ? {} : requireJsonObject(body);
  rejectUnknownFields(record, ['full', 'dryRun']);
  const full = record['full'];
  if (full !== undefined && typeof full !== 'boolean') {
    throw fieldError('full', 'expected a boolean');
  }
  if (full === false) {
    throw fieldError('full', 'only full scans are supported');
  }
  const dryRun = record['dryRun'];
  if (dryRun !== undefined && typeof dryRun !== 'boolean') {
    throw fieldError('dryRun', 'expected a boolean');
  }
  return { full: true, dryRun: dryRun === true };
}

export async function registerWorkspaceReconcileRoutes(
  app: FastifyInstance,
  deps: WorkspaceReconcileRouteDeps,
): Promise<void> {
  const registry = deps.registry ?? new ReconcileJobRegistry();

  app.post(
    RECONCILE_PATH,
    { config: { requiresAuth: true }, bodyLimit: RECONCILE_BODY_LIMIT_BYTES },
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (
        deps.index === undefined ||
        deps.workspaceRoot === undefined ||
        deps.workspaceRoot === '' ||
        deps.resolveIdentity === undefined
      ) {
        throw ApiError.serviceUnavailable();
      }
      const index = deps.index;
      const resolveIdentity = deps.resolveIdentity;
      const options = parseReconcileBody(request.body);
      const principal = getPrincipal(request);
      if (principal === undefined) {
        throw ApiError.unauthenticated();
      }
      // Fase 2, S-P0-13 (AD-1112 D2): a null identity answers the
      // generic 404 (AD-08), not 503. The scan runs inside the
      // resolved identity's directory.
      const { identity, root: workspaceRoot } = await resolveWorkspaceRoot(
        principal,
        resolveIdentity,
        deps.workspaceRoot,
      );
      const startedAt = new Date();
      const jobId = createReconcileJobId();
      // AD-1112 D4: single flight is per owner, so a second POST
      // is rejected 409 only while the caller's own run is in
      // flight; another workspace's run does not block this one.
      const claimed = registry.tryStart(jobId, identity.workspaceId, options.full, options.dryRun, startedAt);
      if (claimed === null) {
        throw new ApiError(409, 'reconcile_already_running', 'A reconciliation is already running.');
      }
      // Fire and forget, with the outcome recorded on the registry.
      // The promise never rejects outward: runReconcileScan errors
      // mark the job failed instead of surfacing as an unhandled
      // rejection after the 202 has been sent.
      void (async () => {
        try {
          const report = await runReconcileScan({
            jobId,
            workspaceId: identity.workspaceId,
            workspaceRoot,
            index,
            repairs: deps.repairs,
            dryRun: options.dryRun,
            startedAt,
          });
          registry.complete(jobId, report);
        } catch {
          registry.fail(jobId, new Date());
          request.log.error({ jobId }, 'reconciliation job failed');
        }
      })();
      reply.code(202);
      reply.send(
        successEnvelope({
          jobId,
          status: 'running',
          full: options.full,
          dryRun: options.dryRun,
          startedAt: startedAt.toISOString(),
        }),
      );
    },
  );
}

// ---------------------------------------------------------------------------
// GET status route (W4-WIRE)
// ---------------------------------------------------------------------------

export interface ReconcileStatusResponse {
  running: boolean;
  lastRun: ReconcileReport | null;
  driftWarning: boolean;
  driftCritical: boolean;
  watcherDegraded: boolean;
  nextScheduledRunAt: string | null;
}

const DRIFT_WARNING_COUNT = 5;
const DRIFT_WARNING_RATIO = 0.01;
const DRIFT_CRITICAL_COUNT = 50;
const DRIFT_CRITICAL_RATIO = 0.05;
const DRIFT_CRITICAL_FAILURE_STREAK = 2;

// Pure status computation over the shared registry, so the alert
// rules are unit-testable without HTTP. Thresholds are the desain
// 4.5 alert table, applied to driftRemaining (post-repair drift;
// with no repair port wired, equal to driftFound). The
// same-path-in-two-scans rule compares the driftPaths of the two
// newest completed reports; driftPaths is capped at 100 entries,
// so the comparison is over the reported prefix, which is the
// only drift evidence the status surface keeps.
//
// Owner scoping (Fase 2, G-F2-6, desain isolasi 4.4): ownerKey is
// the requesting identity's workspace id, and every registry read
// below is keyed by it, so the answer carries only the caller's
// own running state, last report (including driftPaths), and
// failure streak. A null ownerKey is the no-identity-system case
// (no resolver wired): the registry then answers its global view,
// which is empty by construction because POST can never start a
// job without a resolver.
export function computeReconcileStatus(
  registry: ReconcileJobRegistry,
  ownerKey: string | null,
): ReconcileStatusResponse {
  const running = registry.running(ownerKey) !== null;
  const lastRun = registry.lastCompletedReport(ownerKey);
  let driftWarning = false;
  let driftCritical = false;
  if (lastRun !== null) {
    const ratio = lastRun.filesScanned > 0 ? lastRun.driftRemaining / lastRun.filesScanned : 0;
    driftWarning =
      lastRun.driftRemaining >= DRIFT_WARNING_COUNT || ratio >= DRIFT_WARNING_RATIO;
    const completed = registry
      .finishedHistory(ownerKey)
      .filter((record) => record.status === 'completed' && record.report !== null);
    const previous = completed[1]?.report ?? null;
    const repeatedPath =
      previous !== null &&
      lastRun.driftPaths.some((path) => previous.driftPaths.includes(path));
    driftCritical =
      lastRun.driftRemaining >= DRIFT_CRITICAL_COUNT ||
      ratio >= DRIFT_CRITICAL_RATIO ||
      repeatedPath;
  }
  if (registry.consecutiveFailures(ownerKey) >= DRIFT_CRITICAL_FAILURE_STREAK) {
    driftCritical = true;
  }
  return {
    running,
    lastRun,
    driftWarning,
    driftCritical,
    // No filesystem watcher is installed in MVP (see the module
    // header): watching runs degraded, through polling.
    watcherDegraded: true,
    // No periodic scheduler exists in MVP (see the module header).
    nextScheduledRunAt: null,
  };
}

export interface WorkspaceReconcileStatusRouteDeps {
  registry: ReconcileJobRegistry;
  // Identity resolver (AD-1112 D4, desain isolasi 4.4): GET
  // answers only the requesting identity's own status. A null
  // identity answers the generic 404 (AD-08), like POST. When
  // no resolver is wired (no DATABASE_URL, no identity system),
  // the status answers the registry's global view, which is
  // empty by construction because POST can never start a job.
  resolveIdentity?: WorkspaceIdentityResolver;
}

export async function registerWorkspaceReconcileStatusRoutes(
  app: FastifyInstance,
  deps: WorkspaceReconcileStatusRouteDeps,
): Promise<void> {
  app.get(
    RECONCILE_PATH,
    { config: { requiresAuth: true } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      // DA-05-04: status membaca principal seperti handler lain; tanpa
      // sesi jawab 401, bukan status registry global tanpa pemeriksaan.
      const principal = getPrincipal(request);
      if (principal === undefined) {
        throw ApiError.unauthenticated();
      }
      let ownerKey: string | null = null;
      if (deps.resolveIdentity !== undefined) {
        const identity = await deps.resolveIdentity(principal);
        if (identity === null) {
          throw ApiError.notFound();
        }
        ownerKey = identity.workspaceId;
      }
      reply.send(successEnvelope(computeReconcileStatus(deps.registry, ownerKey)));
    },
  );
}
