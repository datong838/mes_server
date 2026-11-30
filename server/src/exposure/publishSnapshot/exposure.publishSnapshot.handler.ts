import { randomUUID } from 'node:crypto';

/**
 * exposure.publishSnapshot
 *
 * 发布一次曝光快照：把当前曝光配置/统计固化为一个不可变快照版本。
 * 分层：handler（校验+编排） / service（业务） / repo（数据访问）合并在本文件。
 */

export type ExposureSnapshotStatus = 'draft' | 'published' | 'archived';

export interface ExposureSnapshotRecord {
  snapshotId: string;
  tenantId: string;
  exposureId: string;
  version: number;
  status: ExposureSnapshotStatus;
  payload: Record<string, unknown>;
  publishedAt: string;
  publishedBy: string;
  idempotencyKey: string;
}

export interface PublishSnapshotRequest {
  tenantId: string;
  exposureId: string;
  payload: Record<string, unknown>;
  publishedBy: string;
  idempotencyKey: string;
}

export interface PublishSnapshotResponse {
  snapshotId: string;
  tenantId: string;
  exposureId: string;
  version: number;
  status: ExposureSnapshotStatus;
  publishedAt: string;
  idempotentReplay: boolean;
}

export type ExposureErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'INTERNAL';

export interface ExposureError {
  code: ExposureErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: ExposureError };

/** 泛型化类型守卫：入参类型必须泛型，避免收窄失败。 */
export function isExposureError<T>(v: T | ExposureError): v is ExposureError {
  return (
    typeof v === 'object' &&
    v !== null &&
    typeof (v as { code?: unknown }).code === 'string' &&
    typeof (v as { message?: unknown }).message === 'string'
  );
}

/** 运行时判空，不改变静态类型。 */
function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

/* ------------------------------------------------------------------ */
/* repo 层                                                             */
/* ------------------------------------------------------------------ */

export interface SnapshotRepo {
  findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<ExposureSnapshotRecord | null>;
  nextVersion(tenantId: string, exposureId: string): Promise<number>;
  insert(record: ExposureSnapshotRecord): Promise<void>;
}

export function createInMemorySnapshotRepo(): SnapshotRepo {
  const byIdem = new Map<string, ExposureSnapshotRecord>();
  const versions = new Map<string, number>();

  const idemKey = (tenantId: string, key: string): string => `${tenantId}::${key}`;
  const verKey = (tenantId: string, exposureId: string): string =>
    `${tenantId}::${exposureId}`;

  return {
    async findByIdempotencyKey(tenantId, idempotencyKey) {
      return byIdem.get(idemKey(tenantId, idempotencyKey)) ?? null;
    },
    async nextVersion(tenantId, exposureId) {
      const k = verKey(tenantId, exposureId);
      const current = versions.get(k) ?? 0;
      const next = current + 1;
      versions.set(k, next);
      return next;
    },
    async insert(record) {
      byIdem.set(idemKey(record.tenantId, record.idempotencyKey), record);
    },
  };
}

/* ------------------------------------------------------------------ */
/* service 层                                                          */
/* ------------------------------------------------------------------ */

export interface PublishSnapshotDeps {
  repo: SnapshotRepo;
  newId?: () => string;
  now?: () => Date;
}

export interface PublishSnapshotService {
  publish(req: PublishSnapshotRequest): Promise<HandlerResult<PublishSnapshotResponse>>;
}

export function createPublishSnapshotService(
  deps: PublishSnapshotDeps,
): PublishSnapshotService {
  const newId = deps.newId ?? randomUUID;
  const now = deps.now ?? (() => new Date());

  return {
    async publish(req) {
      const existing = await deps.repo.findByIdempotencyKey(
        req.tenantId,
        req.idempotencyKey,
      );
      if (existing) {
        return {
          ok: true,
          data: {
            snapshotId: existing.snapshotId,
            tenantId: existing.tenantId,
            exposureId: existing.exposureId,
            version: existing.version,
            status: existing.status,
            publishedAt: existing.publishedAt,
            idempotentReplay: true,
          },
        };
      }

      const version = await deps.repo.nextVersion(req.tenantId, req.exposureId);
      const record: ExposureSnapshotRecord = {
        snapshotId: newId(),
        tenantId: req.tenantId,
        exposureId: req.exposureId,
        version,
        status: 'published',
        payload: req.payload,
        publishedAt: now().toISOString(),
        publishedBy: req.publishedBy,
        idempotencyKey: req.idempotencyKey,
      };

      await deps.repo.insert(record);

      return {
        ok: true,
        data: {
          snapshotId: record.snapshotId,
          tenantId: record.tenantId,
          exposureId: record.exposureId,
          version: record.version,
          status: record.status,
          publishedAt: record.publishedAt,
          idempotentReplay: false,
        },
      };
    },
  };
}

/* ------------------------------------------------------------------ */
/* handler 层                                                          */
/* ------------------------------------------------------------------ */

export interface PublishSnapshotHandlerDeps {
  service: PublishSnapshotService;
}

export interface PublishSnapshotHandler {
  handle(input: unknown): Promise<HandlerResult<PublishSnapshotResponse>>;
}

function invalid(message: string, details?: Record<string, unknown>): HandlerResult<never> {
  return { ok: false, error: { code: 'INVALID_ARGUMENT', message, details } };
}

export function validatePublishSnapshotRequest(
  input: unknown,
): HandlerResult<PublishSnapshotRequest> {
  if (!isPlainObject(input)) {
    return invalid('request body must be an object');
  }
  const { tenantId, exposureId, payload, publishedBy, idempotencyKey } = input;

  if (!isNonEmptyString(tenantId)) {
    return invalid('tenantId is required and must be a non-empty string');
  }
  if (!isNonEmptyString(exposureId)) {
    return invalid('exposureId is required and must be a non-empty string');
  }
  if (!isNonEmptyString(publishedBy)) {
    return invalid('publishedBy is required and must be a non-empty string');
  }
  if (!isNonEmptyString(idempotencyKey)) {
    return invalid('idempotencyKey is required and must be a non-empty string');
  }
  if (!isPlainObject(payload)) {
    return invalid('payload is required and must be an object');
  }

  return {
    ok: true,
    data: {
      tenantId: tenantId.trim(),
      exposureId: exposureId.trim(),
      payload,
      publishedBy: publishedBy.trim(),
      idempotencyKey: idempotencyKey.trim(),
    },
  };
}

export function createPublishSnapshotHandler(
  deps: PublishSnapshotHandlerDeps,
): PublishSnapshotHandler {
  return {
    async handle(input) {
      const parsed = validatePublishSnapshotRequest(input);
      if (!parsed.ok) {
        return parsed;
      }
      try {
        return await deps.service.publish(parsed.data);
      } catch (err) {
        const message = err instanceof Error ? err.message : 'unknown error';
        return { ok: false, error: { code: 'INTERNAL', message } };
      }
    },
  };
}

export const exposurePublishSnapshot = {
  createHandler: createPublishSnapshotHandler,
  createService: createPublishSnapshotService,
  createRepo: createInMemorySnapshotRepo,
  validate: validatePublishSnapshotRequest,
};
