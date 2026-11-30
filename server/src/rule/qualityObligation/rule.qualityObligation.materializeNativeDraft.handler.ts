import { createHash } from 'node:crypto';

export type ResultKind = 'created' | 'replayed';

export interface MaterializeNativeDraftRequest {
  readonly draftId: string;
  readonly idempotencyKey: string;
  readonly targetFormat: 'native' | 'json';
  readonly locale?: string;
  readonly payload?: Record<string, unknown>;
}

export interface MaterializeNativeDraftResponse {
  readonly receiptId: string;
  readonly idempotencyKey: string;
  readonly resultKind: ResultKind;
  readonly draftId: string;
  readonly materializedAt: string;
  readonly artifact: {
    readonly format: 'native' | 'json';
    readonly checksum: string;
    readonly size: number;
  };
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'DRAFT_NOT_FOUND'
  | 'IDEMPOTENCY_CONFLICT';

export interface HandlerError {
  readonly ok: false;
  readonly code: ErrorCode;
  readonly message: string;
}

export interface HandlerSuccess {
  readonly ok: true;
  readonly data: MaterializeNativeDraftResponse;
}

export type HandlerResult = HandlerSuccess | HandlerError;

export interface DraftRecord {
  readonly draftId: string;
  readonly status: 'draft' | 'materialized';
  readonly content: Record<string, unknown>;
}

export interface DraftRepo {
  findById(draftId: string): Promise<DraftRecord | null>;
  saveMaterialized(
    draftId: string,
    artifact: MaterializeNativeDraftResponse['artifact'],
  ): Promise<void>;
}

export interface ReceiptRepo {
  findByIdempotencyKey(
    idempotencyKey: string,
  ): Promise<MaterializeNativeDraftResponse | null>;
  save(
    idempotencyKey: string,
    response: MaterializeNativeDraftResponse,
  ): Promise<void>;
}

export interface Clock {
  now(): Date;
}

export interface IdGenerator {
  next(prefix: string): string;
}

export interface HandlerDeps {
  readonly draftRepo: DraftRepo;
  readonly receiptRepo: ReceiptRepo;
  readonly clock: Clock;
  readonly idGenerator: IdGenerator;
}

const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9._:-]{8,128}$/;
const DRAFT_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
const ALLOWED_FORMATS: ReadonlyArray<string> = ['native', 'json'];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateRequest(raw: unknown):
  | { ok: true; value: MaterializeNativeDraftRequest }
  | HandlerError {
  if (!isPlainObject(raw)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'request must be an object' };
  }
  const { draftId, idempotencyKey, targetFormat, locale, payload } = raw as Record<
    string,
    unknown
  >;
  if (typeof draftId !== 'string' || !DRAFT_ID_PATTERN.test(draftId)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'draftId is invalid' };
  }
  if (
    typeof idempotencyKey !== 'string' ||
    !IDEMPOTENCY_KEY_PATTERN.test(idempotencyKey)
  ) {
    return {
      ok: false,
      code: 'INVALID_ARGUMENT',
      message: 'idempotencyKey is invalid',
    };
  }
  if (typeof targetFormat !== 'string' || !ALLOWED_FORMATS.includes(targetFormat)) {
    return {
      ok: false,
      code: 'INVALID_ARGUMENT',
      message: 'targetFormat must be native or json',
    };
  }
  if (locale !== undefined && (typeof locale !== 'string' || locale.length === 0)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'locale is invalid' };
  }
  if (payload !== undefined && !isPlainObject(payload)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'payload must be an object' };
  }
  return {
    ok: true,
    value: {
      draftId,
      idempotencyKey,
      targetFormat: targetFormat as 'native' | 'json',
      ...(locale !== undefined ? { locale } : {}),
      ...(payload !== undefined ? { payload } : {}),
    },
  };
}

function serializeArtifact(
  draft: DraftRecord,
  request: MaterializeNativeDraftRequest,
): string {
  const body = {
    draftId: draft.draftId,
    format: request.targetFormat,
    locale: request.locale ?? 'zh-CN',
    content: draft.content,
    overrides: request.payload ?? {},
  };
  return JSON.stringify(body);
}

export function createMaterializeNativeDraftHandler(deps: HandlerDeps) {
  return async function handler(raw: unknown): Promise<HandlerResult> {
    const validated = validateRequest(raw);
    if (!validated.ok) {
      return validated;
    }
    const request = validated.value;

    const existing = await deps.receiptRepo.findByIdempotencyKey(
      request.idempotencyKey,
    );
    if (existing) {
      if (existing.draftId !== request.draftId) {
        return {
          ok: false,
          code: 'IDEMPOTENCY_CONFLICT',
          message: 'idempotencyKey already used for another draft',
        };
      }
      return {
        ok: true,
        data: { ...existing, resultKind: 'replayed' },
      };
    }

    const draft = await deps.draftRepo.findById(request.draftId);
    if (!draft) {
      return {
        ok: false,
        code: 'DRAFT_NOT_FOUND',
        message: `draft ${request.draftId} not found`,
      };
    }

    const serialized = serializeArtifact(draft, request);
    const checksum = createHash('sha256').update(serialized, 'utf8').digest('hex');
    const artifact = {
      format: request.targetFormat,
      checksum,
      size: Buffer.byteLength(serialized, 'utf8'),
    } as const;

    await deps.draftRepo.saveMaterialized(draft.draftId, artifact);

    const response: MaterializeNativeDraftResponse = {
      receiptId: deps.idGenerator.next('rcpt'),
      idempotencyKey: request.idempotencyKey,
      resultKind: 'created',
      draftId: draft.draftId,
      materializedAt: deps.clock.now().toISOString(),
      artifact,
    };

    await deps.receiptRepo.save(request.idempotencyKey, response);
    return { ok: true, data: response };
  };
}

export const handler = createMaterializeNativeDraftHandler({
  draftRepo: {
    async findById(): Promise<DraftRecord | null> {
      return null;
    },
    async saveMaterialized(): Promise<void> {
      return;
    },
  },
  receiptRepo: {
    async findByIdempotencyKey(): Promise<MaterializeNativeDraftResponse | null> {
      return null;
    },
    async save(): Promise<void> {
      return;
    },
  },
  clock: { now: () => new Date() },
  idGenerator: {
    next(prefix: string): string {
      return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    },
  },
});
