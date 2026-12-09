// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork, licensed under the GNU General Public License v3.
// See LICENSE and FORK.md.

// Unit tests for the Cloudflare Access exemption predicate
// (AD-1212, C-13 opsi b; desain-c13-opsi-b.md seksi 6, unit part of
// T-C13-4, T-C13-5, T-C13-8, and T-C13-12).
//
// LAYER: L0 pure units against production code. These tests call
// isCfAccessExemptRequest directly with fake requests: route x
// method x peer, including near paths and forged headers. No app,
// no verifier, no network, and no database are involved. The
// integration half of the matrix (real 401/404 answers from the
// handler, rate limit, Origin, kill switch) stays a staging job in
// the hands of the coordinator, not of this spec.
//
// Peer simulation: the fake carries the peer address on the socket
// only, exactly as requestPeerAddress reads it. Headers are carried
// separately so the forgery cases can prove headers never matter.

import type { FastifyRequest } from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import {
  AUTH_ENTRY_PATHS,
  AUTH_LOGIN_PATH,
  AUTH_LOGIN_TOTP_PATH,
  AUTH_SETUP_PATH,
} from '../src/routes/auth-core.js';
import {
  isCfAccessExemptRequest,
  isLoopbackPeerAddress,
  requestPeerAddress,
} from '../src/middleware/cf-access-exemptions.js';

const PUBLIC_PEER = '172.18.0.5';
const LOOPBACK_PEERS = ['127.0.0.1', '::1', '::ffff:127.0.0.1'];

function fakeRequest(
  method: string,
  url: string,
  remoteAddress: string | undefined,
  headers: Record<string, string> = {},
): { request: FastifyRequest; logInfo: ReturnType<typeof vi.fn> } {
  const logInfo = vi.fn();
  const request = {
    method,
    url,
    headers,
    socket: remoteAddress === undefined ? {} : { remoteAddress },
    log: { info: logInfo },
  } as unknown as FastifyRequest;
  return { request, logInfo };
}

describe('auth-entry path constants are shared with auth-core', () => {
  it('pins the three literal paths and the closed list', () => {
    expect(AUTH_SETUP_PATH).toBe('/api/auth/setup');
    expect(AUTH_LOGIN_PATH).toBe('/api/auth/login');
    expect(AUTH_LOGIN_TOTP_PATH).toBe('/api/auth/login/totp');
    expect(AUTH_ENTRY_PATHS).toEqual(['/api/auth/setup', '/api/auth/login', '/api/auth/login/totp']);
  });
});

describe('isLoopbackPeerAddress keeps the exact three-address set', () => {
  it('accepts only 127.0.0.1, ::1, and ::ffff:127.0.0.1', () => {
    for (const peer of LOOPBACK_PEERS) {
      expect(isLoopbackPeerAddress(peer)).toBe(true);
    }
    expect(isLoopbackPeerAddress('127.0.0.2')).toBe(false);
    expect(isLoopbackPeerAddress('127.1.0.1')).toBe(false);
    expect(isLoopbackPeerAddress(PUBLIC_PEER)).toBe(false);
    expect(isLoopbackPeerAddress(undefined)).toBe(false);
    expect(isLoopbackPeerAddress('')).toBe(false);
  });
});

describe('POST auth-entry from loopback is exempt', () => {
  it.each(AUTH_ENTRY_PATHS)('exempts POST %s from each loopback peer', (path) => {
    for (const peer of LOOPBACK_PEERS) {
      const { request } = fakeRequest('POST', path, peer);
      expect(isCfAccessExemptRequest(request)).toBe(true);
    }
  });

  it('exempts POST with a query string: the query is not part of the path', () => {
    const { request } = fakeRequest('POST', '/api/auth/setup?x=1', '127.0.0.1');
    expect(isCfAccessExemptRequest(request)).toBe(true);
    const { request: loginRequest } = fakeRequest('POST', '/api/auth/login?next=/x', '::1');
    expect(isCfAccessExemptRequest(loginRequest)).toBe(true);
  });

  it('refuses every non-loopback peer, including an unknown one', () => {
    for (const path of AUTH_ENTRY_PATHS) {
      expect(isCfAccessExemptRequest(fakeRequest('POST', path, PUBLIC_PEER).request)).toBe(false);
      expect(isCfAccessExemptRequest(fakeRequest('POST', path, '10.0.0.2').request)).toBe(false);
      expect(isCfAccessExemptRequest(fakeRequest('POST', path, undefined).request)).toBe(false);
    }
  });

  it('refuses the rest of 127/8: only 127.0.0.1 exactly is loopback', () => {
    for (const path of AUTH_ENTRY_PATHS) {
      expect(isCfAccessExemptRequest(fakeRequest('POST', path, '127.0.0.2').request)).toBe(false);
      expect(isCfAccessExemptRequest(fakeRequest('POST', path, '127.1.0.1').request)).toBe(false);
    }
  });

  it('reads the peer from the raw socket fallback when the direct socket is empty', () => {
    const request = {
      method: 'POST',
      url: '/api/auth/login',
      headers: {},
      socket: {},
      raw: { socket: { remoteAddress: '127.0.0.1' } },
      log: { info: vi.fn() },
    } as unknown as FastifyRequest;
    expect(requestPeerAddress(request)).toBe('127.0.0.1');
    expect(isCfAccessExemptRequest(request)).toBe(true);
  });

  it('prefers the direct socket over the raw socket when they disagree', () => {
    const request = {
      method: 'POST',
      url: '/api/auth/login',
      headers: {},
      socket: { remoteAddress: PUBLIC_PEER },
      raw: { socket: { remoteAddress: '127.0.0.1' } },
      log: { info: vi.fn() },
    } as unknown as FastifyRequest;
    expect(requestPeerAddress(request)).toBe(PUBLIC_PEER);
    expect(isCfAccessExemptRequest(request)).toBe(false);
  });
});

describe('near paths and other methods are never exempt', () => {
  it('refuses near paths: prefix, suffix, trailing slash, and glued names', () => {
    const nearPaths = [
      '/api/auth/login/totp-extra',
      '/api/auth/login/',
      '/api/auth/loginTOTP',
      '/api/auth/setup-extra',
      '/api/auth/setup/',
      '/api/auth/login/totp/',
      '/api/auth/logins',
      '/api/auth/setup2',
    ];
    for (const path of nearPaths) {
      const { request } = fakeRequest('POST', path, '127.0.0.1');
      expect(isCfAccessExemptRequest(request)).toBe(false);
    }
  });

  it('refuses other methods on the auth-entry paths, even from loopback', () => {
    const methods = ['GET', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'];
    for (const path of AUTH_ENTRY_PATHS) {
      for (const method of methods) {
        const { request } = fakeRequest(method, path, '127.0.0.1');
        expect(isCfAccessExemptRequest(request)).toBe(false);
      }
    }
  });

  it('refuses other POST routes from loopback, including session-public ones', () => {
    const paths = [
      '/api/plugins/import',
      '/api/plugins/host-state',
      '/api/auth/register',
      '/api/auth/logout',
      '/api/auth/me',
      '/api/health/live',
    ];
    for (const path of paths) {
      const { request } = fakeRequest('POST', path, '127.0.0.1');
      expect(isCfAccessExemptRequest(request)).toBe(false);
    }
  });
});

describe('forged headers never manufacture an exemption', () => {
  it('refuses a non-loopback peer carrying loopback headers', () => {
    const headers = { 'x-forwarded-for': '127.0.0.1', 'x-real-ip': '127.0.0.1' };
    for (const path of AUTH_ENTRY_PATHS) {
      const { request } = fakeRequest('POST', path, PUBLIC_PEER, headers);
      expect(isCfAccessExemptRequest(request)).toBe(false);
    }
  });

  it('exempts a loopback peer with or without loopback headers: the socket decides', () => {
    const headers = { 'x-forwarded-for': '203.0.113.9', 'x-real-ip': '203.0.113.9' };
    const { request } = fakeRequest('POST', '/api/auth/login', '127.0.0.1', headers);
    expect(isCfAccessExemptRequest(request)).toBe(true);
  });
});

describe('health exemptions are unchanged', () => {
  it('still exempts live for every peer and ready only for loopback', () => {
    expect(isCfAccessExemptRequest(fakeRequest('GET', '/api/health/live', PUBLIC_PEER).request)).toBe(true);
    expect(isCfAccessExemptRequest(fakeRequest('GET', '/api/health/live', undefined).request)).toBe(true);
    expect(isCfAccessExemptRequest(fakeRequest('GET', '/api/health/ready', '127.0.0.1').request)).toBe(true);
    expect(isCfAccessExemptRequest(fakeRequest('GET', '/api/health/ready', PUBLIC_PEER).request)).toBe(false);
    expect(isCfAccessExemptRequest(fakeRequest('GET', '/api/health', '127.0.0.1').request)).toBe(true);
    expect(isCfAccessExemptRequest(fakeRequest('GET', '/api/health', PUBLIC_PEER).request)).toBe(false);
  });

  it('still refuses POST to a health path, even from loopback', () => {
    expect(isCfAccessExemptRequest(fakeRequest('POST', '/api/health/live', '127.0.0.1').request)).toBe(false);
    expect(isCfAccessExemptRequest(fakeRequest('POST', '/api/health/ready', '127.0.0.1').request)).toBe(false);
  });
});

describe('audit log for the new loopback exemption', () => {
  it('logs method, path, and reason loopback_auth_entry once per exempt POST', () => {
    const { request, logInfo } = fakeRequest('POST', '/api/auth/login/totp', '::1');
    expect(isCfAccessExemptRequest(request)).toBe(true);
    expect(logInfo).toHaveBeenCalledTimes(1);
    expect(logInfo).toHaveBeenCalledWith(
      { layer: 'cf-access', method: 'POST', path: '/api/auth/login/totp', reason: 'loopback_auth_entry' },
      'request exempt from Cloudflare Access verification',
    );
  });

  it('logs nothing for a refused POST or for an exempt GET', () => {
    const refused = fakeRequest('POST', '/api/auth/login', PUBLIC_PEER);
    expect(isCfAccessExemptRequest(refused.request)).toBe(false);
    expect(refused.logInfo).not.toHaveBeenCalled();
    const live = fakeRequest('GET', '/api/health/live', PUBLIC_PEER);
    expect(isCfAccessExemptRequest(live.request)).toBe(true);
    expect(live.logInfo).not.toHaveBeenCalled();
  });
});
