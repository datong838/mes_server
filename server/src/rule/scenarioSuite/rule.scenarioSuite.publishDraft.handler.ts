import { randomUUID } from 'node:crypto';

export type ResultKind = 'published' | 'already_published';

export interface PublishDraftRequest {
  scenarioSuiteId: string;
  draftVersion: number;
  idempotencyKey: string;
  operatorId?: string;
  comment?: string;
}

export interface PublishDraftResponse {
  receiptId: string;
  idempotencyKey: string;
  resultKind: ResultKind;
  scenarioSuiteId: string;
  publishedVersion: number;
  publishedAt: string;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'VERSION_CONFLICT'
  | 'INTERNAL_ERROR';

export interface HandlerError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: HandlerError };

export interface ScenarioSuiteRecord {
  scenarioSuiteId: string;
  draftVersion: number;
  publishedVersion: number;
  status: 'draft' | 'published';
  updatedAt: string;
}

export interface PublishReceipt {
  receiptId: string;
  idempotencyKey: string;
  resultKind: ResultKind;
  scenarioSuiteId: string;
  publishedVersion: number;
  publishedAt: string;
}

export interface ScenarioSuiteRepo {
  findById(scenarioSuiteId: string): Promise<ScenarioSuiteRecord | null>;
  savePublished(record: ScenarioSuiteRecord): Promise<void>;
  findReceiptByIdempotencyKey(idempotencyKey: string): Promise<PublishReceipt | null>;
  saveReceipt(receipt: PublishReceipt): Promise<void>;
}

export class InMemoryScenarioSuiteRepo implements ScenarioSuiteRepo {
  private readonly suites = new Map<string, ScenarioSuiteRecord>();
  private readonly receipts = new Map<string, PublishReceipt>();

  constructor(seed: ScenarioSuiteRecord[] = []) {
    for (const record of seed) {
      this.suites.set(record.scenarioSuiteId, { ...record });
    }
  }

  async findById(scenarioSuiteId: string): Promise<ScenarioSuiteRecord | null> {
    const found = this.suites.get(scenarioSuiteId);
    return found ? { ...found } : null;
  }

  async savePublished(record: ScenarioSuiteRecord): Promise<void> {
    this.suites.set(record.scenarioSuiteId, { ...record });
  }

  async findReceiptByIdempotencyKey(idempotencyKey: string): Promise<PublishReceipt | null> {
    const found = this.receipts.get(idempotencyKey);
    return found ? { ...found } : null;
  }

  async saveReceipt(receipt: PublishReceipt): Promise<void> {
    this.receipts.set(receipt.idempotencyKey, { ...receipt });
  }
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

function validateRequest(input: unknown): HandlerResult<PublishDraftRequest> {
  if (typeof input !== 'object' || input === null) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' } };
  }
  const raw = input as Record<string, unknown>;
  const issues: string[] = [];

  if (!isNonEmptyString(raw.scenarioSuiteId)) {
    issues.push('scenarioSuiteId must be a non-empty string');
  }
  if (!isPositiveInteger(raw.draftVersion)) {
    issues.push('draftVersion must be a positive integer');
  }
  if (!isNonEmptyString(raw.idempotencyKey)) {
    issues.push('idempotencyKey must be a non-empty string');
  }
  if (raw.operatorId !== undefined && !isNonEmptyString(raw.operatorId)) {
    issues.push('operatorId must be a non-empty string when provided');
  }
  if (raw.comment !== undefined && typeof raw.comment !== 'string') {
    issues.push('comment must be a string when provided');
  }

  if (issues.length > 0) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'invalid publishDraft request', details: { issues } },
    };
  }

  return {
    ok: true,
    data: {
      scenarioSuiteId: raw.scenarioSuiteId as string,
      draftVersion: raw.draftVersion as number,
      idempotencyKey: raw.idempotencyKey as string,
      operatorId: raw.operatorId as string | undefined,
      comment: raw.comment as string | undefined,
    },
  };
}

export interface PublishDraftDeps {
  repo: ScenarioSuiteRepo;
  now?: () => Date;
  newId?: () => string;
}

export async function publishDraftService(
  req: PublishDraftRequest,
  deps: PublishDraftDeps,
): Promise<HandlerResult<PublishDraftResponse>> {
  const now = deps.now ?? (() => new Date());
  const newId = deps.newId ?? (() => randomUUID());

  const existingReceipt = await deps.repo.findReceiptByIdempotencyKey(req.idempotencyKey);
  if (existingReceipt) {
    return {
      ok: true,
      data: {
        receiptId: existingReceipt.receiptId,
        idempotencyKey: existingReceipt.idempotencyKey,
        resultKind: 'already_published',
        scenarioSuiteId: existingReceipt.scenarioSuiteId,
        publishedVersion: existingReceipt.publishedVersion,
        publishedAt: existingReceipt.publishedAt,
      },
    };
  }

  const suite = await deps.repo.findById(req.scenarioSuiteId);
  if (!suite) {
    return {
      ok: false,
      error: {
        code: 'NOT_FOUND',
        message: `scenarioSuite ${req.scenarioSuiteId} not found`,
        details: { scenarioSuiteId: req.scenarioSuiteId },
      },
    };
  }

  if (suite.draftVersion !== req.draftVersion) {
    return {
      ok: false,
      error: {
        code: 'VERSION_CONFLICT',
        message: 'draftVersion does not match current draft',
        details: { expected: suite.draftVersion, actual: req.draftVersion },
      },
    };
  }

  const publishedAt = now().toISOString();
  const publishedVersion = suite.draftVersion;

  await deps.repo.savePublished({
    ...suite,
    publishedVersion,
    status: 'published',
    updatedAt: publishedAt,
  });

  const receipt: PublishReceipt = {
    receiptId: newId(),
    idempotencyKey: req.idempotencyKey,
    resultKind: 'published',
    scenarioSuiteId: suite.scenarioSuiteId,
    publishedVersion,
    publishedAt,
  };
  await deps.repo.saveReceipt(receipt);

  return {
    ok: true,
    data: {
      receiptId: receipt.receiptId,
      idempotencyKey: receipt.idempotencyKey,
      resultKind: receipt.resultKind,
      scenarioSuiteId: receipt.scenarioSuiteId,
      publishedVersion: receipt.publishedVersion,
      publishedAt: receipt.publishedAt,
    },
  };
}

export function createPublishDraftHandler(deps: PublishDraftDeps) {
  return async function handler(input: unknown): Promise<HandlerResult<PublishDraftResponse>> {
    const validated = validateRequest(input);
    if (!validated.ok) {
      return validated;
    }
    try {
      return await publishDraftService(validated.data, deps);
    } catch (err) {
      return {
        ok: false,
        error: {
          code: 'INTERNAL_ERROR',
          message: err instanceof Error ? err.message : 'unexpected error',
        },
      };
    }
  };
}

export const defaultRepo = new InMemoryScenarioSuiteRepo();

export const handler = createPublishDraftHandler({ repo: defaultRepo });
