import { createHash } from 'node:crypto';

/**
 * Z3-audit-ledger — append-only audit ledger.
 *
 * The ledger records every business action receipt (from T-Z1-action-api) and
 * every stop-rule hit (from T-Z2-stop-rules) as an immutable, hash-chained
 * entry. Entries are never mutated or deleted; the chain can be verified and
 * replayed deterministically.
 */

export type LedgerEntryKind = 'action' | 'stop';

export type LedgerEntryStatus =
  | 'completed'
  | 'partial'
  | 'stopped'
  | 'failed';

export interface LedgerEntryInput {
  /** Monotonic sequence number assigned by the ledger. */
  readonly seq: number;
  /** Kind of event being recorded. */
  readonly kind: LedgerEntryKind;
  /** Business action id or stop-rule id. */
  readonly refId: string;
  /** Terminal status of the recorded event. */
  readonly status: LedgerEntryStatus;
  /** Receipt / ledger number issued by the upstream contract. */
  readonly receiptNo: string;
  /** Agent that produced the event. */
  readonly agentId: string;
  /** ISO-8601 timestamp of the event. */
  readonly at: string;
  /** Arbitrary structured payload (already validated upstream). */
  readonly payload: Readonly<Record<string, unknown>>;
}

export interface LedgerEntry extends LedgerEntryInput {
  /** Hash of the previous entry ('' for the genesis entry). */
  readonly prevHash: string;
  /** Hash of this entry, computed over prevHash + canonical body. */
  readonly hash: string;
}

export type LedgerErrorCode =
  | 'INVALID_INPUT'
  | 'DUPLICATE_ENTRY'
  | 'CHAIN_BROKEN';

export class LedgerError extends Error {
  public readonly code: LedgerErrorCode;

  constructor(code: LedgerErrorCode, message: string) {
    super(message);
    this.name = 'LedgerError';
    this.code = code;
  }
}

export interface AppendRequest {
  readonly kind: LedgerEntryKind;
  readonly refId: string;
  readonly status: LedgerEntryStatus;
  readonly receiptNo: string;
  readonly agentId: string;
  readonly at: string;
  readonly payload?: Readonly<Record<string, unknown>>;
}

const KINDS: ReadonlySet<string> = new Set(['action', 'stop']);
const STATUSES: ReadonlySet<string> = new Set([
  'completed',
  'partial',
  'stopped',
  'failed',
]);

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isIsoTimestamp(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed);
}

/**
 * Validate an append request. Throws LedgerError('INVALID_INPUT') on any
 * malformed field so callers get a stable error code instead of a crash.
 */
export function validateAppendRequest(req: unknown): AppendRequest {
  if (typeof req !== 'object' || req === null) {
    throw new LedgerError('INVALID_INPUT', 'append request must be an object');
  }
  const r = req as Record<string, unknown>;
  if (!isNonEmptyString(r['kind']) || !KINDS.has(r['kind'])) {
    throw new LedgerError('INVALID_INPUT', 'kind must be "action" or "stop"');
  }
  if (!isNonEmptyString(r['refId'])) {
    throw new LedgerError('INVALID_INPUT', 'refId must be a non-empty string');
  }
  if (!isNonEmptyString(r['status']) || !STATUSES.has(r['status'])) {
    throw new LedgerError(
      'INVALID_INPUT',
      'status must be one of completed|partial|stopped|failed',
    );
  }
  if (!isNonEmptyString(r['receiptNo'])) {
    throw new LedgerError('INVALID_INPUT', 'receiptNo must be a non-empty string');
  }
  if (!isNonEmptyString(r['agentId'])) {
    throw new LedgerError('INVALID_INPUT', 'agentId must be a non-empty string');
  }
  if (!isIsoTimestamp(r['at'])) {
    throw new LedgerError('INVALID_INPUT', 'at must be an ISO-8601 timestamp');
  }
  const payload = r['payload'];
  if (payload !== undefined && (typeof payload !== 'object' || payload === null)) {
    throw new LedgerError('INVALID_INPUT', 'payload must be an object when present');
  }
  return {
    kind: r['kind'] as LedgerEntryKind,
    refId: r['refId'] as string,
    status: r['status'] as LedgerEntryStatus,
    receiptNo: r['receiptNo'] as string,
    agentId: r['agentId'] as string,
    at: r['at'] as string,
    payload: (payload as Readonly<Record<string, unknown>> | undefined) ?? {},
  };
}

/** Deterministic JSON serialisation with sorted keys. */
function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => canonicalJson(v)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  const parts = keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`);
  return `{${parts.join(',')}}`;
}

function computeHash(prevHash: string, body: LedgerEntryInput): string {
  const material = `${prevHash}|${canonicalJson(body)}`;
  return createHash('sha256').update(material, 'utf8').digest('hex');
}

function dedupeKey(kind: LedgerEntryKind, refId: string, receiptNo: string): string {
  return `${kind}:${refId}:${receiptNo}`;
}

/**
 * Append-only, hash-chained audit ledger.
 *
 * Idempotency: appending the same (kind, refId, receiptNo) twice returns the
 * already-recorded entry instead of creating a duplicate.
 */
export class AuditLedger {
  private readonly entries: LedgerEntry[] = [];
  private readonly index = new Map<string, LedgerEntry>();

  /** Append a validated request; returns the stored (or existing) entry. */
  append(request: unknown): LedgerEntry {
    const req = validateAppendRequest(request);
    const key = dedupeKey(req.kind, req.refId, req.receiptNo);
    const existing = this.index.get(key);
    if (existing) {
      return existing;
    }

    const prev = this.entries[this.entries.length - 1];
    const prevHash = prev ? prev.hash : '';
    const body: LedgerEntryInput = {
      seq: this.entries.length + 1,
      kind: req.kind,
      refId: req.refId,
      status: req.status,
      receiptNo: req.receiptNo,
      agentId: req.agentId,
      at: req.at,
      payload: req.payload ?? {},
    };
    const entry: LedgerEntry = {
      ...body,
      prevHash,
      hash: computeHash(prevHash, body),
    };
    this.entries.push(entry);
    this.index.set(key, entry);
    return entry;
  }

  /** All entries in append order (frozen copies). */
  list(): readonly LedgerEntry[] {
    return this.entries.map((e) => Object.freeze({ ...e }));
  }

  /** Look up an entry by its dedupe key components. */
  find(kind: LedgerEntryKind, refId: string, receiptNo: string): LedgerEntry | undefined {
    return this.index.get(dedupeKey(kind, refId, receiptNo));
  }

  get size(): number {
    return this.entries.length;
  }

  /**
   * Verify the hash chain. Returns true when intact; throws
   * LedgerError('CHAIN_BROKEN') with the offending seq otherwise.
   */
  verify(): true {
    let prevHash = '';
    for (const entry of this.entries) {
      if (entry.prevHash !== prevHash) {
        throw new LedgerError(
          'CHAIN_BROKEN',
          `entry ${entry.seq} prevHash mismatch`,
        );
      }
      const body: LedgerEntryInput = {
        seq: entry.seq,
        kind: entry.kind,
        refId: entry.refId,
        status: entry.status,
        receiptNo: entry.receiptNo,
        agentId: entry.agentId,
        at: entry.at,
        payload: entry.payload,
      };
      const expected = computeHash(prevHash, body);
      if (entry.hash !== expected) {
        throw new LedgerError('CHAIN_BROKEN', `entry ${entry.seq} hash mismatch`);
      }
      prevHash = entry.hash;
    }
    return true;
  }
}
