// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork, licensed under the GNU General Public License v3.
// See LICENSE and FORK.md.

// Local TLS proof for review B1: the production dispatcher
// (pinnedHttpsDispatcher) must send the Host header of the
// original hostname to the upstream, not the validated address
// literal it connects to. Without the fix, Node defaulted the
// Host header to the address literal (the reviewer measured
// Host: 127.0.0.1:44141), and virtual-hosted upstreams
// misrouted or refused the request.
//
// The test builds its own certificate authority and server
// certificate with openssl (SAN DNS:upstream.test), serves TLS
// on 127.0.0.1, and asserts the Host header the server
// actually received. The dispatcher connects to the address
// literal 127.0.0.1 with SNI and TLS verification against
// upstream.test, so a passing run proves all three at once:
// the connection goes to the pinned address, TLS verifies the
// original hostname, and the Host header carries the original
// hostname. No test performs a real egress fetch.

import { execFileSync } from 'node:child_process';
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, type TestContext } from 'vitest';
import {
  pinnedHttpsDispatcher,
  upstreamHostHeader,
} from '../src/services/plugins/plugin-network-fetch.js';

const HOSTNAME = 'upstream.test';

let workDir = '';
let caCert = '';
let serverKey = '';
let serverCert = '';
let tlsServer: HttpsServer | undefined;
let seenHost: string | undefined;

function openssl(args: string[]): void {
  execFileSync('openssl', args, { cwd: workDir, stdio: 'pipe' });
}

beforeAll(() => {
  workDir = mkdtempSync(join(tmpdir(), 'plugin-network-host-'));
  // Local CA, then a server certificate for upstream.test
  // signed by it, with the hostname as a SAN.
  openssl([
    'req', '-x509', '-newkey', 'rsa:2048',
    '-keyout', 'ca.key', '-out', 'ca.crt',
    '-days', '2', '-nodes', '-subj', '/CN=Test CA for plugin network dispatcher',
  ]);
  openssl([
    'req', '-newkey', 'rsa:2048',
    '-keyout', 'server.key', '-out', 'server.csr',
    '-nodes', '-subj', `/CN=${HOSTNAME}`,
  ]);
  writeFileSync(join(workDir, 'ext.cnf'), `subjectAltName=DNS:${HOSTNAME}\n`);
  openssl([
    'x509', '-req', '-in', 'server.csr',
    '-CA', 'ca.crt', '-CAkey', 'ca.key', '-CAcreateserial',
    '-out', 'server.crt', '-days', '2', '-extfile', 'ext.cnf',
  ]);
  caCert = readFileSync(join(workDir, 'ca.crt'), 'utf8');
  serverKey = readFileSync(join(workDir, 'server.key'), 'utf8');
  serverCert = readFileSync(join(workDir, 'server.crt'), 'utf8');
}, 30_000);

afterAll(async () => {
  if (tlsServer !== undefined) {
    await new Promise<void>((resolve) => {
      tlsServer?.close(() => resolve());
    });
    tlsServer = undefined;
  }
  if (workDir !== '') {
    rmSync(workDir, { recursive: true, force: true });
  }
});

async function startTlsServer(port: number): Promise<number> {
  seenHost = undefined;
  tlsServer = createHttpsServer({ key: serverKey, cert: serverCert }, (req, res) => {
    seenHost = req.headers.host;
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('ok');
  });
  await new Promise<void>((resolve, reject) => {
    tlsServer?.once('error', reject);
    tlsServer?.listen(port, '127.0.0.1', () => resolve());
  });
  const address = tlsServer?.address();
  if (typeof address !== 'object' || address === null) {
    throw new Error('The test TLS server did not bind.');
  }
  return address.port;
}

async function stopTlsServer(): Promise<void> {
  if (tlsServer !== undefined) {
    await new Promise<void>((resolve) => {
      tlsServer?.close(() => resolve());
    });
    tlsServer = undefined;
  }
}

describe('pinnedHttpsDispatcher Host header (review B1)', () => {
  it('sends the original hostname with its port as Host to a local TLS server', async () => {
    const port = await startTlsServer(0);
    try {
      const result = await pinnedHttpsDispatcher({
        url: `https://${HOSTNAME}:${port}/v1/notes`,
        method: 'GET',
        headers: {},
        timeoutMs: 5000,
        addresses: ['127.0.0.1'],
        hostname: HOSTNAME,
        ca: caCert,
      });
      expect(result.status).toBe(200);
      expect(new TextDecoder('utf-8').decode(result.body)).toBe('ok');
      // The bug: the server used to see Host: 127.0.0.1:<port>.
      expect(seenHost).toBe(`${HOSTNAME}:${port}`);
    } finally {
      await stopTlsServer();
    }
  }, 30_000);

  it('sends the bare hostname as Host on port 443', async (ctx: TestContext) => {
    let port: number;
    try {
      port = await startTlsServer(443);
    } catch (error) {
      // Port 443 needs privileges or may be taken on the
      // machine running the suite: the 443 branch of the
      // header computation is still covered by the unit test
      // below, so skip the wire proof instead of failing.
      const code = (error as { code?: unknown }).code;
      if (code === 'EACCES' || code === 'EADDRINUSE') {
        ctx.skip();
        return;
      }
      throw error;
    }
    try {
      expect(port).toBe(443);
      const result = await pinnedHttpsDispatcher({
        url: `https://${HOSTNAME}/v1/notes`,
        method: 'GET',
        headers: {},
        timeoutMs: 5000,
        addresses: ['127.0.0.1'],
        hostname: HOSTNAME,
        ca: caCert,
      });
      expect(result.status).toBe(200);
      expect(seenHost).toBe(HOSTNAME);
    } finally {
      await stopTlsServer();
    }
  }, 30_000);

  it('lets the dispatcher-owned Host win over a caller-supplied host header', async () => {
    const port = await startTlsServer(0);
    try {
      const result = await pinnedHttpsDispatcher({
        url: `https://${HOSTNAME}:${port}/v1/notes`,
        method: 'GET',
        headers: { host: 'evil.example.invalid' },
        timeoutMs: 5000,
        addresses: ['127.0.0.1'],
        hostname: HOSTNAME,
        ca: caCert,
      });
      expect(result.status).toBe(200);
      expect(seenHost).toBe(`${HOSTNAME}:${port}`);
    } finally {
      await stopTlsServer();
    }
  }, 30_000);

  it('computes the Host header: no port on 443, port otherwise, brackets for IPv6 literals', () => {
    expect(upstreamHostHeader('upstream.test', 443)).toBe('upstream.test');
    expect(upstreamHostHeader('upstream.test', 8443)).toBe('upstream.test:8443');
    expect(upstreamHostHeader('93.184.216.34', 8443)).toBe('93.184.216.34:8443');
    expect(upstreamHostHeader('2606:4700:4700::1111', 443)).toBe('[2606:4700:4700::1111]');
    expect(upstreamHostHeader('2606:4700:4700::1111', 8443)).toBe('[2606:4700:4700::1111]:8443');
  });
});
