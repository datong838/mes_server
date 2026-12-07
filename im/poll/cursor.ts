import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

export interface CursorState {
  /** 已消费到的最大 SEQ。 */
  seq: number;
  /** 最近一次更新时间（毫秒时间戳）。 */
  updatedAt: number;
}

export type CursorErrorCode = 'INVALID_PATH' | 'INVALID_SEQ' | 'CORRUPT_STATE' | 'IO_ERROR';

export class CursorError extends Error {
  readonly code: CursorErrorCode;
  readonly details?: unknown;

  constructor(code: CursorErrorCode, message: string, details?: unknown) {
    super(message);
    this.name = 'CursorError';
    this.code = code;
    this.details = details;
  }
}

export function isCursorError<T>(value: T | CursorError): value is CursorError {
  return value instanceof CursorError;
}

/**
 * 初始游标：必须是**确定性**值（updatedAt=0 表示"从未写过"）。
 * 原先用 Date.now()，导致「无文件 → readCursor() 与 initialCursor() 跨毫秒比较」偶发不等。
 */
export function initialCursor(): CursorState {
  return { seq: 0, updatedAt: 0 };
}

function assertPath(filePath: string): void {
  if (typeof filePath !== 'string' || filePath.trim().length === 0) {
    throw new CursorError('INVALID_PATH', 'filePath must be a non-empty string');
  }
}

function assertSeq(seq: number): void {
  if (!Number.isInteger(seq) || seq < 0) {
    throw new CursorError('INVALID_SEQ', 'seq must be a non-negative integer');
  }
}

function parseState(raw: string): CursorState {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new CursorError('CORRUPT_STATE', 'cursor file is not valid JSON', err);
  }
  if (parsed == null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new CursorError('CORRUPT_STATE', 'cursor state must be a JSON object');
  }
  const rec = parsed as Record<string, unknown>;
  const seq = rec['seq'];
  const updatedAt = rec['updatedAt'];
  if (typeof seq !== 'number' || !Number.isInteger(seq) || seq < 0) {
    throw new CursorError('CORRUPT_STATE', 'cursor state seq must be a non-negative integer');
  }
  if (typeof updatedAt !== 'number' || !Number.isFinite(updatedAt)) {
    throw new CursorError('CORRUPT_STATE', 'cursor state updatedAt must be a finite number');
  }
  return { seq, updatedAt };
}

export async function readCursor(filePath: string): Promise<CursorState> {
  assertPath(filePath);
  let raw: string;
  try {
    raw = await readFile(filePath, 'utf8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      return initialCursor();
    }
    throw new CursorError('IO_ERROR', `failed to read cursor file: ${String(code ?? err)}`, err);
  }
  return parseState(raw);
}

export async function writeCursor(filePath: string, seq: number): Promise<CursorState> {
  assertPath(filePath);
  assertSeq(seq);
  const state: CursorState = { seq, updatedAt: Date.now() };
  const tmpPath = `${filePath}.tmp`;
  try {
    await mkdir(dirname(filePath), { recursive: true });
    await writeFile(tmpPath, JSON.stringify(state), 'utf8');
    await rename(tmpPath, filePath);
  } catch (err) {
    throw new CursorError('IO_ERROR', 'failed to write cursor file', err);
  }
  return state;
}

export async function advanceCursor(filePath: string, seq: number): Promise<CursorState> {
  assertPath(filePath);
  assertSeq(seq);
  const current = await readCursor(filePath);
  if (seq <= current.seq) {
    return current;
  }
  return writeCursor(filePath, seq);
}
