// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork. See LICENSE and FORK.md.

// One-time, in-memory-only signal that the current session started
// with a recovery code (G-F2-6 W1 G47, desain-auth.md section 8.1).
// The login page sets it after a successful recovery-code login;
// the shell (src/app/core/layout.tsx) reads it once on mount and
// shows a banner telling the user to regenerate codes and check
// their authenticator app. The value is a boolean flag only: it
// carries no code, no session data, and no user data. It lives in
// module memory, never in any storage API, so a reload clears it
// and the banner never reappears for an old login.
let recoveryLoginPending = false;

export function markRecoveryLogin(): void {
  recoveryLoginPending = true;
}

// Read-once: returns true only for the first call after a recovery
// login, then clears the flag.
export function takeRecoveryNotice(): boolean {
  const pending = recoveryLoginPending;
  recoveryLoginPending = false;
  return pending;
}
