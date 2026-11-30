import { randomUUID } from 'node:crypto';

export interface MembersListRequest {
  tenantId: string;
  basisId: string;
  /** 业务日期锚点，ISO 日期 YYYY-MM-DD */
  bizDate: string;
  /** 分页游标（可选，不透明字符串） */
  cursor?: string | null;
  /** 每页条数，默认 20，最大 200 */
  pageSize?: number | null;
}

export interface ExemptionBasisMember {
  memberId: string;
  tenantId: string;
  basisId: string;
  bizDate: string;
  memberCode: string;
  memberName: string;
  role: 'OWNER' | 'APPROVER' | 'VIEWER';
  active: boolean;
  updatedAt: string;
}

export interface MembersListResponse {
  resultKind: 'OK';
  tenantId: string;
  basisId: string;
  bizDate: string;
  items: ExemptionBasisMember[];
  nextCursor: string | null;
  total: number;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'INTERNAL';

export interface HandlerError {
  resultKind: 'ERROR';
  code: ErrorCode;
  message: string;
}

export type HandlerResult = MembersListResponse | HandlerError;

export interface MembersRepo {
  listByAnchor(params: {
    tenantId: string;
    basisId: string;
    bizDate: string;
    offset: number;
    limit: number;
  }): Promise<{ rows: ExemptionBasisMember[]; total: number }>;
  basisExists(params: { tenantId: string; basisId: string; bizDate: string }): Promise<boolean>;
}

const DEFAULT_PAGE_SIZE = 20;
const MAX_PAGE_SIZE = 200;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function isValidIsoDate(v: string): boolean {
  if (!ISO_DATE_RE.test(v)) return false;
  const d = new Date(`${v}T00:00:00.000Z`);
  if (Number.isNaN(d.getTime())) return false;
  return d.toISOString().slice(0, 10) === v;
}

function makeError(code: ErrorCode, message: string): HandlerError {
  return { resultKind: 'ERROR', code, message };
}

function isHandlerError(v: unknown): v is HandlerError {
  return (
    typeof v === 'object' &&
    v !== null &&
    (v as { resultKind?: unknown }).resultKind === 'ERROR'
  );
}

export function validateRequest(req: unknown): MembersListRequest | HandlerError {
  if (req == null || typeof req !== 'object') {
    return makeError('INVALID_ARGUMENT', 'request body must be an object');
  }
  const raw = req as Record<string, unknown>;

  if (!isNonEmptyString(raw.tenantId)) {
    return makeError('INVALID_ARGUMENT', 'tenantId is required');
  }
  if (!isNonEmptyString(raw.basisId)) {
    return makeError('INVALID_ARGUMENT', 'basisId is required');
  }
  if (!isNonEmptyString(raw.bizDate) || !isValidIsoDate(raw.bizDate)) {
    return makeError('INVALID_ARGUMENT', 'bizDate must be an ISO date YYYY-MM-DD');
  }

  let cursor: string | null = null;
  if (raw.cursor != null) {
    if (typeof raw.cursor !== 'string') {
      return makeError('INVALID_ARGUMENT', 'cursor must be a string');
    }
    cursor = raw.cursor.length > 0 ? raw.cursor : null;
  }

  let pageSize: number = DEFAULT_PAGE_SIZE;
  if (raw.pageSize != null) {
    if (typeof raw.pageSize !== 'number' || !Number.isInteger(raw.pageSize)) {
      return makeError('INVALID_ARGUMENT', 'pageSize must be an integer');
    }
    if (raw.pageSize < 1 || raw.pageSize > MAX_PAGE_SIZE) {
      return makeError('INVALID_ARGUMENT', `pageSize must be between 1 and ${MAX_PAGE_SIZE}`);
    }
    pageSize = raw.pageSize;
  }

  return {
    tenantId: raw.tenantId,
    basisId: raw.basisId,
    bizDate: raw.bizDate,
    cursor,
    pageSize,
  };
}

export function createInMemoryMembersRepo(seed: ExemptionBasisMember[]): MembersRepo {
  const rows: ExemptionBasisMember[] = seed.map((m) => ({ ...m }));

  return {
    async listByAnchor(params) {
      const filtered = rows
        .filter(
          (m) =>
            m.tenantId === params.tenantId &&
            m.basisId === params.basisId &&
            m.bizDate === params.bizDate,
        )
        .sort((a, b) => (a.memberId < b.memberId ? -1 : a.memberId > b.memberId ? 1 : 0));
      const total = filtered.length;
      const page = filtered.slice(params.offset, params.offset + params.limit);
      return { rows: page.map((m) => ({ ...m })), total };
    },
    async basisExists(params) {
      return rows.some(
        (m) =>
          m.tenantId === params.tenantId &&
          m.basisId === params.basisId &&
          m.bizDate === params.bizDate,
      );
    },
  };
}

export function idempotencyKeyOf(req: MembersListRequest): string {
  const cursor = req.cursor ?? '';
  const pageSize = req.pageSize ?? DEFAULT_PAGE_SIZE;
  return `quality.exemptionBasis.members.list:${req.tenantId}:${req.basisId}:${req.bizDate}:${cursor}:${pageSize}`;
}

function encodeCursor(offset: number): string {
  return Buffer.from(`o:${offset}`, 'utf8').toString('base64url');
}

function decodeCursor(cursor: string | null | undefined): number | null {
  if (cursor == null || cursor.length === 0) return 0;
  try {
    const decoded = Buffer.from(cursor, 'base64url').toString('utf8');
    if (!decoded.startsWith('o:')) return null;
    const n = Number.parseInt(decoded.slice(2), 10);
    if (!Number.isInteger(n) || n < 0) return null;
    return n;
  } catch {
    return null;
  }
}

export interface HandlerDeps {
  repo: MembersRepo;
  /** 可选 id 生成器，默认 randomUUID */
  newId?: () => string;
}

export function createHandler(deps: HandlerDeps) {
  const newId: () => string = deps.newId ?? randomUUID;

  return async function membersListHandler(req: unknown): Promise<HandlerResult> {
    const validated = validateRequest(req);
    if (isHandlerError(validated)) {
      return validated;
    }

    const offset = decodeCursor(validated.cursor);
    if (offset === null) {
      return makeError('INVALID_ARGUMENT', 'cursor is malformed');
    }

    const pageSize = validated.pageSize ?? DEFAULT_PAGE_SIZE;

    try {
      const exists = await deps.repo.basisExists({
        tenantId: validated.tenantId,
        basisId: validated.basisId,
        bizDate: validated.bizDate,
      });
      if (!exists) {
        return makeError('NOT_FOUND', 'exemption basis not found for tenant/basis/bizDate anchor');
      }

      const { rows, total } = await deps.repo.listByAnchor({
        tenantId: validated.tenantId,
        basisId: validated.basisId,
        bizDate: validated.bizDate,
        offset,
        limit: pageSize,
      });

      const nextOffset = offset + rows.length;
      const nextCursor = nextOffset < total ? encodeCursor(nextOffset) : null;

      return {
        resultKind: 'OK',
        tenantId: validated.tenantId,
        basisId: validated.basisId,
        bizDate: validated.bizDate,
        items: rows,
        nextCursor,
        total,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'unexpected error';
      return makeError('INTERNAL', `failed to list members: ${message}`);
    }
  };
}

export type MembersListHandler = ReturnType<typeof createHandler>;
