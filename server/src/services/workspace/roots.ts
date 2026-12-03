// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork, licensed under the GNU General Public License v3.
// See LICENSE and FORK.md.

// Per-workspace filesystem roots (Fase 2, G-F2-3, S-P0-13/14;
// AD-1112 D1/D2/D3; desain-isolasi-multi-account.md seksi 4.1/4.2;
// desain-auth seksi 9.3).
//
// D1: WORKSPACE_ROOT is the PARENT root holding one subdirectory per
// workspace; no new variable is introduced. Every function here takes
// that parent root, never a per-workspace directory.
// D2: identity maps to `<root>/<userId>/<workspaceId>/`, exactly as
// desain-auth 9.3.
// D3: TRASH_ROOT is the PARENT trash root; per-workspace trash is
// `<trashRoot>/<userId>/<workspaceId>/`. When TRASH_ROOT is unset,
// the parent trash root is derived from the parent workspace root
// the same way the old single trash directory was derived from the
// single workspace root: a sibling `.notegen-trash-<12 hex>` of the
// parent root, with the suffix from the SHA-256 of the parent root
// (today's derivation, applied one level up).
//
// Identity segments are UUIDs by construction (the Drizzle resolver
// returns workspaces.id and the session user id, both UUIDs). The
// segment check below is defense in depth for future callers: a
// non-UUID segment is a corrupt identity, answered as a server
// fault, never joined into a path and never reported to the client.

import { createHash } from 'node:crypto';
import { mkdir, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import type { SessionPrincipal } from '../../middleware/auth-hook.js';
import { ApiError } from '../../plugins/envelope.js';
import type { WorkspaceIdentity, WorkspaceIdentityResolver } from './write-ports.js';

const UUID_PATTERN = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

function requireUuidSegment(value: string): void {
  if (!UUID_PATTERN.test(value)) {
    // Merge S-P0-13/S-P0-14 (K-17): a corrupt identity segment is a
    // server fault, answered fail-closed 503 (ApiError), never a
    // plain Error that surfaces as 500. The header comment of this
    // file already documents this as a server fault.
    throw ApiError.serviceUnavailable();
  }
}

// D2: the workspace directory for one resolved identity.
export function workspaceRootFor(parentRoot: string, identity: WorkspaceIdentity): string {
  requireUuidSegment(identity.userId);
  requireUuidSegment(identity.workspaceId);
  return join(parentRoot, identity.userId, identity.workspaceId);
}

// D3: the parent trash root. An explicit TRASH_ROOT override is the
// parent directly; otherwise the parent is derived from the
// realpathed parent workspace root (sibling `.notegen-trash-<hash>`).
// Takes the realpathed parent root so the derived name is stable
// across spellings of the same directory.
export function trashParentRootFor(
  parentRootReal: string,
  trashRootOverride: string | undefined,
): string {
  if (trashRootOverride !== undefined && trashRootOverride !== '') {
    return resolve(trashRootOverride);
  }
  const suffix = createHash('sha256').update(parentRootReal, 'utf8').digest('hex').slice(0, 12);
  return join(dirname(parentRootReal), `.notegen-trash-${suffix}`);
}

// D3: the trash directory for one resolved identity, under the
// parent trash root.
export function trashRootFor(parentTrashRoot: string, identity: WorkspaceIdentity): string {
  requireUuidSegment(identity.userId);
  requireUuidSegment(identity.workspaceId);
  return join(parentTrashRoot, identity.userId, identity.workspaceId);
}

// Resolve the workspace identity for one request, failing closed.
// A missing principal or an unwired resolver is a server fault
// (503): the auth hook attaches a principal on requiresAuth routes,
// and production registrations always wire the resolver. A null
// identity (the user has no workspace) answers the generic 404
// (AD-08): a missing workspace and a denied workspace are
// indistinguishable to the client, and no disk is touched first.
export async function requireWorkspaceIdentity(
  principal: SessionPrincipal | undefined,
  resolveIdentity: WorkspaceIdentityResolver | undefined,
): Promise<WorkspaceIdentity> {
  if (principal === undefined || resolveIdentity === undefined) {
    throw ApiError.serviceUnavailable();
  }
  const identity = await resolveIdentity(principal);
  if (identity === null) {
    throw ApiError.notFound();
  }
  return identity;
}

// Lazily create the per-workspace directory for one resolved
// identity (idempotent; a no-op when it already exists). The
// directory is the workspace's home: the path port, the reader,
// and the trash engine all realpath their root and answer 503 when
// it does not exist, so the first operation on a fresh workspace
// (a read of an empty workspace as much as a first write) must
// create it first. Creation happens only after identity resolves,
// so no directory is ever created for an unknown user, and the
// created directory is empty and invisible in every response.
// The section-5 migration creates these directories eagerly for
// existing workspaces; this covers workspaces created after it.
// A creation failure answers 503 (the workspace is unavailable),
// never a raw filesystem error.
//
// The PARENT root is never created here: a missing parent root is
// a misconfiguration, and the old contract (503 when the root
// directory does not exist) is preserved. Only the per-workspace
// directory under an existing parent is created.
export async function ensureWorkspaceRoot(
  parentRoot: string,
  identity: WorkspaceIdentity,
): Promise<string> {
  const root = workspaceRootFor(parentRoot, identity);
  try {
    await stat(parentRoot);
  } catch {
    throw ApiError.serviceUnavailable();
  }
  try {
    await mkdir(root, { recursive: true });
  } catch {
    throw ApiError.serviceUnavailable();
  }
  return root;
}

// Resolve the identity and the per-workspace directory for one
// request, in that order: identity first (404 on null), then the
// parent-root check (503 when unset), then lazy creation of the
// workspace directory. Every file route starts here, so no route
// can touch disk under the wrong identity or under the parent root.
export async function resolveWorkspaceRoot(
  principal: SessionPrincipal | undefined,
  resolveIdentity: WorkspaceIdentityResolver | undefined,
  parentRoot: string | undefined,
): Promise<{ identity: WorkspaceIdentity; root: string }> {
  const identity = await requireWorkspaceIdentity(principal, resolveIdentity);
  if (parentRoot === undefined || parentRoot === '') {
    throw ApiError.serviceUnavailable();
  }
  const root = await ensureWorkspaceRoot(parentRoot, identity);
  return { identity, root };
}
