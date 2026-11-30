import { z } from 'zod';

/**
 * customerAuthority.revision.get
 *
 * Read path for a single customer-authority revision.
 * Key principle (highest priority): every read MUST be anchored by
 * tenant + partition key (customerId) + business date (effectiveDate).
 * No cross-tenant reads, no bare-UUID lookups on partitioned tables,
 * no anchor-less business-date scans.
 */

// ---------------------------------------------------------------------------
// Error codes
// ---------------------------------------------------------------------------
export const RevisionGetErrorCode = {
  INVALID_INPUT: 'INVALID_INPUT',
  TENANT_REQUIRED: 'TENANT_REQUIRED',
  ANCHOR_REQUIRED: 'ANCHOR_REQUIRED',
  NOT_FOUND: 'NOT_FOUND',
  INTERNAL: 'INTERNAL',
} as const;

export type RevisionGetErrorCode =
  (typeof RevisionGetErrorCode)[keyof typeof RevisionGetErrorCode];

export class RevisionGetError extends Error {
  readonly code: RevisionGetErrorCode;
  readonly details?: unknown;

  constructor(code: RevisionGetErrorCode, message: string, details?: unknown) {
    super(message);
    this.name = 'RevisionGetError';
    this.code = code;
    this.details = details;
  }
}

// ---------------------------------------------------------------------------
// Input schema (strict validation)
// ---------------------------------------------------------------------------
const uuid = z.string().uuid();
const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'effectiveDate must be YYYY-MM-DD');

export const revisionGetRequestSchema = z
  .object({
    tenantId: uuid,
    customerId: uuid,
    revisionId: uuid,
    effectiveDate: isoDate,
  })
  .strict();

export type RevisionGetRequest = z.infer<typeof revisionGetRequestSchema>;

// ---------------------------------------------------------------------------
// Response model
// ---------------------------------------------------------------------------
export interface CustomerAuthorityRevision {
  tenantId: string;
  customerId: string;
  revisionId: string;
  effectiveDate: string;
  authorityLevel: string;
  status: 'ACTIVE' | 'SUPERSEDED' | 'REVOKED';
  revisionNo: number;
  createdAt: string;
  updatedAt: string;
}

export interface RevisionGetResponse {
  revision: CustomerAuthorityRevision;
}

// ---------------------------------------------------------------------------
// Repo layer (data access). Anchored lookup only.
// ---------------------------------------------------------------------------
export interface RevisionRepo {
  /**
   * Fetch a revision anchored by tenant + customerId (partition key) +
   * effectiveDate (business-date anchor) + revisionId.
   * Returns null when no row matches the full anchor.
   */
  findByAnchor(anchor: {
    tenantId: string;
    customerId: string;
    effectiveDate: string;
    revisionId: string;
  }): Promise<CustomerAuthorityRevision | null>;
}

// ---------------------------------------------------------------------------
// Service layer (business logic)
// ---------------------------------------------------------------------------
export interface RevisionGetService {
  get(input: RevisionGetRequest): Promise<RevisionGetResponse>;
}

export function createRevisionGetService(repo: RevisionRepo): RevisionGetService {
  return {
    async get(input: RevisionGetRequest): Promise<RevisionGetResponse> {
      // Defensive re-check of the key principle at the service boundary.
      if (!input.tenantId) {
        throw new RevisionGetError(
          RevisionGetErrorCode.TENANT_REQUIRED,
          'tenantId is required for every read',
        );
      }
      if (!input.customerId || !input.effectiveDate) {
        throw new RevisionGetError(
          RevisionGetErrorCode.ANCHOR_REQUIRED,
          'customerId (partition key) and effectiveDate (business-date anchor) are required',
        );
      }

      const row = await repo.findByAnchor({
        tenantId: input.tenantId,
        customerId: input.customerId,
        effectiveDate: input.effectiveDate,
        revisionId: input.revisionId,
      });

      if (!row) {
        throw new RevisionGetError(
          RevisionGetErrorCode.NOT_FOUND,
          'customer authority revision not found for the given anchor',
          {
            tenantId: input.tenantId,
            customerId: input.customerId,
            effectiveDate: input.effectiveDate,
            revisionId: input.revisionId,
          },
        );
      }

      // Tenant isolation guard: never leak a row from another tenant.
      if (row.tenantId !== input.tenantId) {
        throw new RevisionGetError(
          RevisionGetErrorCode.NOT_FOUND,
          'customer authority revision not found for the given anchor',
        );
      }

      return { revision: row };
    },
  };
}

// ---------------------------------------------------------------------------
// Handler layer (input validation + orchestration)
// ---------------------------------------------------------------------------
export interface HandlerResult<T> {
  ok: boolean;
  data?: T;
  error?: { code: RevisionGetErrorCode; message: string; details?: unknown };
}

export interface RevisionGetHandler {
  handle(raw: unknown): Promise<HandlerResult<RevisionGetResponse>>;
}

export function createRevisionGetHandler(
  service: RevisionGetService,
): RevisionGetHandler {
  return {
    async handle(raw: unknown): Promise<HandlerResult<RevisionGetResponse>> {
      const parsed = revisionGetRequestSchema.safeParse(raw);
      if (!parsed.success) {
        return {
          ok: false,
          error: {
            code: RevisionGetErrorCode.INVALID_INPUT,
            message: 'invalid request payload',
            details: parsed.error.flatten(),
          },
        };
      }

      try {
        const data = await service.get(parsed.data);
        return { ok: true, data };
      } catch (err) {
        if (err instanceof RevisionGetError) {
          return {
            ok: false,
            error: { code: err.code, message: err.message, details: err.details },
          };
        }
        return {
          ok: false,
          error: {
            code: RevisionGetErrorCode.INTERNAL,
            message: 'internal error while fetching revision',
          },
        };
      }
    },
  };
}
