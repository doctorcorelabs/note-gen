// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork. See LICENSE and FORK.md.

/**
 * Fork-owned plugin protocol version (DA-14-N13, F8 section 7.5).
 *
 * This constant is the fork's own declaration of the plugin protocol
 * version it speaks. It must equal the protocol version exported by
 * the `@notegen/plugin-api` package (PLUGIN_API_VERSION) and the
 * `PLUGIN_API_VERSION` constant of the Rust host while that file is
 * still in the tree. The value is checked by
 * `scripts/check-plugin-contract.py` and locked by
 * `plugin-api-version.spec.ts`.
 *
 * The Rust file is deliberately NOT the check target: src-tauri does
 * not ship in the web build, so a Rust-only check proves nothing
 * about the web build and fails outright if src-tauri is ever removed
 * from the fork tree.
 */
export const FORK_PLUGIN_API_VERSION = '0.1.12' as const
