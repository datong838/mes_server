import { z } from 'zod';

/**
 * engineering.bomRevision.get
 *
 * Read path for a single BOM revision. Key principle (highest priority):
 * every read MUST carry tenant + partition/anchor key. We therefore require
 * `tenantId` and `bomId` (the partition anchor for the bom_revision table)
 * plus the revision identifier. Bare UUID lookups without tenant are rejected.
 */

// ---------------------------------------------------------------------------
// Error codes
// ---------------------------------------------------------------------------
export const BomRevisionGetErrorCode = {
  INVALID_ARGUMENT: 'INVALID_ARGUMENT',
  NOT_FOUND: 'NOT_FOUND',
  TENANT_MISMATCH: 'TENANT_MISMATCH',
  INTERNAL: 'INTERNAL',
} as const;

export type BomRevisionGetErrorCode =
  (typeof BomRevisionGetErrorCode)[keyof typeof BomRevisionGetErrorCode];

export class BomRevisionGetError extends Error {
  readonly code: BomRevisionGetErrorCode;
  readonly details?: unknown;

  constructor(code: BomRevisionGetErrorCode, message: string, details?: unknown) {
    super(message);
    this.name = 'BomRevisionGetError';
    this.code = code;
    this.details = details;
  }
}

// ---------------------------------------------------------------------------
// Input validation (handler layer)
// ---------------------------------------------------------------------------
const uuidLike = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[0-9a-zA-Z][0-9a-zA-Z_-]*$/, 'must be a non-empty identifier');

export const GetBomRevisionRequestSchema = z
  .object({
    tenantId: uuidLike,
    bomId: uuidLike,
    revisionId: uuidLike,
  })
  .strict();

export type GetBomRevisionRequest = z.infer<typeof GetBomRevisionRequestSchema>;

export interface BomRevisionRecord {
  tenantId: string;
  bomId: string;
  revisionId: string;
  revisionCode: string;
  status: 'draft' | 'released' | 'obsolete';
  effectiveFrom: string;
  effectiveTo: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface GetBomRevisionResponse {
  revision: BomRevisionRecord;
}

// ---------------------------------------------------------------------------
// Repo layer (data access). In-memory store keyed by tenant+bom+revision so
// that lookups are always anchored (no cross-tenant, no bare UUID scan).
// ---------------------------------------------------------------------------
export interface BomRevisionRepo {
  findAnchored(
    tenantId: string,
    bomId: string,
    revisionId: string,
  ): Promise<BomRevisionRecord | null>;
}

export class InMemoryBomRevisionRepo implements BomRevisionRepo {
  private readonly store = new Map<string, BomRevisionRecord>();

  private static key(tenantId: string, bomId: string, revisionId: string): string {
    return `${tenantId}::${bomId}::${revisionId}`;
  }

  seed(record: BomRevisionRecord): void {
    this.store.set(
      InMemoryBomRevisionRepo.key(record.tenantId, record.bomId, record.revisionId),
      { ...record },
    );
  }

  async findAnchored(
    tenantId: string,
    bomId: string,
    revisionId: string,
  ): Promise<BomRevisionRecord | null> {
    const found = this.store.get(InMemoryBomRevisionRepo.key(tenantId, bomId, revisionId));
    return found ? { ...found } : null;
  }
}

// ---------------------------------------------------------------------------
// Service layer
// ---------------------------------------------------------------------------
export class BomRevisionGetService {
  constructor(private readonly repo: BomRevisionRepo) {}

  async get(input: GetBomRevisionRequest): Promise<GetBomRevisionResponse> {
    const record = await this.repo.findAnchored(input.tenantId, input.bomId, input.revisionId);
    if (!record) {
      throw new BomRevisionGetError(
        BomRevisionGetErrorCode.NOT_FOUND,
        'bom revision not found for tenant/bom/revision anchor',
        { tenantId: input.tenantId, bomId: input.bomId, revisionId: input.revisionId },
      );
    }
    if (record.tenantId !== input.tenantId) {
      // Defensive: repo must never return cross-tenant rows.
      throw new BomRevisionGetError(
        BomRevisionGetErrorCode.TENANT_MISMATCH,
        'tenant mismatch on bom revision read',
      );
    }
    return { revision: record };
  }
}

// ---------------------------------------------------------------------------
// Handler layer (validation + orchestration)
// ---------------------------------------------------------------------------
export interface HandlerDeps {
  repo: BomRevisionRepo;
}

export function createGetBomRevisionHandler(deps: HandlerDeps) {
  const service = new BomRevisionGetService(deps.repo);

  return async function getBomRevision(rawInput: unknown): Promise<GetBomRevisionResponse> {
    const parsed = GetBomRevisionRequestSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new BomRevisionGetError(
        BomRevisionGetErrorCode.INVALID_ARGUMENT,
        'invalid request for engineering.bomRevision.get',
        parsed.error.flatten(),
      );
    }
    return service.get(parsed.data);
  };
}

export type GetBomRevisionHandler = ReturnType<typeof createGetBomRevisionHandler>;
