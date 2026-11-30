import { randomUUID } from 'node:crypto';

export const API_ID = 'dataset.publish' as const;

export interface DatasetPublishRequest {
  datasetId: string;
  version: string;
  publishedBy: string;
  changelog?: string;
}

export interface DatasetPublishResult {
  publishId: string;
  datasetId: string;
  version: string;
  status: 'published';
  publishedAt: string;
}

export type DatasetPublishErrorCode =
  | 'INVALID_INPUT'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'INTERNAL';

export interface DatasetPublishError {
  code: DatasetPublishErrorCode;
  message: string;
}

export type HandlerResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: DatasetPublishError };

/**
 * Generic guard: the parameter is generic so that callers passing any union
 * (`X | DatasetPublishError`) narrow correctly. Never hard-code the input type.
 */
export function isDatasetPublishError<T>(
  value: T | DatasetPublishError,
): value is DatasetPublishError {
  if (value === null || typeof value !== 'object') {
    return false;
  }
  const candidate = value as { code?: unknown; message?: unknown };
  return (
    typeof candidate.code === 'string' && typeof candidate.message === 'string'
  );
}

export interface DatasetPublishRecord {
  publishId: string;
  datasetId: string;
  version: string;
  publishedBy: string;
  changelog?: string;
  publishedAt: string;
}

/** Data-access contract (repo layer). Implemented against the frozen DDL. */
export interface DatasetPublishRepo {
  datasetExists(datasetId: string): Promise<boolean>;
  findPublish(
    datasetId: string,
    version: string,
  ): Promise<DatasetPublishRecord | null>;
  insertPublish(record: DatasetPublishRecord): Promise<void>;
}

export interface DatasetPublishDeps {
  repo: DatasetPublishRepo;
  newId?: () => string;
  now?: () => Date;
}

export interface InMemoryDatasetPublishRepo extends DatasetPublishRepo {
  list(): DatasetPublishRecord[];
  registerDataset(datasetId: string): void;
}

function keyOf(datasetId: string, version: string): string {
  return `${datasetId}@@${version}`;
}

export function createInMemoryDatasetPublishRepo(
  knownDatasetIds: readonly string[] = [],
): InMemoryDatasetPublishRepo {
  const datasets = new Set<string>(knownDatasetIds);
  const publishes = new Map<string, DatasetPublishRecord>();

  return {
    async datasetExists(datasetId: string): Promise<boolean> {
      return datasets.has(datasetId);
    },
    async findPublish(
      datasetId: string,
      version: string,
    ): Promise<DatasetPublishRecord | null> {
      const found = publishes.get(keyOf(datasetId, version));
      return found === undefined ? null : found;
    },
    async insertPublish(record: DatasetPublishRecord): Promise<void> {
      publishes.set(keyOf(record.datasetId, record.version), record);
    },
    list(): DatasetPublishRecord[] {
      return Array.from(publishes.values());
    },
    registerDataset(datasetId: string): void {
      datasets.add(datasetId);
    },
  };
}

function fail(
  code: DatasetPublishErrorCode,
  message: string,
): HandlerResult<never> {
  return { ok: false, error: { code, message } };
}

const SEMVER_PATTERN = /^\d+\.\d+\.\d+$/;

/** handler layer: runtime input validation, returns a Result wrapper. */
export function validateRequest(
  raw: unknown,
): HandlerResult<DatasetPublishRequest> {
  if (raw === null || typeof raw !== 'object') {
    return fail('INVALID_INPUT', 'request body must be an object');
  }

  const body = raw as Record<string, unknown>;

  const rawDatasetId = body.datasetId;
  if (typeof rawDatasetId !== 'string' || rawDatasetId.trim() === '') {
    return fail('INVALID_INPUT', 'datasetId is required and must be a non-empty string');
  }
  const datasetId = rawDatasetId.trim();

  const rawVersion = body.version;
  if (typeof rawVersion !== 'string' || rawVersion.trim() === '') {
    return fail('INVALID_INPUT', 'version is required and must be a non-empty string');
  }
  const version = rawVersion.trim();
  if (!SEMVER_PATTERN.test(version)) {
    return fail('INVALID_INPUT', 'version must be a semver string like 1.0.0');
  }

  const rawPublishedBy = body.publishedBy;
  if (typeof rawPublishedBy !== 'string' || rawPublishedBy.trim() === '') {
    return fail('INVALID_INPUT', 'publishedBy is required and must be a non-empty string');
  }
  const publishedBy = rawPublishedBy.trim();

  const rawChangelog = body.changelog;
  if (rawChangelog !== undefined && typeof rawChangelog !== 'string') {
    return fail('INVALID_INPUT', 'changelog must be a string when provided');
  }

  const input: DatasetPublishRequest = { datasetId, version, publishedBy };
  if (typeof rawChangelog === 'string') {
    input.changelog = rawChangelog;
  }

  return { ok: true, data: input };
}

function toPublishResult(record: DatasetPublishRecord): DatasetPublishResult {
  return {
    publishId: record.publishId,
    datasetId: record.datasetId,
    version: record.version,
    status: 'published',
    publishedAt: record.publishedAt,
  };
}

/**
 * dataset.publish - publishes a dataset version.
 * Idempotent on (datasetId, version): a repeated submission returns the
 * already stored publish record instead of creating a second one.
 */
export async function publishDataset(
  request: unknown,
  deps: DatasetPublishDeps,
): Promise<HandlerResult<DatasetPublishResult>> {
  const validated = validateRequest(request);
  if (!validated.ok) {
    return validated;
  }

  const input = validated.data;

  try {
    const exists = await deps.repo.datasetExists(input.datasetId);
    if (!exists) {
      return fail('NOT_FOUND', `dataset ${input.datasetId} does not exist`);
    }

    const existing = await deps.repo.findPublish(input.datasetId, input.version);
    if (existing !== null) {
      return { ok: true, data: toPublishResult(existing) };
    }

    const newId = deps.newId ?? (() => randomUUID());
    const now = deps.now ?? (() => new Date());

    const record: DatasetPublishRecord = {
      publishId: newId(),
      datasetId: input.datasetId,
      version: input.version,
      publishedBy: input.publishedBy,
      publishedAt: now().toISOString(),
    };
    if (input.changelog !== undefined) {
      record.changelog = input.changelog;
    }

    await deps.repo.insertPublish(record);

    const confirmed = await deps.repo.findPublish(input.datasetId, input.version);
    return { ok: true, data: toPublishResult(confirmed ?? record) };
  } catch (err) {
    const message =
      err instanceof Error ? err.message : 'unexpected error while publishing dataset';
    return { ok: false, error: { code: 'INTERNAL', message } };
  }
}

export const datasetPublishHandler = publishDataset;

export default publishDataset;
