// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork. See LICENSE and FORK.md.

/**
 * Deterministic web workspace id (F4, desain F4 seksi 2).
 *
 * On web, the plugin store kept its workspaceIds map only in
 * module memory, so every reload minted a fresh opaque id, the
 * previous host-state row went orphan, and enablement reset.
 * The workspaceKey itself is already stable across reloads
 * (getWorkspacePath plus normalizeWorkspaceKey), so the web id
 * is derived from it instead of minted: the same key always
 * yields the same id, on every reload, browser, and device for
 * the same user (the server already scopes rows per user_id).
 *
 * The hash is FNV-1a 64-bit over the UTF-8 bytes of the key,
 * rendered as `ws-` plus 16 lowercase hex digits (19 chars,
 * far under the server 128-char workspaceId limit). FNV-1a is
 * chosen over SHA-256 on purpose: the derivation must be
 * synchronous and identical in every runtime (browser, webview,
 * node tests). WebCrypto digest is async and secure-context
 * only, so it would need a sync fallback, and two code paths
 * would mint two id domains for the same key depending on
 * context, which would revive F4 in a new shape. The existing
 * repo hash helpers (wikiHash, hashKnowledgeContent) use
 * node:crypto and cannot run in browser client code.
 *
 * The id is not a secret and not an auth token: it only selects
 * a row already filtered per authenticated user_id. A 64-bit
 * space is ample for a handful of workspace keys per user, and
 * a collision would only share enablement state between two
 * workspaces, never leak data across users.
 *
 * Desktop never calls this: the desktop shell keeps its
 * persisted workspaceIds map in the local V1 document, and
 * switching desktop to derived ids would orphan every existing
 * desktop row. See resolveWorkspaceId in stores/plugins.ts.
 */

const FNV_OFFSET_BASIS = BigInt('0xcbf29ce484222325')
const FNV_PRIME = BigInt('0x100000001b3')
const MASK_64 = BigInt('0xffffffffffffffff')

export function deriveWebWorkspaceId(workspaceKey: string): string {
  if (workspaceKey.trim().length === 0) {
    throw new Error('Cannot derive a workspace id from an empty workspace key')
  }
  const bytes = new TextEncoder().encode(workspaceKey)
  let hash = FNV_OFFSET_BASIS
  for (const byte of bytes) {
    hash ^= BigInt(byte)
    hash = (hash * FNV_PRIME) & MASK_64
  }
  return `ws-${hash.toString(16).padStart(16, '0')}`
}
