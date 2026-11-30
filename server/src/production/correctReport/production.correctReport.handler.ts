import { randomUUID } from 'node:crypto';

export type CorrectReportAction = 'submit' | 'approve' | 'reject';

export interface CorrectReportRequest {
  readonly tenantId: string;
  readonly reportId: string;
  readonly action: CorrectReportAction;
  readonly reason: string;
  readonly correctedQuantity?: number;
  readonly idempotencyKey: string;
  readonly operatorId: string;
}

export interface CorrectReportResponse {
  readonly correctionId: string;
  readonly reportId: string;
  readonly tenantId: string;
  readonly action: CorrectReportAction;
  readonly status: 'applied' | 'replayed';
  readonly correctedQuantity: number | null;
  readonly reason: string;
  readonly operatorId: string;
  readonly createdAt: string;
}

export type CorrectReportErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'IDEMPOTENCY_CONFLICT'
  | 'INTERNAL';

export class CorrectReportError extends Error {
  public readonly code: CorrectReportErrorCode;
  public readonly details: Readonly<Record<string, unknown>>;

  public constructor(
    code: CorrectReportErrorCode,
    message: string,
    details: Readonly<Record<string, unknown>> = {},
  ) {
    super(message);
    this.name = 'CorrectReportError';
    this.code = code;
    this.details = details;
  }
}

export interface ProductionReportRecord {
  readonly reportId: string;
  readonly tenantId: string;
  readonly quantity: number;
  readonly status: 'draft' | 'submitted' | 'approved' | 'rejected';
  readonly version: number;
}

export interface CorrectionRecord {
  readonly correctionId: string;
  readonly reportId: string;
  readonly tenantId: string;
  readonly action: CorrectReportAction;
  readonly reason: string;
  readonly correctedQuantity: number | null;
  readonly operatorId: string;
  readonly idempotencyKey: string;
  readonly createdAt: string;
}

export interface ProductionReportRepo {
  findReport(tenantId: string, reportId: string): Promise<ProductionReportRecord | null>;
  applyCorrection(
    report: ProductionReportRecord,
    correction: CorrectionRecord,
  ): Promise<ProductionReportRecord>;
}

export interface CorrectionRepo {
  findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<CorrectionRecord | null>;
  insert(correction: CorrectionRecord): Promise<CorrectionRecord>;
}

export interface CorrectReportDeps {
  readonly reportRepo: ProductionReportRepo;
  readonly correctionRepo: CorrectionRepo;
  readonly now: () => Date;
  readonly newId: () => string;
}

const ACTIONS: readonly CorrectReportAction[] = ['submit', 'approve', 'reject'];

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

export function validateCorrectReportRequest(input: unknown): CorrectReportRequest {
  if (typeof input !== 'object' || input === null) {
    throw new CorrectReportError('INVALID_ARGUMENT', 'request body must be an object');
  }
  const raw = input as Record<string, unknown>;

  if (!isNonEmptyString(raw['tenantId'])) {
    throw new CorrectReportError('INVALID_ARGUMENT', 'tenantId is required', { field: 'tenantId' });
  }
  if (!isNonEmptyString(raw['reportId'])) {
    throw new CorrectReportError('INVALID_ARGUMENT', 'reportId is required', { field: 'reportId' });
  }
  if (!isNonEmptyString(raw['idempotencyKey'])) {
    throw new CorrectReportError('INVALID_ARGUMENT', 'idempotencyKey is required', {
      field: 'idempotencyKey',
    });
  }
  if (!isNonEmptyString(raw['operatorId'])) {
    throw new CorrectReportError('INVALID_ARGUMENT', 'operatorId is required', {
      field: 'operatorId',
    });
  }
  if (!isNonEmptyString(raw['reason'])) {
    throw new CorrectReportError('INVALID_ARGUMENT', 'reason is required', { field: 'reason' });
  }
  const action = raw['action'];
  if (typeof action !== 'string' || !ACTIONS.includes(action as CorrectReportAction)) {
    throw new CorrectReportError('INVALID_ARGUMENT', 'action must be submit|approve|reject', {
      field: 'action',
    });
  }

  let correctedQuantity: number | undefined;
  if (raw['correctedQuantity'] !== undefined && raw['correctedQuantity'] !== null) {
    if (!isFiniteNumber(raw['correctedQuantity']) || (raw['correctedQuantity'] as number) < 0) {
      throw new CorrectReportError(
        'INVALID_ARGUMENT',
        'correctedQuantity must be a non-negative finite number',
        { field: 'correctedQuantity' },
      );
    }
    correctedQuantity = raw['correctedQuantity'] as number;
  }

  return {
    tenantId: raw['tenantId'],
    reportId: raw['reportId'],
    action: action as CorrectReportAction,
    reason: raw['reason'],
    ...(correctedQuantity === undefined ? {} : { correctedQuantity }),
    idempotencyKey: raw['idempotencyKey'],
    operatorId: raw['operatorId'],
  };
}

function toResponse(correction: CorrectionRecord, status: 'applied' | 'replayed'): CorrectReportResponse {
  return {
    correctionId: correction.correctionId,
    reportId: correction.reportId,
    tenantId: correction.tenantId,
    action: correction.action,
    status,
    correctedQuantity: correction.correctedQuantity,
    reason: correction.reason,
    operatorId: correction.operatorId,
    createdAt: correction.createdAt,
  };
}

function assertTransition(
  report: ProductionReportRecord,
  action: CorrectReportAction,
): void {
  if (action === 'submit' && report.status !== 'draft' && report.status !== 'rejected') {
    throw new CorrectReportError('CONFLICT', `cannot submit report in status ${report.status}`, {
      status: report.status,
    });
  }
  if (action === 'approve' && report.status !== 'submitted') {
    throw new CorrectReportError('CONFLICT', `cannot approve report in status ${report.status}`, {
      status: report.status,
    });
  }
  if (action === 'reject' && report.status !== 'submitted') {
    throw new CorrectReportError('CONFLICT', `cannot reject report in status ${report.status}`, {
      status: report.status,
    });
  }
}

export async function correctReport(
  deps: CorrectReportDeps,
  input: unknown,
): Promise<CorrectReportResponse> {
  const req = validateCorrectReportRequest(input);

  const existing = await deps.correctionRepo.findByIdempotencyKey(
    req.tenantId,
    req.idempotencyKey,
  );
  if (existing !== null) {
    if (
      existing.reportId !== req.reportId ||
      existing.action !== req.action ||
      existing.operatorId !== req.operatorId
    ) {
      throw new CorrectReportError(
        'IDEMPOTENCY_CONFLICT',
        'idempotencyKey reused with different payload',
        { idempotencyKey: req.idempotencyKey },
      );
    }
    return toResponse(existing, 'replayed');
  }

  const report = await deps.reportRepo.findReport(req.tenantId, req.reportId);
  if (report === null) {
    throw new CorrectReportError('NOT_FOUND', 'production report not found', {
      reportId: req.reportId,
    });
  }

  assertTransition(report, req.action);

  const correction: CorrectionRecord = {
    correctionId: deps.newId(),
    reportId: req.reportId,
    tenantId: req.tenantId,
    action: req.action,
    reason: req.reason,
    correctedQuantity: req.correctedQuantity ?? null,
    operatorId: req.operatorId,
    idempotencyKey: req.idempotencyKey,
    createdAt: deps.now().toISOString(),
  };

  const inserted = await deps.correctionRepo.insert(correction);
  await deps.reportRepo.applyCorrection(report, inserted);

  return toResponse(inserted, 'applied');
}

export interface InMemoryStore {
  readonly reports: Map<string, ProductionReportRecord>;
  readonly corrections: Map<string, CorrectionRecord>;
}

export function createInMemoryDeps(store?: InMemoryStore): CorrectReportDeps & {
  store: InMemoryStore;
} {
  const state: InMemoryStore = store ?? { reports: new Map(), corrections: new Map() };

  const reportRepo: ProductionReportRepo = {
    async findReport(tenantId, reportId) {
      const found = state.reports.get(`${tenantId}:${reportId}`);
      return found ?? null;
    },
    async applyCorrection(report, correction) {
      const nextStatus: ProductionReportRecord['status'] =
        correction.action === 'submit'
          ? 'submitted'
          : correction.action === 'approve'
            ? 'approved'
            : 'rejected';
      const updated: ProductionReportRecord = {
        ...report,
        status: nextStatus,
        quantity: correction.correctedQuantity ?? report.quantity,
        version: report.version + 1,
      };
      state.reports.set(`${report.tenantId}:${report.reportId}`, updated);
      return updated;
    },
  };

  const correctionRepo: CorrectionRepo = {
    async findByIdempotencyKey(tenantId, idempotencyKey) {
      for (const record of state.corrections.values()) {
        if (record.tenantId === tenantId && record.idempotencyKey === idempotencyKey) {
          return record;
        }
      }
      return null;
    },
    async insert(correction) {
      state.corrections.set(correction.correctionId, correction);
      return correction;
    },
  };

  return {
    reportRepo,
    correctionRepo,
    now: () => new Date(),
    newId: () => randomUUID(),
    store: state,
  };
}
