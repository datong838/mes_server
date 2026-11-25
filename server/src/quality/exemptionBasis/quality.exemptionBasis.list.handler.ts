import { randomUUID } from 'node:crypto';

export const EXEMPTION_BASIS_STATUSES = ['draft', 'active', 'inactive'] as const;
export type ExemptionBasisStatus = (typeof EXEMPTION_BASIS_STATUSES)[number];

export const EXEMPTION_BASIS_TYPES = ['tax', 'regulatory', 'customer', 'internal'] as const;
export type ExemptionBasisType = (typeof EXEMPTION_BASIS_TYPES)[number];

export type ExemptionBasisSortBy = 'code' | 'name' | 'status' | 'createdAt' | 'updatedAt';
export type SortOrder = 'asc' | 'desc';

export interface ExemptionBasisItem {
  id: string;
  code: string;
  name: string;
  basisType: ExemptionBasisType;
  category: string;
  description: string;
  status: ExemptionBasisStatus;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface ListExemptionBasisQuery {
  page?: number;
  pageSize?: number;
  keyword?: string;
  status?: ExemptionBasisStatus;
  basisType?: ExemptionBasisType;
  category?: string;
  sortBy?: ExemptionBasisSortBy;
  sortOrder?: SortOrder;
  requestId?: string;
  idempotencyKey?: string;
}

export interface ListSuccessResponse {
  ok: true;
  resultKind: 'list';
  receiptId: string;
  requestId: string;
  idempotencyKey?: string;
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
  items: ExemptionBasisItem[];
}

export interface ListErrorDetail {
  code: string;
  message: string;
  details?: Record<string, unknown>;
}

export interface ListErrorResponse {
  ok: false;
  error: ListErrorDetail;
}

export type ListResponse = ListSuccessResponse | ListErrorResponse;

interface NormalizedListQuery {
  page: number;
  pageSize: number;
  keyword?: string;
  status?: ExemptionBasisStatus;
  basisType?: ExemptionBasisType;
  category?: string;
  sortBy: ExemptionBasisSortBy;
  sortOrder: SortOrder;
  requestId?: string;
  idempotencyKey?: string;
}

type ParseResult =
  | { ok: true; value: NormalizedListQuery }
  | { ok: false; response: ListErrorResponse };

type ReadStringResult =
  | { ok: true; value?: string }
  | { ok: false; response: ListErrorResponse };

const DEFAULT_PAGE = 1;
const DEFAULT_PAGE_SIZE = 20;
const MAX_PAGE_SIZE = 100;
const DEFAULT_SORT_BY: ExemptionBasisSortBy = 'updatedAt';
const DEFAULT_SORT_ORDER: SortOrder = 'desc';
const MAX_URL_FRIENDLY_LENGTH = 128;

const EXEMPTION_BASIS_ITEMS: readonly ExemptionBasisItem[] = [
  {
    id: 'eb-001',
    code: 'EB-TAX-001',
    name: 'Small-scale VAT exemption',
    basisType: 'tax',
    category: 'VAT',
    description: 'Exemption for small-scale taxpayers below the statutory VAT threshold.',
    status: 'active',
    version: 1,
    createdAt: '2025-01-05T08:00:00.000Z',
    updatedAt: '2025-02-10T09:15:00.000Z',
  },
  {
    id: 'eb-002',
    code: 'EB-TAX-002',
    name: 'Export goods VAT refund basis',
    basisType: 'tax',
    category: 'VAT',
    description: 'Basis for VAT refund on exported goods under customs declaration.',
    status: 'active',
    version: 2,
    createdAt: '2025-01-12T03:30:00.000Z',
    updatedAt: '2025-03-01T11:45:00.000Z',
  },
  {
    id: 'eb-003',
    code: 'EB-REG-001',
    name: 'Environmental regulatory exemption',
    basisType: 'regulatory',
    category: 'Environment',
    description: 'Regulatory exemption for qualifying low-emission production lines.',
    status: 'draft',
    version: 1,
    createdAt: '2025-02-02T06:20:00.000Z',
    updatedAt: '2025-02-20T02:10:00.000Z',
  },
  {
    id: 'eb-004',
    code: 'EB-CUST-001',
    name: 'Customer-specific inspection waiver',
    basisType: 'customer',
    category: 'Inspection',
    description: 'Inspection waiver agreed with a strategic customer under quality agreement.',
    status: 'active',
    version: 3,
    createdAt: '2024-11-18T09:00:00.000Z',
    updatedAt: '2025-01-28T07:05:00.000Z',
  },
  {
    id: 'eb-005',
    code: 'EB-INT-001',
    name: 'Internal engineering trial exemption',
    basisType: 'internal',
    category: 'Engineering',
    description: 'Internal exemption used for engineering trials before mass production release.',
    status: 'inactive',
    version: 4,
    createdAt: '2024-09-09T01:15:00.000Z',
    updatedAt: '2024-12-12T10:40:00.000Z',
  },
  {
    id: 'eb-006',
    code: 'EB-REG-002',
    name: 'Safety certification transition exemption',
    basisType: 'regulatory',
    category: 'Safety',
    description: 'Time-boxed exemption while safety certification is being renewed.',
    status: 'draft',
    version: 1,
    createdAt: '2025-03-04T04:00:00.000Z',
    updatedAt: '2025-03-06T05:25:00.000Z',
  },
];

const idempotencyCache = new Map<string, { fingerprint: string; response: ListSuccessResponse }>();

export async function handler(req: unknown): Promise<ListResponse> {
  const parsed = parseListRequest(req);
  if (!parsed.ok) {
    return parsed.response;
  }

  const query = parsed.value;
  const fingerprint = fingerprintOf(query);

  if (query.idempotencyKey !== undefined) {
    const cached = idempotencyCache.get(query.idempotencyKey);
    if (cached !== undefined) {
      if (cached.fingerprint !== fingerprint) {
        return errorResponse(
          'IDEMPOTENCY_KEY_REUSED',
          'idempotencyKey has already been used with different list parameters',
          { idempotencyKey: query.idempotencyKey },
        );
      }
      return cached.response;
    }
  }

  const { total, items } = queryItems(query);
  const totalPages = total === 0 ? 0 : Math.ceil(total / query.pageSize);

  const response: ListSuccessResponse = {
    ok: true,
    resultKind: 'list',
    receiptId: randomUUID(),
    requestId: query.requestId ?? `req_${randomUUID()}`,
    total,
    page: query.page,
    pageSize: query.pageSize,
    totalPages,
    items,
  };

  if (query.idempotencyKey !== undefined) {
    response.idempotencyKey = query.idempotencyKey;
    idempotencyCache.set(query.idempotencyKey, { fingerprint, response });
  }

  return response;
}

function parseListRequest(input: unknown): ParseResult {
  if (!isRecord(input)) {
    return invalid('request', 'request must be a JSON object');
  }

  let page = DEFAULT_PAGE;
  if (input.page !== undefined) {
    if (typeof input.page !== 'number' || !Number.isInteger(input.page)) {
      return invalid('page', 'page must be an integer');
    }
    if (input.page < 1) {
      return invalid('page', 'page must be greater than or equal to 1');
    }
    page = input.page;
  }

  let pageSize = DEFAULT_PAGE_SIZE;
  if (input.pageSize !== undefined) {
    if (typeof input.pageSize !== 'number' || !Number.isInteger(input.pageSize)) {
      return invalid('pageSize', 'pageSize must be an integer');
    }
    if (input.pageSize < 1 || input.pageSize > MAX_PAGE_SIZE) {
      return invalid('pageSize', `pageSize must be between 1 and ${MAX_PAGE_SIZE}`);
    }
    pageSize = input.pageSize;
  }

  let status: ExemptionBasisStatus | undefined;
  if (input.status !== undefined) {
    if (typeof input.status !== 'string' || !isExemptionBasisStatus(input.status)) {
      return invalid('status', `status must be one of: ${EXEMPTION_BASIS_STATUSES.join(', ')}`);
    }
    status = input.status;
  }

  let basisType: ExemptionBasisType | undefined;
  if (input.basisType !== undefined) {
    if (typeof input.basisType !== 'string' || !isExemptionBasisType(input.basisType)) {
      return invalid('basisType', `basisType must be one of: ${EXEMPTION_BASIS_TYPES.join(', ')}`);
    }
    basisType = input.basisType;
  }

  let sortBy = DEFAULT_SORT_BY;
  if (input.sortBy !== undefined) {
    if (typeof input.sortBy !== 'string' || !isExemptionBasisSortBy(input.sortBy)) {
      return invalid('sortBy', 'sortBy must be one of: code, name, status, createdAt, updatedAt');
    }
    sortBy = input.sortBy;
  }

  let sortOrder = DEFAULT_SORT_ORDER;
  if (input.sortOrder !== undefined) {
    if (input.sortOrder !== 'asc' && input.sortOrder !== 'desc') {
      return invalid('sortOrder', 'sortOrder must be asc or desc');
    }
    sortOrder = input.sortOrder;
  }

  const keywordResult = readOptionalString(input.keyword, 'keyword', 100);
  if (!keywordResult.ok) {
    return { ok: false, response: keywordResult.response };
  }

  const categoryResult = readOptionalString(input.category, 'category', 64);
  if (!categoryResult.ok) {
    return { ok: false, response: categoryResult.response };
  }

  const requestIdResult = readOptionalKey(input.requestId, 'requestId');
  if (!requestIdResult.ok) {
    return { ok: false, response: requestIdResult.response };
  }

  const idempotencyKeyResult = readOptionalKey(input.idempotencyKey, 'idempotencyKey');
  if (!idempotencyKeyResult.ok) {
    return { ok: false, response: idempotencyKeyResult.response };
  }

  const query: NormalizedListQuery = {
    page,
    pageSize,
    sortBy,
    sortOrder,
  };

  if (keywordResult.value !== undefined) {
    query.keyword = keywordResult.value;
  }
  if (status !== undefined) {
    query.status = status;
  }
  if (basisType !== undefined) {
    query.basisType = basisType;
  }
  if (categoryResult.value !== undefined) {
    query.category = categoryResult.value;
  }
  if (requestIdResult.value !== undefined) {
    query.requestId = requestIdResult.value;
  }
  if (idempotencyKeyResult.value !== undefined) {
    query.idempotencyKey = idempotencyKeyResult.value;
  }

  return { ok: true, value: query };
}

function queryItems(query: NormalizedListQuery): { total: number; items: ExemptionBasisItem[] } {
  const keyword = query.keyword?.toLowerCase();

  const filtered = EXEMPTION_BASIS_ITEMS.filter((item) => {
    if (query.status !== undefined && item.status !== query.status) {
      return false;
    }
    if (query.basisType !== undefined && item.basisType !== query.basisType) {
      return false;
    }
    if (query.category !== undefined && item.category.toLowerCase() !== query.category.toLowerCase()) {
      return false;
    }
    if (keyword !== undefined) {
      const haystack = `${item.code} ${item.name} ${item.description} ${item.category}`.toLowerCase();
      if (!haystack.includes(keyword)) {
        return false;
      }
    }
    return true;
  });

  const sorted = [...filtered].sort((left, right) =>
    compareItems(left, right, query.sortBy, query.sortOrder),
  );

  const start = (query.page - 1) * query.pageSize;
  const items = sorted.slice(start, start + query.pageSize).map((item) => ({ ...item }));

  return { total: sorted.length, items };
}

function compareItems(
  left: ExemptionBasisItem,
  right: ExemptionBasisItem,
  sortBy: ExemptionBasisSortBy,
  sortOrder: SortOrder,
): number {
  const direction = sortOrder === 'asc' ? 1 : -1;
  const leftValue = left[sortBy];
  const rightValue = right[sortBy];

  if (typeof leftValue === 'number' && typeof rightValue === 'number') {
    return (leftValue - rightValue) * direction;
  }

  return String(leftValue).localeCompare(String(rightValue)) * direction;
}

function fingerprintOf(query: NormalizedListQuery): string {
  return JSON.stringify({
    page: query.page,
    pageSize: query.pageSize,
    keyword: query.keyword ?? null,
    status: query.status ?? null,
    basisType: query.basisType ?? null,
    category: query.category ?? null,
    sortBy: query.sortBy,
    sortOrder: query.sortOrder,
  });
}

function errorResponse(
  code: string,
  message: string,
  details?: Record<string, unknown>,
): ListErrorResponse {
  const error: ListErrorDetail = { code, message };
  if (details !== undefined) {
    error.details = details;
  }
  return { ok: false, error };
}

function invalid(field: string, message: string): ParseResult {
  return { ok: false, response: errorResponse('INVALID_ARGUMENT', message, { field }) };
}

function readOptionalString(value: unknown, field: string, maxLength: number): ReadStringResult {
  if (value === undefined) {
    return { ok: true };
  }
  if (typeof value !== 'string') {
    return {
      ok: false,
      response: errorResponse('INVALID_ARGUMENT', `${field} must be a string`, { field }),
    };
  }

  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return { ok: true };
  }
  if (trimmed.length > maxLength) {
    return {
      ok: false,
      response: errorResponse(
        'INVALID_ARGUMENT',
        `${field} must be at most ${maxLength} characters`,
        { field, maxLength },
      ),
    };
  }

  return { ok: true, value: trimmed };
}

function readOptionalKey(value: unknown, field: string): ReadStringResult {
  if (value === undefined) {
  return { ok: true };
  }
  if (typeof value !== 'string') {
    return {
      ok: false,
      response: errorResponse('INVALID_ARGUMENT', `${field} must be a string`, { field }),
    };
  }

  const trimmed = value.trim();
  if (trimmed.length < 1 || trimmed.length > MAX_URL_FRIENDLY_LENGTH) {
    return {
      ok: false,
      response: errorResponse(
        'INVALID_ARGUMENT',
        `${field} must be between 1 and ${MAX_URL_FRIENDLY_LENGTH} characters`,
        { field },
      ),
    };
  }

  return { ok: true, value: trimmed };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isExemptionBasisStatus(value: string): value is ExemptionBasisStatus {
  return (EXEMPTION_BASIS_STATUSES as readonly string[]).includes(value);
}

function isExemptionBasisType(value: string): value is ExemptionBasisType {
  return (EXEMPTION_BASIS_TYPES as readonly string[]).includes(value);
}

function isExemptionBasisSortBy(value: string): value is ExemptionBasisSortBy {
  return ['code', 'name', 'status', 'createdAt', 'updatedAt'].includes(value);
}

export default handler;
