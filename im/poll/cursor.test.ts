import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  advanceCursor,
  CursorError,
  initialCursor,
  isCursorError,
  readCursor,
  writeCursor,
} from './cursor.js';

let dir = '';

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'mes-cursor-'));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function expectCursorError(promise: Promise<unknown>, code: string): Promise<void> {
  try {
    await promise;
  } catch (error) {
    expect(isCursorError(error)).toBe(true);
    expect((error as CursorError).code).toBe(code);
    return;
  }
  throw new Error(`expected CursorError(${code}) but the call resolved`);
}

describe('cursor persistence', () => {
  it('persists SEQ so polling can resume after a restart', async () => {
    const file = join(dir, 'nested', 'cursor.json');

    expect(await readCursor(file)).toEqual(initialCursor());

    const written = await writeCursor(file, 42);
    expect(written.seq).toBe(42);

    const reloaded = await readCursor(file);
    expect(reloaded.seq).toBe(42);
    expect(reloaded.updatedAt).toBe(written.updatedAt);

    const advanced = await advanceCursor(file, 57);
    expect(advanced.seq).toBe(57);
    expect((await readCursor(file)).seq).toBe(57);
  });

  it('rejects invalid path and seq', async () => {
    await expectCursorError(readCursor('   '), 'INVALID_PATH');
    await expectCursorError(writeCursor(join(dir, 'cursor.json'), -1), 'INVALID_SEQ');
    await expectCursorError(advanceCursor(join(dir, 'cursor.json'), 1.5), 'INVALID_SEQ');
  });

  it('is idempotent when the same seq is advanced twice', async () => {
    const file = join(dir, 'cursor.json');

    const first = await advanceCursor(file, 100);
    const second = await advanceCursor(file, 100);
    expect(second.seq).toBe(first.seq);
    expect(second.updatedAt).toBe(first.updatedAt);

    const stale = await advanceCursor(file, 50);
    expect(stale.seq).toBe(100);
    expect(stale.updatedAt).toBe(first.updatedAt);
    expect((await readCursor(file)).seq).toBe(100);
  });

  it('detects corrupt state on disk', async () => {
    const file = join(dir, 'cursor.json');

    await writeFile(file, 'not-json', 'utf8');
    await expectCursorError(readCursor(file), 'CORRUPT_STATE');

    await writeFile(file, JSON.stringify({ seq: 'abc' }), 'utf8');
    await expectCursorError(readCursor(file), 'CORRUPT_STATE');
  });
});
