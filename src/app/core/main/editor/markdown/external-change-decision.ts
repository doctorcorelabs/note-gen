// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork. See LICENSE and FORK.md.

/**
 * Pure decision for one `workspace-file-changed` event on the file the
 * editor currently shows (D2, demo Kirim 1 ulangan 5 Des 2026).
 *
 * The watcher reports every write, including the editor's own saves,
 * and it carries no content, so the caller can only compare the tab
 * cache against the last content known saved. Two guards keep that
 * comparison honest:
 *
 * - TipTap holds keystrokes behind a 500 ms markdown timer and the
 *   article store holds saves behind another 500 ms timer, so the tab
 *   cache can still equal the last saved content while the editor
 *   holds newer typing. A silent reload then would replace the live
 *   document with the older server copy and wipe the tail of the
 *   paragraph (observed in the demo: a paragraph cut mid-sentence,
 *   source-mode input cut to a prefix, server holding a 39 byte
 *   prefix). While the editor is dirty or a save for this path is
 *   queued, in flight, or retained after failure, the answer is
 *   always `banner`, never `reload`.
 * - Own saves are suppressed by recency, but the `article-saved`
 *   emit lags behind the PUT (stat refresh plus the activity write),
 *   and watcher delivery can lag further, so a 1500 ms window lets
 *   own-save echoes through as a stuck "changed outside the editor"
 *   banner. The window here is 5000 ms; that stays safe because a
 *   genuine external change inside the window still shows the banner
 *   whenever the editor holds unsaved work, and a clean editor loses
 *   nothing by reloading the newer server copy.
 *
 * DOM-free and store-free on purpose: the wrapper uses it, and the
 * unit spec exercises every branch.
 */

export type ExternalChangeSaveState =
  | "clean"
  | "pending"
  | "saving"
  | "saved"
  | "failed";

export type ExternalChangeDecision =
  | "suppress-own-save"
  | "reload"
  | "banner";

/** Recency window for suppressing the editor's own save echoes. */
export const OWN_SAVE_SUPPRESSION_MS = 5000;

export function decideExternalChange(args: {
  /** Tab cache content, or undefined when the tab has no cached copy. */
  cachedContent: string | undefined;
  /** Last content known saved on the server, or null when unknown. */
  lastSavedContent: string | null;
  /** True while TipTap still holds keystrokes behind its debounce. */
  editorHasUnflushedChanges: boolean;
  /** Per-path save status for this file, or undefined when none. */
  saveStatus: ExternalChangeSaveState | undefined;
  /** Timestamp of the last save this tab confirmed, or 0 when none. */
  lastOwnSaveAt: number;
  /** Current timestamp, same clock as lastOwnSaveAt. */
  now: number;
}): ExternalChangeDecision {
  if (args.now - args.lastOwnSaveAt < OWN_SAVE_SUPPRESSION_MS) {
    return "suppress-own-save";
  }
  // Never wipe the live document while newer work is still on its way
  // to the server. The banner lets the user reload explicitly instead.
  if (
    args.editorHasUnflushedChanges
    || args.saveStatus === "pending"
    || args.saveStatus === "saving"
    || args.saveStatus === "failed"
  ) {
    return "banner";
  }
  if (
    args.cachedContent === undefined
    || args.lastSavedContent === null
    || args.cachedContent === args.lastSavedContent
  ) {
    return "reload";
  }
  return "banner";
}
