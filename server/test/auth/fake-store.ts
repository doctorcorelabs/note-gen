// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork, licensed under the GNU General Public License v3.
// See LICENSE and FORK.md.

// In-memory AuthStore for tests. It mirrors the DrizzleAuthStore
// semantics the handlers depend on (unique hashes, conditional
// claim/mark updates, composite bucket keys, installation
// completion, transactional first-account creation), so route and
// verifier tests exercise the real handler logic without Postgres.
// It is not a database emulator: no SQL, no advisory locks, no
// constraint errors beyond InstallationAlreadyCompletedError.

import { randomUUID } from 'node:crypto';
import {
  InstallationAlreadyCompletedError,
  type AccountLockoutRow,
  type AuditEventInput,
  type AuthSessionRow,
  type AuthStore,
  type AuthUserRow,
  type AgentTokenRow,
  type AuthWorkspaceRow,
  type CreateAgentTokenInput,
  type CreateLoginChallengeInput,
  type CreateSessionInput,
  type LockoutFailureInput,
  type LoginChallengeRow,
  type RecoveryCodeRow,
  type TotpCredentialRow,
} from '../../src/auth/store.js';
import type { TotpEnrollmentStageRow } from '../../src/services/auth/totp-enroll.js';

export class FakeAuthStore implements AuthStore {
  users = new Map<string, AuthUserRow>();
  usersByEmail = new Map<string, AuthUserRow>();
  sessions = new Map<string, AuthSessionRow>();
  sessionsByHash = new Map<string, AuthSessionRow>();
  workspaces: AuthWorkspaceRow[] = [];
  members: Array<{ workspaceId: string; userId: string; role: string }> = [];
  challenges = new Map<string, LoginChallengeRow>();
  challengesByHash = new Map<string, LoginChallengeRow>();
  // DA-02-F19: reset-purpose action tokens, mirrored from the
  // account_action_tokens table so epoch-bump tests can observe
  // their deletion. The reset store owns these rows in production
  // (PasswordResetStore); this map exists only so the fake can
  // prove the bump deletes them in the same step. Seed with
  // seedActionToken in tests.
  actionTokens = new Map<string, { id: string; userId: string | null; purpose: string }>();
  totp = new Map<string, TotpCredentialRow>();
  // Pending enrollment stages, mirroring totp_enrollment_stages.
  // The enrollment fake owns stage writes; the credential map above
  // holds live credentials only, exactly as in production.
  stages = new Map<string, TotpEnrollmentStageRow>();
  recovery: RecoveryCodeRow[] = [];
  lockouts = new Map<string, AccountLockoutRow>();
  buckets = new Map<string, number>();
  auditEvents: AuditEventInput[] = [];
  agentTokens = new Map<string, AgentTokenRow>();
  agentTokensByHash = new Map<string, AgentTokenRow>();
  installationCompletedAt: Date | null = null;
  installationCompletedBy: string | null = null;

  // Fault injection for verifier failure tests.
  failFindSessionByHash = false;
  failFindSessionById = false;
  failFindAgentTokenByHash = false;

  async getUserCount(): Promise<number> {
    return this.users.size;
  }

  async isInstallationCompleted(): Promise<boolean> {
    return this.installationCompletedAt !== null || this.users.size > 0;
  }

  async createFirstAccount(input: {
    email: string;
    passwordHash: string;
    workspaceName: string;
    now: Date;
    ip: string | null;
    userAgent: string | null;
  }): Promise<{ userId: string; workspaceId: string }> {
    if (this.installationCompletedAt !== null || this.users.size > 0) {
      throw new InstallationAlreadyCompletedError();
    }
    const userId = randomUUID();
    const workspaceId = randomUUID();
    const user: AuthUserRow = {
      id: userId,
      email: input.email,
      passwordHash: input.passwordHash,
      credentialEpoch: 1,
      role: 'admin',
      status: 'active',
      totpEnabled: false,
      passwordChangedAt: input.now,
      lastLoginAt: null,
      disabledAt: null,
      disabledReason: null,
      createdAt: input.now,
      updatedAt: input.now,
    };
    this.users.set(userId, user);
    this.usersByEmail.set(input.email, user);
    this.workspaces.push({
      id: workspaceId,
      name: input.workspaceName,
      ownerUserId: userId,
      config: {},
      storageQuotaBytes: null,
      createdAt: input.now,
      updatedAt: input.now,
    });
    this.members.push({ workspaceId, userId, role: 'owner' });
    this.installationCompletedAt = input.now;
    this.installationCompletedBy = userId;
    this.auditEvents.push({
      userId,
      actorUserId: userId,
      eventType: 'installation_completed',
      ip: input.ip,
      userAgent: input.userAgent,
      metadata: {},
    });
    return { userId, workspaceId };
  }

  async findUserByEmail(email: string): Promise<AuthUserRow | null> {
    return this.usersByEmail.get(email) ?? null;
  }

  async findUserById(id: string): Promise<AuthUserRow | null> {
    return this.users.get(id) ?? null;
  }

  async updateUserPasswordHash(userId: string, passwordHash: string): Promise<void> {
    const user = this.users.get(userId);
    if (user !== undefined) {
      user.passwordHash = passwordHash;
      user.updatedAt = new Date();
    }
  }

  async updateUserLastLogin(userId: string, at: Date): Promise<void> {
    const user = this.users.get(userId);
    if (user !== undefined) {
      user.lastLoginAt = at;
      user.updatedAt = at;
    }
  }

  async replaceUserPassword(
    userId: string,
    input: { passwordHash: string; passwordChangedAt: Date },
    options?: { audit?: AuditEventInput; clearLockout?: boolean },
  ): Promise<number> {
    const user = this.users.get(userId);
    if (user === undefined) {
      throw new Error('Password change found no user row.');
    }
    user.passwordHash = input.passwordHash;
    user.passwordChangedAt = input.passwordChangedAt;
    user.credentialEpoch += 1;
    user.updatedAt = input.passwordChangedAt;
    await this.deleteSessionsByUser(userId);
    // DA-02-F19: see DrizzleAuthStore.replaceUserPassword.
    this.deletePreSessionCredentials(userId);
    // DA-03-F13: clear the lockout in the same step when asked.
    if (options?.clearLockout === true) {
      this.lockouts.delete(userId);
    }
    // DA-02-K08: the audit event rides inside the same step.
    if (options?.audit !== undefined) {
      this.auditEvents.push(options.audit);
    }
    return user.credentialEpoch;
  }

  async bumpEpochAndRevokeAllSessions(
    userId: string,
    audit?: (revokedSessions: number) => AuditEventInput,
  ): Promise<{ epoch: number; revokedSessions: number }> {
    const user = this.users.get(userId);
    if (user === undefined) {
      throw new Error('Epoch bump found no user row.');
    }
    user.credentialEpoch += 1;
    user.updatedAt = new Date();
    const revokedSessions = await this.deleteSessionsByUser(userId);
    // DA-02-F19: see DrizzleAuthStore.bumpEpochAndRevokeAllSessions.
    this.deletePreSessionCredentials(userId);
    if (audit !== undefined) {
      this.auditEvents.push(audit(revokedSessions));
    }
    return { epoch: user.credentialEpoch, revokedSessions };
  }

  // DA-02-F19: delete the account's live login challenges and
  // reset-purpose action tokens. Test-only seeding for the action
  // tokens lives in seedActionToken below.
  deletePreSessionCredentials(userId: string): void {
    for (const row of [...this.challenges.values()]) {
      if (row.userId === userId) {
        this.challenges.delete(row.id);
        this.challengesByHash.delete(row.challengeHash);
      }
    }
    for (const token of [...this.actionTokens.values()]) {
      if (token.userId === userId && token.purpose === 'reset_password') {
        this.actionTokens.delete(token.id);
      }
    }
  }

  seedActionToken(userId: string | null, purpose: string): string {
    const id = randomUUID();
    this.actionTokens.set(id, { id, userId, purpose });
    return id;
  }

  async createSession(input: CreateSessionInput): Promise<AuthSessionRow> {
    const row: AuthSessionRow = {
      id: randomUUID(),
      userId: input.userId,
      sessionHash: input.sessionHash,
      csrfTokenHash: input.csrfTokenHash,
      credentialEpoch: input.credentialEpoch,
      deviceLabel: input.deviceLabel,
      userAgent: input.userAgent,
      createdIp: input.createdIp,
      lastSeenIp: input.lastSeenIp,
      createdAt: input.createdAt,
      lastSeenAt: input.lastSeenAt ?? input.createdAt,
      absoluteExpiresAt: input.absoluteExpiresAt,
      stepUpAt: input.stepUpAt,
    };
    this.sessions.set(row.id, row);
    this.sessionsByHash.set(row.sessionHash, row);
    return row;
  }

  async findSessionByHash(sessionHash: string): Promise<AuthSessionRow | null> {
    if (this.failFindSessionByHash) {
      throw new Error('injected database failure');
    }
    return this.sessionsByHash.get(sessionHash) ?? null;
  }

  async findSessionById(id: string): Promise<AuthSessionRow | null> {
    if (this.failFindSessionById) {
      throw new Error('injected database failure');
    }
    return this.sessions.get(id) ?? null;
  }

  async listSessionsByUser(userId: string): Promise<AuthSessionRow[]> {
    return [...this.sessions.values()]
      .filter((row) => row.userId === userId)
      .sort((a, b) => b.lastSeenAt.getTime() - a.lastSeenAt.getTime());
  }

  async deleteSessionById(id: string): Promise<boolean> {
    const row = this.sessions.get(id);
    if (row === undefined) {
      return false;
    }
    this.sessions.delete(id);
    this.sessionsByHash.delete(row.sessionHash);
    return true;
  }

  async deleteSessionsByUser(userId: string): Promise<number> {
    let count = 0;
    for (const row of [...this.sessions.values()]) {
      if (row.userId === userId) {
        this.sessions.delete(row.id);
        this.sessionsByHash.delete(row.sessionHash);
        count += 1;
      }
    }
    return count;
  }

  async updateSessionLastSeen(id: string, input: { lastSeenAt: Date; lastSeenIp: string | null }): Promise<void> {
    const row = this.sessions.get(id);
    if (row !== undefined) {
      row.lastSeenAt = input.lastSeenAt;
      row.lastSeenIp = input.lastSeenIp;
    }
  }

  async rotateSession(oldId: string, input: CreateSessionInput): Promise<AuthSessionRow> {
    await this.deleteSessionById(oldId);
    return this.createSession(input);
  }

  async createLoginChallenge(input: CreateLoginChallengeInput): Promise<LoginChallengeRow> {
    const row: LoginChallengeRow = {
      id: randomUUID(),
      userId: input.userId,
      challengeHash: input.challengeHash,
      attempts: 0,
      createdIp: input.createdIp,
      userAgentHash: input.userAgentHash,
      expiresAt: input.expiresAt,
      createdAt: new Date(),
    };
    this.challenges.set(row.id, row);
    this.challengesByHash.set(row.challengeHash, row);
    return row;
  }

  async findChallengeByHash(challengeHash: string): Promise<LoginChallengeRow | null> {
    return this.challengesByHash.get(challengeHash) ?? null;
  }

  async deleteChallengeById(id: string): Promise<void> {
    const row = this.challenges.get(id);
    if (row !== undefined) {
      this.challenges.delete(id);
      this.challengesByHash.delete(row.challengeHash);
    }
  }

  async incrementChallengeAttempts(id: string): Promise<number> {
    const row = this.challenges.get(id);
    if (row === undefined) {
      return 0;
    }
    row.attempts += 1;
    return row.attempts;
  }

  async findTotpCredential(userId: string): Promise<TotpCredentialRow | null> {
    return this.totp.get(userId) ?? null;
  }

  async claimTotpStep(userId: string, step: number, verifiedAt: Date): Promise<boolean> {
    const credential = this.totp.get(userId);
    if (credential === undefined) {
      return false;
    }
    if (credential.lastUsedStep !== null && credential.lastUsedStep >= step) {
      return false;
    }
    credential.lastUsedStep = step;
    credential.verifiedAt = verifiedAt;
    return true;
  }

  async findUnusedRecoveryCode(userId: string, codeHash: string): Promise<RecoveryCodeRow | null> {
    return (
      this.recovery.find((row) => row.userId === userId && row.codeHash === codeHash && row.usedAt === null) ?? null
    );
  }

  async markRecoveryCodeUsed(id: string, usedAt: Date): Promise<boolean> {
    const row = this.recovery.find((entry) => entry.id === id);
    if (row === undefined || row.usedAt !== null) {
      return false;
    }
    row.usedAt = usedAt;
    return true;
  }

  async countUnusedRecoveryCodes(userId: string): Promise<number> {
    return this.recovery.filter((row) => row.userId === userId && row.usedAt === null).length;
  }

  async getLockout(userId: string): Promise<AccountLockoutRow | null> {
    return this.lockouts.get(userId) ?? null;
  }

  async recordLockoutFailure(userId: string, input: LockoutFailureInput): Promise<void> {
    this.lockouts.set(userId, { userId, ...input, updatedAt: new Date() });
  }

  async clearLockout(userId: string): Promise<void> {
    this.lockouts.delete(userId);
  }

  private bucketKey(scope: string, rateKey: string, windowStart: Date): string {
    return `${scope}\0${rateKey}\0${windowStart.toISOString()}`;
  }

  async readBucketHits(scope: string, rateKey: string, windowStart: Date): Promise<number> {
    return this.buckets.get(this.bucketKey(scope, rateKey, windowStart)) ?? 0;
  }

  async incrementBucket(
    scope: string,
    rateKey: string,
    windowStart: Date,
    _expiresAt: Date,
    amount = 1,
  ): Promise<number> {
    void _expiresAt;
    const key = this.bucketKey(scope, rateKey, windowStart);
    const next = (this.buckets.get(key) ?? 0) + amount;
    this.buckets.set(key, next);
    return next;
  }

  async findDefaultWorkspaceForUser(userId: string): Promise<AuthWorkspaceRow | null> {
    const memberWorkspaceIds = this.members
      .filter((member) => member.userId === userId)
      .map((member) => member.workspaceId);
    const memberRows = this.workspaces
      .filter((row) => memberWorkspaceIds.includes(row.id))
      .sort(
        (a, b) =>
          a.createdAt.getTime() - b.createdAt.getTime() || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
      );
    if (memberRows[0] !== undefined) {
      return memberRows[0];
    }
    return this.findFirstWorkspaceByOwner(userId);
  }

  async findFirstWorkspaceByOwner(userId: string): Promise<AuthWorkspaceRow | null> {
    const owned = this.workspaces.filter((row) => row.ownerUserId === userId);
    owned.sort(
      (a, b) =>
        a.createdAt.getTime() - b.createdAt.getTime() || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    );
    return owned[0] ?? null;
  }

  async insertAuditEvent(event: AuditEventInput): Promise<void> {
    this.auditEvents.push(event);
  }

  async createAgentToken(
    input: CreateAgentTokenInput,
    audit?: (tokenId: string) => AuditEventInput,
  ): Promise<AgentTokenRow> {
    const row: AgentTokenRow = {
      id: randomUUID(),
      userId: input.userId,
      tokenHash: input.tokenHash,
      tokenPrefix: input.tokenPrefix,
      last4: input.last4,
      name: input.name,
      scopes: [...input.scopes],
      workspaceIds: [...input.workspaceIds],
      pathPrefixes: input.pathPrefixes === null ? null : [...input.pathPrefixes],
      credentialEpoch: input.credentialEpoch,
      expiresAt: input.expiresAt,
      lastUsedAt: null,
      revokedAt: null,
      createdAt: input.createdAt,
      createdByIp: input.createdByIp,
    };
    this.agentTokens.set(row.id, row);
    this.agentTokensByHash.set(row.tokenHash, row);
    if (audit !== undefined) {
      this.auditEvents.push(audit(row.id));
    }
    return row;
  }

  async findAgentTokenByHash(tokenHash: string): Promise<AgentTokenRow | null> {
    if (this.failFindAgentTokenByHash) {
      throw new Error('injected database failure');
    }
    return this.agentTokensByHash.get(tokenHash) ?? null;
  }

  async findAgentTokenById(id: string): Promise<AgentTokenRow | null> {
    return this.agentTokens.get(id) ?? null;
  }

  async listAgentTokensByUser(userId: string): Promise<AgentTokenRow[]> {
    return [...this.agentTokens.values()]
      .filter((row) => row.userId === userId)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  }

  async revokeAgentToken(
    userId: string,
    id: string,
    revokedAt: Date,
    audit?: AuditEventInput,
  ): Promise<boolean> {
    const row = this.agentTokens.get(id);
    if (row === undefined || row.userId !== userId || row.revokedAt !== null) {
      return false;
    }
    row.revokedAt = revokedAt;
    if (audit !== undefined) {
      this.auditEvents.push(audit);
    }
    return true;
  }

  async updateAgentTokenLastUsed(id: string, at: Date): Promise<void> {
    const row = this.agentTokens.get(id);
    if (row !== undefined) {
      row.lastUsedAt = at;
    }
  }

  async findWorkspaceById(id: string): Promise<AuthWorkspaceRow | null> {
    return this.workspaces.find((row) => row.id === id) ?? null;
  }

  async listWorkspacesByOwner(userId: string): Promise<AuthWorkspaceRow[]> {
    return this.workspaces
      .filter((row) => row.ownerUserId === userId)
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  }

  seedAgentToken(input: {
    userId: string;
    tokenHash: string;
    scopes?: string[];
    workspaceIds?: string[];
    pathPrefixes?: string[] | null;
    credentialEpoch?: number;
    expiresAt?: Date;
    revokedAt?: Date | null;
    lastUsedAt?: Date | null;
    name?: string;
  }): AgentTokenRow {
    const row: AgentTokenRow = {
      id: randomUUID(),
      userId: input.userId,
      tokenHash: input.tokenHash,
      tokenPrefix: 'seeded00',
      last4: 'seed',
      name: input.name ?? 'seeded token',
      scopes: input.scopes ?? ['notes.read'],
      workspaceIds: input.workspaceIds ?? [],
      pathPrefixes: input.pathPrefixes ?? null,
      credentialEpoch: input.credentialEpoch ?? 1,
      expiresAt: input.expiresAt ?? new Date(Date.now() + 90 * 24 * 60 * 60 * 1000),
      lastUsedAt: input.lastUsedAt ?? null,
      revokedAt: input.revokedAt ?? null,
      createdAt: new Date(),
      createdByIp: null,
    };
    this.agentTokens.set(row.id, row);
    this.agentTokensByHash.set(row.tokenHash, row);
    return row;
  }

  // Seed helpers. Tests build rows directly instead of going through
  // HTTP when the row itself (not the endpoint) is the fixture.

  seedUser(input: {
    email: string;
    passwordHash: string;
    role?: string;
    status?: string;
    totpEnabled?: boolean;
    credentialEpoch?: number;
    createdAt?: Date;
  }): AuthUserRow {
    const now = input.createdAt ?? new Date();
    const user: AuthUserRow = {
      id: randomUUID(),
      email: input.email,
      passwordHash: input.passwordHash,
      credentialEpoch: input.credentialEpoch ?? 1,
      role: input.role ?? 'user',
      status: input.status ?? 'active',
      totpEnabled: input.totpEnabled ?? false,
      passwordChangedAt: now,
      lastLoginAt: null,
      disabledAt: null,
      disabledReason: null,
      createdAt: now,
      updatedAt: now,
    };
    this.users.set(user.id, user);
    this.usersByEmail.set(user.email, user);
    return user;
  }

  seedWorkspace(ownerUserId: string, name = 'Workspace', createdAt = new Date()): AuthWorkspaceRow {
    const row: AuthWorkspaceRow = {
      id: randomUUID(),
      name,
      ownerUserId,
      config: {},
      storageQuotaBytes: null,
      createdAt,
      updatedAt: createdAt,
    };
    this.workspaces.push(row);
    this.members.push({ workspaceId: row.id, userId: ownerUserId, role: 'owner' });
    return row;
  }

  seedTotp(userId: string, input: { secretSealed: string; keyVersion?: number; lastUsedStep?: number | null }): TotpCredentialRow {
    const row: TotpCredentialRow = {
      userId,
      secretSealed: input.secretSealed,
      keyVersion: input.keyVersion ?? 1,
      lastUsedStep: input.lastUsedStep ?? null,
      enrolledAt: new Date(),
      verifiedAt: null,
    };
    this.totp.set(userId, row);
    return row;
  }

  seedRecoveryCode(userId: string, codeHash: string): RecoveryCodeRow {
    const row: RecoveryCodeRow = {
      id: randomUUID(),
      userId,
      codeHash,
      batchId: randomUUID(),
      usedAt: null,
      createdAt: new Date(),
    };
    this.recovery.push(row);
    return row;
  }
}
