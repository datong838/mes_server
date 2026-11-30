import {
  AuditLedger,
  LedgerError,
  type LedgerEntry,
  type LedgerEntryKind,
  type LedgerEntryStatus,
} from './ledger.js';

/**
 * Z3-audit-ledger — deterministic replay of the audit ledger.
 *
 * Replay rebuilds the observable state of the agent domain from the ledger
 * alone: which actions completed, which were stopped by a stop rule, and what
 * partial work was preserved. It never invents completion — a stopped action
 * stays stopped.
 */

export interface ReplayActionState {
  readonly refId: string;
  readonly status: LedgerEntryStatus;
  readonly receiptNo: string;
  readonly agentId: string;
  readonly at: string;
  readonly payload: Readonly<Record<string, unknown>>;
}

export interface ReplayStopState {
  readonly refId: string;
  readonly status: LedgerEntryStatus;
  readonly receiptNo: string;
  readonly agentId: string;
  readonly at: string;
  readonly payload: Readonly<Record<string, unknown>>;
}

export interface ReplayState {
  /** Final state per action refId (last write wins in ledger order). */
  readonly actions: Readonly<Record<string, ReplayActionState>>;
  /** All stop-rule hits in ledger order. */
  readonly stops: readonly ReplayStopState[];
  /** Actions that ended in a non-completed status. */
  readonly unfinished: readonly ReplayActionState[];
  /** Number of entries consumed. */
  readonly consumed: number;
  /** Hash of the last consumed entry ('' when empty). */
  readonly headHash: string;
}

export type ReplayErrorCode = 'INVALID_INPUT' | 'CHAIN_BROKEN';

export class ReplayError extends Error {
  public readonly code: ReplayErrorCode;

  constructor(code: ReplayErrorCode, message: string) {
    super(message);
    this.name = 'ReplayError';
    this.code = code;
  }
}

function assertEntry(entry: unknown, index: number): LedgerEntry {
  if (typeof entry !== 'object' || entry === null) {
    throw new ReplayError('INVALID_INPUT', `entry at index ${index} is not an object`);
  }
  const e = entry as Record<string, unknown>;
  if (typeof e['seq'] !== 'number' || !Number.isInteger(e['seq']) || e['seq'] < 1) {
    throw new ReplayError('INVALID_INPUT', `entry at index ${index} has invalid seq`);
  }
  if (e['kind'] !== 'action' && e['kind'] !== 'stop') {
    throw new ReplayError('INVALID_INPUT', `entry at index ${index} has invalid kind`);
  }
  if (typeof e['refId'] !== 'string' || e['refId'].length === 0) {
    throw new ReplayError('INVALID_INPUT', `entry at index ${index} has invalid refId`);
  }
  if (typeof e['hash'] !== 'string' || e['hash'].length === 0) {
    throw new ReplayError('INVALID_INPUT', `entry at index ${index} has invalid hash`);
  }
  return entry as LedgerEntry;
}

/**
 * Replay a list of ledger entries into a deterministic state snapshot.
 *
 * Entries must be in ascending seq order starting at 1; otherwise
 * ReplayError('CHAIN_BROKEN') is thrown.
 */
export function replay(entries: readonly unknown[]): ReplayState {
  if (!Array.isArray(entries)) {
    throw new ReplayError('INVALID_INPUT', 'entries must be an array');
  }

  const actions: Record<string, ReplayActionState> = {};
  const stops: ReplayStopState[] = [];
  let headHash = '';

  entries.forEach((raw, index) => {
    const entry = assertEntry(raw, index);
    if (entry.seq !== index + 1) {
      throw new ReplayError(
        'CHAIN_BROKEN',
        `expected seq ${index + 1} but got ${entry.seq}`,
      );
    }
    if (entry.prevHash !== headHash) {
      throw new ReplayError(
        'CHAIN_BROKEN',
        `entry ${entry.seq} prevHash does not match head`,
      );
    }
    headHash = entry.hash;

    const kind: LedgerEntryKind = entry.kind;
    if (kind === 'action') {
      actions[entry.refId] = {
        refId: entry.refId,
        status: entry.status,
        receiptNo: entry.receiptNo,
        agentId: entry.agentId,
        at: entry.at,
        payload: entry.payload,
      };
    } else {
      stops.push({
        refId: entry.refId,
        status: entry.status,
        receiptNo: entry.receiptNo,
        agentId: entry.agentId,
        at: entry.at,
        payload: entry.payload,
      });
    }
  });

  const unfinished = Object.values(actions).filter((a) => a.status !== 'completed');

  return {
    actions,
    stops,
    unfinished,
    consumed: entries.length,
    headHash,
  };
}

/** Replay directly from a live ledger instance. */
export function replayLedger(ledger: AuditLedger): ReplayState {
  if (!(ledger instanceof AuditLedger)) {
    throw new ReplayError('INVALID_INPUT', 'ledger must be an AuditLedger');
  }
  try {
    ledger.verify();
  } catch (err) {
    if (err instanceof LedgerError) {
      throw new ReplayError('CHAIN_BROKEN', err.message);
    }
    throw err;
  }
  return replay(ledger.list());
}
