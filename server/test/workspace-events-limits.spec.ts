// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork, licensed under the GNU General Public License v3.
// See LICENSE and FORK.md.

// Connection limits for the workspace events WebSocket (DA-05-14,
// kontrak 9): per-user and total caps in the hub, enforced by the
// route with 429 before the 101 upgrade.

import { randomBytes } from 'node:crypto';
import { connect, type Socket } from 'node:net';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import type { VerifySessionFn } from '../src/middleware/auth-hook.js';
import {
  registerWorkspaceEventsRoutes,
  WORKSPACE_EVENTS_PATH,
  type WorkspaceEventsHandle,
} from '../src/routes/workspace-events.js';
import {
  MAX_CONNECTIONS_PER_USER,
  MAX_CONNECTIONS_TOTAL,
  WorkspaceEventsHub,
  type HubConnection,
} from '../src/services/workspace/events-hub.js';

const TEST_ORIGIN = 'https://app.example.invalid';

function fakeConnection(connectionId: string, userId: string): HubConnection {
  return { connectionId, userId, send: () => undefined };
}

describe('WorkspaceEventsHub connection limits', () => {
  it('uses 10 per user and 100 total by default', () => {
    const hub = new WorkspaceEventsHub();
    expect(hub.maxConnectionsPerUser).toBe(10);
    expect(MAX_CONNECTIONS_PER_USER).toBe(10);
    expect(hub.maxConnectionsTotal).toBe(100);
    expect(MAX_CONNECTIONS_TOTAL).toBe(100);
  });

  it('refuses the 11th connection of one user and frees the slot on detach', () => {
    const hub = new WorkspaceEventsHub();
    const connections: HubConnection[] = [];
    for (let i = 0; i < 10; i += 1) {
      const connection = fakeConnection(`c-${i}`, 'user-1');
      expect(hub.canAttach('user-1')).toBe(true);
      expect(hub.attach(connection)).toBe(true);
      connections.push(connection);
    }
    expect(hub.connectionCountFor('user-1')).toBe(10);
    expect(hub.canAttach('user-1')).toBe(false);
    expect(hub.attach(fakeConnection('c-11', 'user-1'))).toBe(false);
    expect(hub.connectionCount).toBe(10);
    // Another user still fits under the per-user cap.
    expect(hub.canAttach('user-2')).toBe(true);
    expect(hub.attach(fakeConnection('c-other', 'user-2'))).toBe(true);
    hub.detach(connections[0] as HubConnection);
    expect(hub.canAttach('user-1')).toBe(true);
    expect(hub.attach(fakeConnection('c-12', 'user-1'))).toBe(true);
  });

  it('refuses past the total cap even for a fresh user', () => {
    const hub = new WorkspaceEventsHub(undefined, { maxConnectionsTotal: 2 });
    expect(hub.attach(fakeConnection('a', 'user-1'))).toBe(true);
    expect(hub.attach(fakeConnection('b', 'user-2'))).toBe(true);
    expect(hub.canAttach('user-3')).toBe(false);
    expect(hub.attach(fakeConnection('c', 'user-3'))).toBe(false);
  });
});

// --- Route-level: 429 before the 101 upgrade ---

async function handshakeStatus(
  port: number,
  sessionId: string,
  sockets: Socket[],
): Promise<number> {
  const socket: Socket = connect(port, '127.0.0.1');
  sockets.push(socket);
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('error', reject);
  });
  const key = randomBytes(16).toString('base64');
  socket.write(
    [
      `GET ${WORKSPACE_EVENTS_PATH} HTTP/1.1`,
      'Host: 127.0.0.1',
      `Origin: ${TEST_ORIGIN}`,
      `Cookie: notegen_session=${sessionId}`,
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Key: ${key}`,
      'Sec-WebSocket-Version: 13',
      '',
      '',
    ].join('\r\n'),
  );
  const head = await new Promise<Buffer>((resolve, reject) => {
    let buffer = Buffer.alloc(0);
    const timer = setTimeout(() => reject(new Error('handshake timed out')), 3000);
    socket.on('data', (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      const at = buffer.indexOf('\r\n\r\n');
      if (at !== -1) {
        clearTimeout(timer);
        resolve(buffer.subarray(0, at));
      }
    });
    socket.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
  const statusLine = head.toString('utf8').split('\r\n')[0] as string;
  return Number(statusLine.split(' ')[1]);
}

const stubVerifier: VerifySessionFn = async ({ sessionId }) => {
  if (sessionId === 'good-session') {
    return { userId: 'user-1', role: 'user', sessionId: 'sess-1' };
  }
  return null;
};

describe('workspace events handshake at the connection cap', () => {
  let app: FastifyInstance | null = null;
  let handle: WorkspaceEventsHandle | null = null;
  const sockets: Socket[] = [];

  afterEach(async () => {
    for (const socket of sockets.splice(0)) {
      socket.destroy();
    }
    if (handle !== null) {
      await handle.close();
      handle = null;
    }
    if (app !== null) {
      await app.close();
      app = null;
    }
  });

  it('answers 429 to a second handshake past the per-user cap', async () => {
    const hub = new WorkspaceEventsHub(undefined, { maxConnectionsPerUser: 1 });
    app = Fastify({ logger: false });
    handle = await registerWorkspaceEventsRoutes(app, {
      verifySession: stubVerifier,
      canonicalOrigin: TEST_ORIGIN,
      hub,
    });
    await app.listen({ port: 0, host: '127.0.0.1' });
    const address = app.server.address();
    if (address === null || typeof address === 'string') {
      throw new Error('Expected a TCP listen address.');
    }
    // The first socket stays open, so the hub is at its cap when
    // the second handshake arrives.
    expect(await handshakeStatus(address.port, 'good-session', sockets)).toBe(101);
    expect(await handshakeStatus(address.port, 'good-session', sockets)).toBe(429);
    expect(hub.connectionCount).toBe(1);
  });
});
