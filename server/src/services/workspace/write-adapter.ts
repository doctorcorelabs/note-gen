// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork, licensed under the GNU General Public License v3.
// See LICENSE and FORK.md.

// Thin adapter from the frozen V3-04a path/revision modules
// (server/src/lib/paths.ts, server/src/lib/revision.ts) to the
// workspace write ports (write-ports.ts). Landed by the V3-04b
// integrator from the trial-verified code in
// laporan-v3-04b-workspace-write.md; wired in the app.ts write
// block.
//
// The adapter contains NO validation or hashing logic of its own:
// it only maps the frozen modules' error classes to ApiError codes
// and binds the workspace key the same way the read side does
// (injected UUID, else the resolved workspace root).

import {
  InvalidWorkspacePathError,
  WorkspaceRootUnavailableError,
  WorkspaceSymlinkError,
  assertNoSymlinkComponents,
  validateWorkspacePath,
} from '../../lib/paths.js';
import { buildRevision } from '../../lib/revision.js';
import { ApiError } from '../../plugins/envelope.js';
import type {
  ResolvedWorkspacePath,
  RevisionPort,
  WorkspacePathPort,
  WorkspaceWritePorts,
} from './write-ports.js';

// Fase 2, S-P0-13 (AD-1112 D1/D2): the path port holds no root. The
// caller supplies the per-workspace root on every call, so one port
// serves every identity and the root can never leak across requests.
export function createV304aPathPort(): WorkspacePathPort {
  return {
    async resolveWritePath(input: unknown, workspaceRoot: string): Promise<ResolvedWorkspacePath> {
      if (workspaceRoot === undefined || workspaceRoot === '') {
        throw ApiError.serviceUnavailable();
      }
      let validated;
      try {
        validated = validateWorkspacePath(input);
      } catch (error) {
        if (error instanceof InvalidWorkspacePathError) {
          throw ApiError.invalidPath();
        }
        throw error;
      }
      // Writes reject hidden (dot-segment) paths with 400
      // invalid_path (desain section 8.6); the root itself is
      // never a write target.
      if (validated.hidden || validated.isRoot) {
        throw ApiError.invalidPath();
      }
      try {
        const absolute = await assertNoSymlinkComponents(workspaceRoot, validated);
        return { normalized: validated.path, absolute };
      } catch (error) {
        if (error instanceof WorkspaceSymlinkError) {
          throw new ApiError(400, 'symlink_not_allowed', 'Symlinks are not allowed.');
        }
        if (error instanceof WorkspaceRootUnavailableError) {
          throw ApiError.serviceUnavailable();
        }
        if (error instanceof InvalidWorkspacePathError) {
          throw ApiError.invalidPath();
        }
        throw error;
      }
    },
  };
}

// Fase 2, S-P0-13 (AD-1112): the revision port holds no key. The
// caller supplies the workspace UUID of the resolved identity on
// every call, so revisions are stable across the section-5
// migration and identical on the read and write sides.
export function createV304aRevisionPort(): RevisionPort {
  return {
    compute(normalizedPath: string, content: Buffer, workspaceKey: string): string {
      return buildRevision(workspaceKey, normalizedPath, content);
    },
  };
}

// Paths + revisions only. The index, event, and idempotency ports
// are wired by the integrator from the PG adapters
// (write-index-pg.ts, write-idempotency.ts) and the V3-08 event
// publisher; until then writes succeed with null versions and no
// key replay, exactly as the port contract documents.
export function createV304aWritePorts(): WorkspaceWritePorts {
  return {
    paths: createV304aPathPort(),
    revisions: createV304aRevisionPort(),
  };
}
