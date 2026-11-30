import { randomUUID } from 'node:crypto';

export type ImportRow = {
  rowNo: number;
  demandNo: string;
  title: string;
  quantity: number;
  unit: string;
  dueDate: string;
};

export type ImportPreviewRequest = {
  tenantId: string;
  fileName: string;
  rows: ImportRow[];
  idempotencyKey: string;
};

export type ImportPreviewIssue = {
  rowNo: number;
  field: string;
  code: string;
  message: string;
};

export type ImportPreviewResponse = {
  previewId: string;
  tenantId: string;
  fileName: string;
  totalRows: number;
  validRows: number;
  invalidRows: number;
  issues: ImportPreviewIssue[];
  accepted: ImportRow[];
  idempotentReplay: boolean;
};

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'MISSING_IDEMPOTENCY_KEY'
  | 'EMPTY_ROWS'
  | 'ROW_LIMIT_EXCEEDED';

export type HandlerResult<T> =
  | { ok: true; data: T }
  | { ok: false; code: ErrorCode; message: string };

export interface ImportPreviewRepo {
  findByIdempotencyKey(tenantId: string, idempotencyKey: string): ImportPreviewResponse | undefined;
  save(tenantId: string, idempotencyKey: string, response: ImportPreviewResponse): void;
}

export class InMemoryImportPreviewRepo implements ImportPreviewRepo {
  private readonly store = new Map<string, ImportPreviewResponse>();

  private key(tenantId: string, idempotencyKey: string): string {
    return `${tenantId}::${idempotencyKey}`;
  }

  findByIdempotencyKey(tenantId: string, idempotencyKey: string): ImportPreviewResponse | undefined {
    return this.store.get(this.key(tenantId, idempotencyKey));
  }

  save(tenantId: string, idempotencyKey: string, response: ImportPreviewResponse): void {
    this.store.set(this.key(tenantId, idempotencyKey), response);
  }
}

export const MAX_ROWS = 5000;

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateRequest(input: unknown): HandlerResult<ImportPreviewRequest> {
  if (!isPlainObject(input)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'request body must be an object' };
  }
  if (!isNonEmptyString(input['tenantId'])) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'tenantId is required' };
  }
  if (!isNonEmptyString(input['fileName'])) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'fileName is required' };
  }
  if (!isNonEmptyString(input['idempotencyKey'])) {
    return { ok: false, code: 'MISSING_IDEMPOTENCY_KEY', message: 'idempotencyKey is required' };
  }
  const rawRows = input['rows'];
  if (!Array.isArray(rawRows)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'rows must be an array' };
  }
  if (rawRows.length === 0) {
    return { ok: false, code: 'EMPTY_ROWS', message: 'rows must not be empty' };
  }
  if (rawRows.length > MAX_ROWS) {
    return { ok: false, code: 'ROW_LIMIT_EXCEEDED', message: `rows must not exceed ${MAX_ROWS}` };
  }
  const rows: ImportRow[] = [];
  for (let i = 0; i < rawRows.length; i += 1) {
    const raw = rawRows[i];
    if (!isPlainObject(raw)) {
      return { ok: false, code: 'INVALID_ARGUMENT', message: `rows[${i}] must be an object` };
    }
    const rowNo = typeof raw['rowNo'] === 'number' && Number.isInteger(raw['rowNo']) ? raw['rowNo'] : i + 1;
    rows.push({
      rowNo,
      demandNo: typeof raw['demandNo'] === 'string' ? raw['demandNo'] : '',
      title: typeof raw['title'] === 'string' ? raw['title'] : '',
      quantity: typeof raw['quantity'] === 'number' ? raw['quantity'] : Number.NaN,
      unit: typeof raw['unit'] === 'string' ? raw['unit'] : '',
      dueDate: typeof raw['dueDate'] === 'string' ? raw['dueDate'] : '',
    });
  }
  return {
    ok: true,
    data: {
      tenantId: input['tenantId'],
      fileName: input['fileName'],
      idempotencyKey: input['idempotencyKey'],
      rows,
    },
  };
}

function validateRow(row: ImportRow): ImportPreviewIssue[] {
  const issues: ImportPreviewIssue[] = [];
  if (row.demandNo.trim().length === 0) {
    issues.push({ rowNo: row.rowNo, field: 'demandNo', code: 'REQUIRED', message: 'demandNo is required' });
  }
  if (row.title.trim().length === 0) {
    issues.push({ rowNo: row.rowNo, field: 'title', code: 'REQUIRED', message: 'title is required' });
  }
  if (!Number.isFinite(row.quantity) || row.quantity <= 0) {
    issues.push({ rowNo: row.rowNo, field: 'quantity', code: 'INVALID_NUMBER', message: 'quantity must be a positive number' });
  }
  if (row.unit.trim().length === 0) {
    issues.push({ rowNo: row.rowNo, field: 'unit', code: 'REQUIRED', message: 'unit is required' });
  }
  if (!DATE_RE.test(row.dueDate)) {
    issues.push({ rowNo: row.rowNo, field: 'dueDate', code: 'INVALID_DATE', message: 'dueDate must be YYYY-MM-DD' });
  }
  return issues;
}

export function buildPreview(req: ImportPreviewRequest): ImportPreviewResponse {
  const issues: ImportPreviewIssue[] = [];
  const accepted: ImportRow[] = [];
  const seen = new Set<string>();
  for (const row of req.rows) {
    const rowIssues = validateRow(row);
    if (row.demandNo.trim().length > 0) {
      const key = row.demandNo.trim();
      if (seen.has(key)) {
        rowIssues.push({ rowNo: row.rowNo, field: 'demandNo', code: 'DUPLICATE_IN_FILE', message: `duplicate demandNo ${key}` });
      } else {
        seen.add(key);
      }
    }
    if (rowIssues.length > 0) {
      issues.push(...rowIssues);
    } else {
      accepted.push(row);
    }
  }
  const invalidRowNos = new Set(issues.map((i) => i.rowNo));
  return {
    previewId: randomUUID(),
    tenantId: req.tenantId,
    fileName: req.fileName,
    totalRows: req.rows.length,
    validRows: accepted.length,
    invalidRows: invalidRowNos.size,
    issues,
    accepted,
    idempotentReplay: false,
  };
}

export function createImportPreviewHandler(repo: ImportPreviewRepo) {
  return function handleImportPreview(input: unknown): HandlerResult<ImportPreviewResponse> {
    const validated = validateRequest(input);
    if (!validated.ok) {
      return validated;
    }
    const req = validated.data;
    const existing = repo.findByIdempotencyKey(req.tenantId, req.idempotencyKey);
    if (existing) {
      return { ok: true, data: { ...existing, idempotentReplay: true } };
    }
    const preview = buildPreview(req);
    repo.save(req.tenantId, req.idempotencyKey, preview);
    return { ok: true, data: preview };
  };
}

export const handleImportPreview = createImportPreviewHandler(new InMemoryImportPreviewRepo());
