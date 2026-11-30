import type { IncomingMessage, ServerResponse } from 'node:http';

/**
 * customerConfirmation.package.get
 *
 * Read path for a customer confirmation package. Key principle (highest priority):
 * every read MUST be scoped by tenant + partition/anchor key. We therefore require
 * `tenantId` (tenant), `customerId` (partition anchor) and `businessDate` (business
 * date anchor) before touching any data source. No bare UUID lookups, no cross-tenant
 * scans, no anchor-less queries.
 */

export interface PackageGetRequest {
  tenantId: string;
  customerId: string;
  businessDate: string; // ISO date, YYYY-MM-DD
  packageId?: string;
}

export interface PackageItem {
  itemId: string;
  sku: string;
  quantity: number;
  unit: string;
}

export interface PackageGetResponse {
  tenantId: string;
  customerId: string;
  businessDate: string;
  packageId: string;
  status: 'DRAFT' | 'CONFIRMED' | 'CANCELLED';
  items: PackageItem[];
  updatedAt: string;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'TENANT_MISMATCH'
  | 'INTERNAL';

export interface HandlerResult<T> {
  ok: boolean;
  code?: ErrorCode;
  message?: string;
  data?: T;
}

/** Row shape as stored in the partitioned table (frozen DDL from T-X0-ddl-gen). */
export interface PackageRow {
  tenant_id: string;
  customer_id: string;
  business_date: string;
  package_id: string;
  status: 'DRAFT' | 'CONFIRMED' | 'CANCELLED';
  items: PackageItem[];
  updated_at: string;
}

/** Repo abstraction: data access layer. */
export interface PackageRepo {
  /**
   * Fetch by tenant + partition anchor (customer_id) + business date anchor.
   * Implementations MUST include all three in the WHERE clause so the planner
   * can prune to the target partition.
   */
  findByAnchor(params: {
    tenantId: string;
    customerId: string;
    businessDate: string;
    packageId?: string;
  }): Promise<PackageRow | null>;
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function isValidIsoDate(v: string): boolean {
  if (!ISO_DATE_RE.test(v)) return false;
  const d = new Date(`${v}T00:00:00.000Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}

/** Input validation layer. */
export function validateRequest(
  input: unknown,
): HandlerResult<PackageGetRequest> {
  if (typeof input !== 'object' || input === null) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'body must be an object' };
  }
  const raw = input as Record<string, unknown>;

  if (!isNonEmptyString(raw.tenantId)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'tenantId is required' };
  }
  if (!isNonEmptyString(raw.customerId)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'customerId is required' };
  }
  if (!isNonEmptyString(raw.businessDate) || !isValidIsoDate(raw.businessDate)) {
    return {
      ok: false,
      code: 'INVALID_ARGUMENT',
      message: 'businessDate must be a valid ISO date (YYYY-MM-DD)',
    };
  }
  if (raw.packageId !== undefined) {
    if (!isNonEmptyString(raw.packageId) || !UUID_RE.test(raw.packageId)) {
      return {
        ok: false,
        code: 'INVALID_ARGUMENT',
        message: 'packageId must be a UUID when provided',
      };
    }
  }

  const req: PackageGetRequest = {
    tenantId: raw.tenantId.trim(),
    customerId: raw.customerId.trim(),
    businessDate: raw.businessDate,
  };
  if (isNonEmptyString(raw.packageId)) {
    req.packageId = raw.packageId.trim();
  }
  return { ok: true, data: req };
}

/** Service layer: business orchestration. */
export class PackageGetService {
  constructor(private readonly repo: PackageRepo) {}

  async get(req: PackageGetRequest): Promise<HandlerResult<PackageGetResponse>> {
    const row = await this.repo.findByAnchor({
      tenantId: req.tenantId,
      customerId: req.customerId,
      businessDate: req.businessDate,
      ...(req.packageId !== undefined ? { packageId: req.packageId } : {}),
    });

    if (row === null) {
      return { ok: false, code: 'NOT_FOUND', message: 'package not found' };
    }

    // Defense in depth: never leak rows from another tenant even if repo misbehaves.
    if (row.tenant_id !== req.tenantId) {
      return { ok: false, code: 'TENANT_MISMATCH', message: 'tenant mismatch' };
    }
    if (row.customer_id !== req.customerId || row.business_date !== req.businessDate) {
      return { ok: false, code: 'NOT_FOUND', message: 'package not found' };
    }

    const resp: PackageGetResponse = {
      tenantId: row.tenant_id,
      customerId: row.customer_id,
      businessDate: row.business_date,
      packageId: row.package_id,
      status: row.status,
      items: row.items,
      updatedAt: row.updated_at,
    };
    return { ok: true, data: resp };
  }
}

/** Handler layer: validation + orchestration + error mapping. */
export class PackageGetHandler {
  private readonly service: PackageGetService;

  constructor(repo: PackageRepo) {
    this.service = new PackageGetService(repo);
  }

  async handle(input: unknown): Promise<HandlerResult<PackageGetResponse>> {
    const validated = validateRequest(input);
    if (!validated.ok || validated.data === undefined) {
      return {
        ok: false,
        code: validated.code ?? 'INVALID_ARGUMENT',
        message: validated.message ?? 'invalid argument',
      };
    }
    try {
      return await this.service.get(validated.data);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'unknown error';
      return { ok: false, code: 'INTERNAL', message };
    }
  }
}

/** Minimal HTTP adapter for wiring into the server router. */
export function createHttpHandler(repo: PackageRepo) {
  const handler = new PackageGetHandler(repo);
  return async function httpHandler(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    let parsed: unknown;
    try {
      const text = Buffer.concat(chunks).toString('utf8');
      parsed = text.length > 0 ? JSON.parse(text) : {};
    } catch {
      res.statusCode = 400;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ ok: false, code: 'INVALID_ARGUMENT', message: 'invalid JSON' }));
      return;
    }

    const result = await handler.handle(parsed);
    const status = result.ok
      ? 200
      : result.code === 'INVALID_ARGUMENT'
        ? 400
        : result.code === 'NOT_FOUND'
          ? 404
          : result.code === 'TENANT_MISMATCH'
            ? 403
            : 500;
    res.statusCode = status;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(result));
  };
}
