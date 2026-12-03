// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork, licensed under the GNU General Public License v3.
// See LICENSE and FORK.md.

// Unit tests for parseMultipart (services/workspace/write-media.ts),
// the multipart parser shared by the asset, media, and agent-asset
// upload routes. What is pinned here: a well-formed body with one
// file part plus fields parses exactly; a second file part aborts
// with 400 invalid_upload before its bytes are copied (DA-04-F11);
// more than MAX_MULTIPART_PARTS parts aborts the same way; and the
// valid shapes of all three callers (assets: file + fileName, media:
// file + path + guards) stay under the cap.

import { describe, expect, it } from 'vitest';
import { ApiError } from '../../src/plugins/envelope.js';
import { MAX_MULTIPART_PARTS, parseMultipart } from '../../src/services/workspace/write-media.js';

const BOUNDARY = '----write-media-test-boundary-7';

function part(headers: string, body: string): string {
  return `--${BOUNDARY}\r\n${headers}\r\n\r\n${body}\r\n`;
}

function multipart(parts: string[]): Buffer {
  return Buffer.from(`${parts.join('')}--${BOUNDARY}--\r\n`, 'utf8');
}

function filePart(name: string, filename: string, body: string): string {
  return part(
    `Content-Disposition: form-data; name="${name}"; filename="${filename}"\r\nContent-Type: application/octet-stream`,
    body,
  );
}

function fieldPart(name: string, value: string): string {
  return part(`Content-Disposition: form-data; name="${name}"`, value);
}

function invalidUploadError(run: () => unknown): ApiError {
  try {
    run();
    expect.unreachable('expected invalid_upload');
  } catch (error) {
    expect(error).toBeInstanceOf(ApiError);
    const apiError = error as ApiError;
    expect(apiError.statusCode).toBe(400);
    expect(apiError.code).toBe('invalid_upload');
    return apiError;
  }
}

describe('parseMultipart', () => {
  it('parses one file part plus fields exactly', () => {
    const parsed = parseMultipart(
      multipart([filePart('file', 'photo.png', 'abc'), fieldPart('fileName', 'photo.png')]),
      BOUNDARY,
    );
    expect(parsed.files).toHaveLength(1);
    expect(parsed.files[0]?.name).toBe('file');
    expect(parsed.files[0]?.data.toString('utf8')).toBe('abc');
    expect(parsed.fields.get('fileName')).toEqual(['photo.png']);
  });

  it('parses the media shape (file + path + guards) inside the cap', () => {
    const parsed = parseMultipart(
      multipart([
        filePart('file', 'pic.png', 'bytes'),
        fieldPart('path', 'assets/pic.png'),
        fieldPart('ifMatch', '*'),
        fieldPart('ifNoneMatch', '*'),
      ]),
      BOUNDARY,
    );
    expect(parsed.files).toHaveLength(1);
    expect(parsed.fields.get('path')).toEqual(['assets/pic.png']);
  });

  it('aborts on a second file part before copying it (DA-04-F11)', () => {
    invalidUploadError(() =>
      parseMultipart(
        multipart([
          filePart('file', 'a.png', 'first'),
          filePart('file', 'b.png', 'second'),
        ]),
        BOUNDARY,
      ),
    );
  });

  it('aborts past the part-count cap (DA-04-F11)', () => {
    const parts = [filePart('file', 'a.png', 'x')];
    for (let i = 0; i < MAX_MULTIPART_PARTS; i += 1) {
      parts.push(fieldPart(`extra${i}`, 'v'));
    }
    invalidUploadError(() => parseMultipart(multipart(parts), BOUNDARY));
  });

  it('accepts exactly MAX_MULTIPART_PARTS parts', () => {
    const parts = [filePart('file', 'a.png', 'x')];
    for (let i = 0; i < MAX_MULTIPART_PARTS - 1; i += 1) {
      parts.push(fieldPart(`extra${i}`, 'v'));
    }
    const parsed = parseMultipart(multipart(parts), BOUNDARY);
    expect(parsed.files).toHaveLength(1);
    expect(parsed.fields.size).toBe(MAX_MULTIPART_PARTS - 1);
  });
});
