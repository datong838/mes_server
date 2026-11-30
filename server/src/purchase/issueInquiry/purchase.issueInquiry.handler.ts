import { createHash } from 'node:crypto';

export type IssueInquiryStatus = 'OPEN' | 'CLOSED';

export interface IssueInquiryInput {
  tenantId: string;
  inquiryNo: string;
  supplierId: string;
  materialCode: string;
  quantity: number;
  requestedBy: string;
  remark?: string;
}

export interface IssueInquiryRecord {
  id: string;
  tenantId: string;
  inquiryNo: string;
  supplierId: string;
  materialCode: string;
  quantity: number;
  requestedBy: string;
  remark: string | null;
  status: IssueInquiryStatus;
  createdAt: string;
}

export interface IssueInquiryResult {
  code: 'OK' | 'CREATED';
  record: IssueInquiryRecord;
  idempotent: boolean;
}

export type IssueInquiryErrorCode =
  | 'INVALID_ARGUMENT'
  | 'DUPLICATE_INQUIRY'
  | 'INTERNAL_ERROR';

export class IssueInquiryError extends Error {
  readonly code: IssueInquiryErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(code: IssueInquiryErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'IssueInquiryError';
    this.code = code;
    this.details = details;
  }
}

export interface IssueInquiryRepo {
  findByInquiryNo(tenantId: string, inquiryNo: string): Promise<IssueInquiryRecord | null>;
  insert(record: IssueInquiryRecord): Promise<IssueInquiryRecord>;
}

export class InMemoryIssueInquiryRepo implements IssueInquiryRepo {
  private readonly store = new Map<string, IssueInquiryRecord>();

  private key(tenantId: string, inquiryNo: string): string {
    return `${tenantId}::${inquiryNo}`;
  }

  async findByInquiryNo(tenantId: string, inquiryNo: string): Promise<IssueInquiryRecord | null> {
    return this.store.get(this.key(tenantId, inquiryNo)) ?? null;
  }

  async insert(record: IssueInquiryRecord): Promise<IssueInquiryRecord> {
    const k = this.key(record.tenantId, record.inquiryNo);
    if (this.store.has(k)) {
      throw new IssueInquiryError('DUPLICATE_INQUIRY', 'inquiry already exists', {
        tenantId: record.tenantId,
        inquiryNo: record.inquiryNo,
      });
    }
    this.store.set(k, record);
    return record;
  }
}

const INQUIRY_NO_PATTERN = /^[A-Z0-9][A-Z0-9_-]{2,63}$/;
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const MATERIAL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

export function validateIssueInquiryInput(raw: unknown): IssueInquiryInput {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new IssueInquiryError('INVALID_ARGUMENT', 'payload must be an object');
  }
  const obj = raw as Record<string, unknown>;

  const requireString = (field: string, pattern: RegExp): string => {
    const v = obj[field];
    if (typeof v !== 'string' || v.trim().length === 0) {
      throw new IssueInquiryError('INVALID_ARGUMENT', `${field} is required`, { field });
    }
    const trimmed = v.trim();
    if (!pattern.test(trimmed)) {
      throw new IssueInquiryError('INVALID_ARGUMENT', `${field} has invalid format`, { field });
    }
    return trimmed;
  };

  const tenantId = requireString('tenantId', ID_PATTERN);
  const inquiryNo = requireString('inquiryNo', INQUIRY_NO_PATTERN);
  const supplierId = requireString('supplierId', ID_PATTERN);
  const materialCode = requireString('materialCode', MATERIAL_PATTERN);
  const requestedBy = requireString('requestedBy', ID_PATTERN);

  const qtyRaw = obj['quantity'];
  if (typeof qtyRaw !== 'number' || !Number.isFinite(qtyRaw) || qtyRaw <= 0) {
    throw new IssueInquiryError('INVALID_ARGUMENT', 'quantity must be a positive number', {
      field: 'quantity',
    });
  }
  if (!Number.isInteger(qtyRaw)) {
    throw new IssueInquiryError('INVALID_ARGUMENT', 'quantity must be an integer', {
      field: 'quantity',
    });
  }

  let remark: string | undefined;
  if (obj['remark'] !== undefined && obj['remark'] !== null) {
    if (typeof obj['remark'] !== 'string') {
      throw new IssueInquiryError('INVALID_ARGUMENT', 'remark must be a string', { field: 'remark' });
    }
    if (obj['remark'].length > 500) {
      throw new IssueInquiryError('INVALID_ARGUMENT', 'remark too long', { field: 'remark' });
    }
    remark = obj['remark'];
  }

  return { tenantId, inquiryNo, supplierId, materialCode, quantity: qtyRaw, requestedBy, remark };
}

function buildRecordId(tenantId: string, inquiryNo: string): string {
  const digest = createHash('sha256').update(`${tenantId}::${inquiryNo}`).digest('hex');
  return `inq_${digest.slice(0, 24)}`;
}

export class IssueInquiryService {
  constructor(
    private readonly repo: IssueInquiryRepo,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async issueInquiry(raw: unknown): Promise<IssueInquiryResult> {
    const input = validateIssueInquiryInput(raw);

    const existing = await this.repo.findByInquiryNo(input.tenantId, input.inquiryNo);
    if (existing) {
      return { code: 'OK', record: existing, idempotent: true };
    }

    const record: IssueInquiryRecord = {
      id: buildRecordId(input.tenantId, input.inquiryNo),
      tenantId: input.tenantId,
      inquiryNo: input.inquiryNo,
      supplierId: input.supplierId,
      materialCode: input.materialCode,
      quantity: input.quantity,
      requestedBy: input.requestedBy,
      remark: input.remark ?? null,
      status: 'OPEN',
      createdAt: this.now().toISOString(),
    };

    try {
      const saved = await this.repo.insert(record);
      return { code: 'CREATED', record: saved, idempotent: false };
    } catch (err) {
      if (err instanceof IssueInquiryError && err.code === 'DUPLICATE_INQUIRY') {
        const raced = await this.repo.findByInquiryNo(input.tenantId, input.inquiryNo);
        if (raced) {
          return { code: 'OK', record: raced, idempotent: true };
        }
      }
      throw err;
    }
  }
}

export interface HandlerResponse {
  status: number;
  body: Record<string, unknown>;
}

export class PurchaseIssueInquiryHandler {
  constructor(private readonly service: IssueInquiryService) {}

  async handle(raw: unknown): Promise<HandlerResponse> {
    try {
      const result = await this.service.issueInquiry(raw);
      return {
        status: result.code === 'CREATED' ? 201 : 200,
        body: {
          code: result.code,
          idempotent: result.idempotent,
          data: result.record,
        },
      };
    } catch (err) {
      if (err instanceof IssueInquiryError) {
        const status = err.code === 'INVALID_ARGUMENT' ? 400 : err.code === 'DUPLICATE_INQUIRY' ? 409 : 500;
        return {
          status,
          body: { code: err.code, message: err.message, details: err.details ?? null },
        };
      }
      return {
        status: 500,
        body: { code: 'INTERNAL_ERROR', message: 'unexpected error' },
      };
    }
  }
}

export function createPurchaseIssueInquiryHandler(
  repo: IssueInquiryRepo = new InMemoryIssueInquiryRepo(),
): PurchaseIssueInquiryHandler {
  return new PurchaseIssueInquiryHandler(new IssueInquiryService(repo));
}
