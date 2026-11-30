/**
 * Idempotent reconciliation of kernel operations.
 *
 * A {@link ReconcileStore} records the outcome of an operation under its
 * idempotency key. Re-running the same operation returns the recorded outcome
 * instead of executing the handler again, which makes submissions safe to
 * retry.
 */

import { buildIdempotencyKey, IdempotencyKeyError, isIdempotencyKeyError } from './key.js';
import type { IdempotencyKeyParts } from './key.js';

export interface ReconcileRecord<T> {
  readonly key: string;
  readonly value: T;
  readonly createdAt: number;
}

export interface ReconcileStore<T> {
  get(key: string): Promise<ReconcileRecord<T> | undefined>;
  put(record: ReconcileRecord<T>): Promise<void>;
}

export class InMemoryReconcileStore<T> implements ReconcileStore<T> {
  private readonly records = new Map<string, ReconcileRecord<T>>();

  async get(key: string): Promise<ReconcileRecord<T> | undefined> {
    return this.records.get(key);
  }

  async put(record: ReconcileRecord<T>): Promise<void> {
    this.records.set(record.key, record);
  }
}

export type ReconcileErrorCode =
  | 'IDEM_KEY_INVALID'
  | 'IDEM_HANDLER_FAILED'
  | 'IDEM_STORE_FAILED';

export class ReconcileError extends Error {
  readonly code: ReconcileErrorCode;

  constructor(code: ReconcileErrorCode, message: string) {
    super(message);
    this.name = 'ReconcileError';
    this.code = code;
  }
}

export function isReconcileError<T>(v: T | ReconcileError): v is ReconcileError {
  return v instanceof ReconcileError;
}

export interface ReconcileResult<T> {
  readonly key: string;
  readonly value: T;
  /** True when the value came from a previous execution. */
  readonly replayed: boolean;
}

export interface ReconcileOptions<T> {
  readonly store: ReconcileStore<T>;
  readonly keyParts: IdempotencyKeyParts;
  readonly execute: () => Promise<T>;
  /** Clock injection for deterministic tests. Defaults to Date.now. */
  readonly now?: () => number;
}

/**
 * Execute `options.execute` at most once per idempotency key.
 *
 * - First call: runs the handler, persists the outcome, returns `replayed: false`.
 * - Subsequent calls with the same key: returns the stored outcome, `replayed: true`.
 */
export async function reconcile<T>(options: ReconcileOptions<T>): Promise<ReconcileResult<T>> {
  if (options == null || typeof options !== 'object') {
    throw new ReconcileError('IDEM_KEY_INVALID', 'options must be an object');
  }
  if (typeof options.execute !== 'function') {
    throw new ReconcileError('IDEM_HANDLER_FAILED', 'execute must be a function');
  }
  const store = options.store;
  if (store == null || typeof store.get !== 'function' || typeof store.put !== 'function') {
    throw new ReconcileError('IDEM_STORE_FAILED', 'store must implement get/put');
  }

  let key: string;
  try {
    key = buildIdempotencyKey(options.keyParts);
  } catch (err) {
    if (isIdempotencyKeyError(err)) {
      throw new ReconcileError('IDEM_KEY_INVALID', err.message);
    }
    throw new ReconcileError('IDEM_KEY_INVALID', 'failed to build idempotency key');
  }

  const existing = await store.get(key);
  if (existing !== undefined) {
    return { key, value: existing.value, replayed: true };
  }

  let value: T;
  try {
    value = await options.execute();
  } catch (err) {
    const message = err instanceof Error ? err.message : 'handler failed';
    throw new ReconcileError('IDEM_HANDLER_FAILED', message);
  }

  const now = options.now ?? Date.now;
  const record: ReconcileRecord<T> = { key, value, createdAt: now() };
  await store.put(record);
  return { key, value, replayed: false };
}
