/**
 * quality.exemptionBasis.reversals.list
 *
 * 读路径：必须带 tenant + 锚定位（exemptionBasisId）+ 业务日期区间。
 * 分层：handler（入参校验 + 编排） / service（业务过滤分页） / repo（内存数据访问）。
 */

export type ResultKind = 'ok' | 'invalid_argument' | 'not_found' | 'forbidden';

export interface ReversalsListRequest {
  tenantId: string;
  exemptionBasisId: string;
  businessDateFrom: string; // ISO date (YYYY-MM-DD)
  businessDateTo: string; // ISO date (YYYY-MM-DD)
  cursor?: string | null;
  pageSize?: number | null;
  idempotencyKey?: string | null;
}

export interface ReversalRecord {
  reversalId: string;
  exemptionBasisId: string;
  tenantId: string;
  businessDate: string;
  reason: string;
  amount: number;
  createdAt: string;
}

export interface ReversalsListResponse {
  resultKind: ResultKind;
  receiptId: string;
  idempotencyKey: string | null;
  items: ReversalRecord[];
  nextCursor: string | null;
  total: number;
  errorCode?: string;
  errorMessage?: string;
}

/* ------------------------------------------------------------------ */
/* repo：内存数据访问（按 tenant + exemptionBasisId + 业务日期锚定）      */
/* ------------------------------------------------------------------ */

const store: ReversalRecord[] = [];

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DEFAULT_PAGE_SIZE = 20;
const MAX_PAGE_SIZE = 200;

function isValidIsoDate(value: string): boolean {
  if (!ISO_DATE_RE.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime())) return false;
  return parsed.toISOString().slice(0, 10) === value;
}

function compareRecords(a: ReversalRecord, b: ReversalRecord): number {
  if (a.businessDate !== b.businessDate) {
    return a.businessDate < b.businessDate ? -1 : 1;
  }
  if (a.createdAt !== b.createdAt) {
    return a.createdAt < b.createdAt ? -1 : 1;
  }
  if (a.reversalId !== b.reversalId) {
    return a.reversalId < b.reversalId ? -1 : 1;
  }
  return 0;
}

interface RepoQuery {
  tenantId: string;
  exemptionBasisId: string;
  businessDateFrom: string;
  businessDateTo: string;
}

function repoFindByAnchor(query: RepoQuery): ReversalRecord[] {
  return store
    .filter(
      (r) =>
        r.tenantId === query.tenantId &&
        r.exemptionBasisId === query.exemptionBasisId &&
        r.businessDate >= query.businessDateFrom &&
        r.businessDate <= query.businessDateTo,
    )
    .slice()
    .sort(compareRecords);
}

/* ------------------------------------------------------------------ */
/* service：业务过滤 + 游标分页                                          */
/* ------------------------------------------------------------------ */

interface CursorPayload {
  businessDate: string;
  createdAt: string;
  reversalId: string;
}

function encodeCursor(record: ReversalRecord): string {
  const payload: CursorPayload = {
    businessDate: record.businessDate,
    createdAt: record.createdAt,
    reversalId: record.reversalId,
  };
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

function decodeCursor(cursor: string): CursorPayload | null {
  try {
    const raw = Buffer.from(cursor, 'base64url').toString('utf8');
    const parsed: unknown = JSON.parse(raw);
    if (parsed == null || typeof parsed !== 'object') return null;
    const obj = parsed as Record<string, unknown>;
    const businessDate = obj['businessDate'];
    const createdAt = obj['createdAt'];
    const reversalId = obj['reversalId'];
    if (typeof businessDate !== 'string') return null;
    if (typeof createdAt !== 'string') return null;
    if (typeof reversalId !== 'string') return null;
    return { businessDate, createdAt, reversalId };
  } catch {
    return null;
  }
}

function isAfterCursor(record: ReversalRecord, cursor: CursorPayload): boolean {
  return compareRecords(record, {
    reversalId: cursor.reversalId,
    exemptionBasisId: record.exemptionBasisId,
    tenantId: record.tenantId,
    businessDate: cursor.businessDate,
    reason: '',
    amount: 0,
    createdAt: cursor.createdAt,
  }) > 0;
}

interface ServiceResult {
  items: ReversalRecord[];
  nextCursor: string | null;
  total: number;
}

function serviceList(
  query: RepoQuery,
  cursor: CursorPayload | null,
  pageSize: number,
): ServiceResult {
  const all = repoFindByAnchor(query);
  const total = all.length;
  const filtered = cursor === null ? all : all.filter((r) => isAfterCursor(r, cursor));
  const page = filtered.slice(0, pageSize);
  const hasMore = filtered.length > page.length;
  const last = page.length > 0 ? page[page.length - 1] : undefined;
  const nextCursor = hasMore && last !== undefined ? encodeCursor(last) : null;
  return { items: page, nextCursor, total };
}

/* ------------------------------------------------------------------ */
/* handler：入参校验 + 编排                                             */
/* ------------------------------------------------------------------ */

let receiptSeq = 0;

function nextReceiptId(): string {
  receiptSeq += 1;
  return `rcpt-reversals-list-${Date.now().toString(36)}-${receiptSeq.toString(36)}`;
}

function fail(
  resultKind: ResultKind,
  errorCode: string,
  errorMessage: string,
  idempotencyKey: string | null,
): ReversalsListResponse {
  return {
    resultKind,
    receiptId: nextReceiptId(),
    idempotencyKey,
    items: [],
    nextCursor: null,
    total: 0,
    errorCode,
    errorMessage,
  };
}

interface ValidatedInput {
  tenantId: string;
  exemptionBasisId: string;
  businessDateFrom: string;
  businessDateTo: string;
  cursor: CursorPayload | null;
  pageSize: number;
  idempotencyKey: string | null;
}

function validate(req: ReversalsListRequest): ValidatedInput | ReversalsListResponse {
  const idempotencyKey =
    typeof req.idempotencyKey === 'string' && req.idempotencyKey.length > 0
      ? req.idempotencyKey
      : null;

  if (req == null || typeof req !== 'object') {
    return fail('invalid_argument', 'INVALID_ARGUMENT', 'request body is required', null);
  }

  const tenantId = req.tenantId;
  if (typeof tenantId !== 'string' || tenantId.trim().length === 0) {
    return fail('invalid_argument', 'INVALID_TENANT', 'tenantId is required', idempotencyKey);
  }

  const exemptionBasisId = req.exemptionBasisId;
  if (typeof exemptionBasisId !== 'string' || exemptionBasisId.trim().length === 0) {
    return fail(
      'invalid_argument',
      'INVALID_EXEMPTION_BASIS_ID',
      'exemptionBasisId is required',
      idempotencyKey,
    );
  }

  const businessDateFrom = req.businessDateFrom;
  if (typeof businessDateFrom !== 'string' || !isValidIsoDate(businessDateFrom)) {
    return fail(
      'invalid_argument',
      'INVALID_BUSINESS_DATE_FROM',
      'businessDateFrom must be an ISO date (YYYY-MM-DD)',
      idempotencyKey,
    );
  }

  const businessDateTo = req.businessDateTo;
  if (typeof businessDateTo !== 'string' || !isValidIsoDate(businessDateTo)) {
    return fail(
      'invalid_argument',
      'INVALID_BUSINESS_DATE_TO',
      'businessDateTo must be an ISO date (YYYY-MM-DD)',
      idempotencyKey,
    );
  }

  if (businessDateFrom > businessDateTo) {
    return fail(
      'invalid_argument',
      'INVALID_DATE_RANGE',
      'businessDateFrom must be <= businessDateTo',
      idempotencyKey,
    );
  }

  let pageSize = DEFAULT_PAGE_SIZE;
  if (req.pageSize != null) {
    if (typeof req.pageSize !== 'number' || !Number.isInteger(req.pageSize) || req.pageSize <= 0) {
      return fail(
        'invalid_argument',
        'INVALID_PAGE_SIZE',
        'pageSize must be a positive integer',
        idempotencyKey,
      );
    }
    pageSize = Math.min(req.pageSize, MAX_PAGE_SIZE);
  }

  let cursor: CursorPayload | null = null;
  if (req.cursor != null) {
    if (typeof req.cursor !== 'string' || req.cursor.length === 0) {
      return fail('invalid_argument', 'INVALID_CURSOR', 'cursor must be a non-empty string', idempotencyKey);
    }
    cursor = decodeCursor(req.cursor);
    if (cursor === null) {
      return fail('invalid_argument', 'INVALID_CURSOR', 'cursor is malformed', idempotencyKey);
    }
  }

  return {
    tenantId,
    exemptionBasisId,
    businessDateFrom,
    businessDateTo,
    cursor,
    pageSize,
    idempotencyKey,
  };
}

function isValidationFailure(v: ValidatedInput | ReversalsListResponse): v is ReversalsListResponse {
  return (v as { resultKind?: unknown }).resultKind !== undefined;
}

export function handler(req: ReversalsListRequest): ReversalsListResponse {
  const validated = validate(req);
  if (isValidationFailure(validated)) {
    return validated;
  }

  const result = serviceList(
    {
      tenantId: validated.tenantId,
      exemptionBasisId: validated.exemptionBasisId,
      businessDateFrom: validated.businessDateFrom,
      businessDateTo: validated.businessDateTo,
    },
    validated.cursor,
    validated.pageSize,
  );

  return {
    resultKind: 'ok',
    receiptId: nextReceiptId(),
    idempotencyKey: validated.idempotencyKey,
    items: result.items,
    nextCursor: result.nextCursor,
    total: result.total,
  };
}

/* ------------------------------------------------------------------ */
/* 测试辅助                                                             */
/* ------------------------------------------------------------------ */

export function __seedReversals(records: ReversalRecord[]): void {
  for (const record of records) {
    store.push({ ...record });
  }
}

export function __resetReversals(): void {
  store.length = 0;
}

export default handler;
