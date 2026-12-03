// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork, licensed under the GNU General Public License v3.
// See LICENSE and FORK.md.

// TEST DOUBLES for the workspace write ports (V3-04b).
//
// These implementations exist ONLY under server/test/ so the write
// path can be exercised before V3-04a lands server/src/lib/paths.ts
// and server/src/lib/revision.ts. They implement the spec-faithful
// subset of desain-workspace-api.md needed by the write tests (path
// validation order, symlink containment, the section 3.1 revision
// formula) and MUST be replaced by the thin V3-04a adapter at
// integration time. Nothing in server/src/ imports this file, and
// no production behavior depends on it.
//
// The doubles are deliberately strict: any path or revision behavior
// the real V3-04a modules define differently must be caught by the
// V3-04a conformance tests, not papered over here. The path double
// was aligned 15 Nov 2026 to the frozen V3-04a module as pushed on
// branch web-workspace-read (strict segments: no slash collapsing,
// hidden segments rejected for writes).

import { createHash } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import type { SessionPrincipal } from '../../src/middleware/auth-hook.js';
import { ApiError } from '../../src/plugins/envelope.js';
import type {
  IdempotencyLookupInput,
  IdempotencyLookupResult,
  IdempotencyPort,
  IndexWriteInput,
  ResolvedWorkspacePath,
  RevisionPort,
  StoredIdempotentResponse,
  WorkspaceEventPort,
  WorkspaceIdentity,
  WorkspaceIdentityResolver,
  WorkspaceIndexPort,
  WorkspacePathPort,
  WorkspaceWriteEvent,
  WorkspaceWritePorts,
} from '../../src/services/workspace/write-ports.js';

export const TEST_WORKSPACE_KEY = 'test-workspace-key';
export const TEST_WORKSPACE_ID = '00000000-0000-4000-8000-000000000001';
export const TEST_USER_ID = '00000000-0000-4000-8000-000000000002';

const MAX_PATH_BYTES = 1024;
const MAX_SEGMENTS = 50;

function invalidPath(message: string): ApiError {
  return new ApiError(400, 'invalid_path', message);
}

// Spec-faithful subset of the path validation order in
// desain-workspace-api.md section 8 AS FROZEN BY V3-04a
// (server/src/lib/paths.ts, branch web-workspace-read): reject
// non-strings, empty input, NUL/control characters, backslashes,
// absolute paths, and drive letters; reject empty segments (double
// slashes and trailing slashes are ERRORS, never collapsed), dot
// segments, and dot-leading segments (hidden paths answer 400
// invalid_path on writes, desain section 8.6); enforce the byte and
// segment limits; then walk every existing path prefix and reject
// any symlink component. This double mirrors the frozen module
// exactly so the write tests pin the real contract; the V3-04a
// adapter replaces it without behavior change.
//
// Fase 2, S-P0-13 (AD-1112 D1/D2): the port holds no root. The
// caller supplies the per-workspace directory on every call, so
// one port serves every identity.
export function createTestPathPort(): WorkspacePathPort {
  return {
    async resolveWritePath(input: unknown, root: string): Promise<ResolvedWorkspacePath> {
      if (root === undefined || root === '') {
        throw ApiError.serviceUnavailable();
      }
      if (typeof input !== 'string' || input === '') {
        throw invalidPath('The workspace path is not valid.');
      }
      if (input.includes('\0') || [...input].some((ch) => ch.codePointAt(0)! < 0x20 || ch === '\u007f')) {
        throw invalidPath('The workspace path is not valid.');
      }
      if (input.includes('\\')) {
        throw invalidPath('The workspace path is not valid.');
      }
      if (input.startsWith('/') || /^[A-Za-z]:/.test(input)) {
        throw invalidPath('The workspace path is not valid.');
      }
      const normalized = input;
      if (normalized.endsWith('/')) {
        throw invalidPath('The workspace path is not valid.');
      }
      if (Buffer.byteLength(normalized, 'utf8') > MAX_PATH_BYTES) {
        throw invalidPath('The workspace path is not valid.');
      }
      const segments = normalized.split('/');
      if (segments.length > MAX_SEGMENTS) {
        throw invalidPath('The workspace path is not valid.');
      }
      for (const segment of segments) {
        if (segment === '' || segment === '.' || segment === '..' || segment.startsWith('.')) {
          throw invalidPath('The workspace path is not valid.');
        }
      }
      const base = await realpath(root);
      for (let i = 1; i <= segments.length; i += 1) {
        const prefix = join(base, ...segments.slice(0, i));
        let stat;
        try {
          stat = await lstat(prefix);
        } catch (error) {
          if ((error as { code?: unknown }).code === 'ENOENT') {
            break;
          }
          throw error;
        }
        if (stat.isSymbolicLink()) {
          throw new ApiError(400, 'symlink_not_allowed', 'The workspace path crosses a symbolic link.');
        }
      }
      return { normalized, absolute: join(base, ...segments) };
    },
  };
}

// The desain-workspace-api.md section 3.1 formula: sha256 over
// workspaceKey, NUL, normalized path, NUL, raw content bytes.
// Fase 2, S-P0-13 (AD-1112): the key is the workspace UUID of the
// resolved identity, supplied per call.
export function createTestRevisionPort(): RevisionPort {
  return {
    compute(normalizedPath: string, content: Buffer, workspaceKey: string): string {
      const digest = createHash('sha256')
        .update(workspaceKey, 'utf8')
        .update('\0', 'utf8')
        .update(normalizedPath, 'utf8')
        .update('\0', 'utf8')
        .update(content)
        .digest('hex');
      return `sha256:${digest}`;
    },
  };
}

export class FakeIndexPort implements WorkspaceIndexPort {
  readonly rows = new Map<string, { version: number; input: IndexWriteInput }>();
  failNext = false;

  async recordWrite(input: IndexWriteInput): Promise<{ version: number }> {
    if (this.failNext) {
      this.failNext = false;
      throw new Error('simulated index failure');
    }
    const key = `${input.workspaceId}\0${input.path}`;
    const existing = this.rows.get(key);
    const version = existing === undefined ? 1 : existing.version + 1;
    this.rows.set(key, { version, input });
    return { version };
  }

  async currentVersion(workspaceId: string, path: string): Promise<number | null> {
    return this.rows.get(`${workspaceId}\0${path}`)?.version ?? null;
  }
}

export class FakeEventPort implements WorkspaceEventPort {
  readonly batches: WorkspaceWriteEvent[][] = [];
  readonly all: WorkspaceWriteEvent[] = [];

  publish(events: readonly WorkspaceWriteEvent[]): void {
    const copy = [...events];
    this.batches.push(copy);
    this.all.push(...copy);
  }
}

export class FakeIdempotencyPort implements IdempotencyPort {
  private readonly entries = new Map<string, { requestHash: string; response: StoredIdempotentResponse }>();

  async lookup(input: IdempotencyLookupInput): Promise<IdempotencyLookupResult> {
    const entry = this.entries.get(`${input.userId}\0${input.scope}\0${input.key}`);
    if (entry === undefined) {
      return { outcome: 'miss' };
    }
    if (entry.requestHash !== input.requestHash) {
      return { outcome: 'reused' };
    }
    return { outcome: 'hit', response: entry.response };
  }

  async store(input: IdempotencyLookupInput & { response: StoredIdempotentResponse }): Promise<void> {
    this.entries.set(`${input.userId}\0${input.scope}\0${input.key}`, {
      requestHash: input.requestHash,
      response: input.response,
    });
  }
}

export interface TestPortsBundle {
  ports: WorkspaceWritePorts;
  index: FakeIndexPort;
  events: FakeEventPort;
  idempotency: FakeIdempotencyPort;
  resolveIdentity: WorkspaceIdentityResolver;
  // Fase 2, S-P0-13 (AD-1112 D1/D2): the parent root passed to the
  // routes, and the resolved identity's directory under it, where
  // specs seed files. The revision key is the workspace UUID.
  parentRoot: string;
  workspaceRoot: string;
  workspaceId: string;
  userId: string;
}

export function createTestPorts(
  parentRoot: string,
  options: { workspaceId?: string; userId?: string } = {},
): TestPortsBundle {
  const index = new FakeIndexPort();
  const events = new FakeEventPort();
  const idempotency = new FakeIdempotencyPort();
  const workspaceId = options.workspaceId ?? TEST_WORKSPACE_ID;
  const userId = options.userId ?? TEST_USER_ID;
  const ports: WorkspaceWritePorts = {
    paths: createTestPathPort(),
    revisions: createTestRevisionPort(),
    index,
    events,
    idempotency,
  };
  const resolveIdentity: WorkspaceIdentityResolver = async (
    _principal: SessionPrincipal,
  ): Promise<WorkspaceIdentity> => ({ workspaceId, userId, actorId: userId });
  const workspaceRoot = join(parentRoot, userId, workspaceId);
  return { ports, index, events, idempotency, resolveIdentity, parentRoot, workspaceRoot, workspaceId, userId };
}
