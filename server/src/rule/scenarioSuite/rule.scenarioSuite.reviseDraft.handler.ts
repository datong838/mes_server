import { randomUUID } from 'node:crypto';

export type ResultKind = 'revised' | 'unchanged';

export interface ReviseDraftRequest {
  scenarioSuiteId: string;
  draftId: string;
  baseRevision: number;
  patch: Record<string, unknown>;
  idempotencyKey?: string;
  actor?: string;
}

export interface ReviseDraftResponse {
  receiptId: string;
  idempotencyKey: string;
  resultKind: ResultKind;
  scenarioSuiteId: string;
  draftId: string;
  revision: number;
  revisedAt: string;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'REVISION_CONFLICT'
  | 'IDEMPOTENCY_CONFLICT';

export interface HandlerError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: HandlerError };

export interface DraftRecord {
  scenarioSuiteId: string;
  draftId: string;
  revision: number;
  payload: Record<string, unknown>;
  updatedAt: string;
}

export interface ReceiptRecord {
  receiptId: string;
  idempotencyKey: string;
  resultKind: ResultKind;
  scenarioSuiteId: string;
  draftId: string;
  revision: number;
  revisedAt: string;
}

export interface ScenarioSuiteRepo {
  getDraft(scenarioSuiteId: string, draftId: string): Promise<DraftRecord | undefined>;
  saveDraft(record: DraftRecord): Promise<void>;
  getReceipt(idempotencyKey: string): Promise<ReceiptRecord | undefined>;
  saveReceipt(receipt: ReceiptRecord): Promise<void>;
}

export class InMemoryScenarioSuiteRepo implements ScenarioSuiteRepo {
  private readonly drafts = new Map<string, DraftRecord>();
  private readonly receipts = new Map<string, ReceiptRecord>();

  private draftKey(scenarioSuiteId: string, draftId: string): string {
    return `${scenarioSuiteId}::${draftId}`;
  }

  async getDraft(scenarioSuiteId: string, draftId: string): Promise<DraftRecord | undefined> {
    const found = this.drafts.get(this.draftKey(scenarioSuiteId, draftId));
    return found ? { ...found, payload: { ...found.payload } } : undefined;
  }

  async saveDraft(record: DraftRecord): Promise<void> {
    this.drafts.set(this.draftKey(record.scenarioSuiteId, record.draftId), {
      ...record,
      payload: { ...record.payload },
    });
  }

  async getReceipt(idempotencyKey: string): Promise<ReceiptRecord | undefined> {
    const found = this.receipts.get(idempotencyKey);
    return found ? { ...found } : undefined;
  }

  async saveReceipt(receipt: ReceiptRecord): Promise<void> {
    this.receipts.set(receipt.idempotencyKey, { ...receipt });
  }
}

const ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateRequest(raw: unknown): HandlerResult<ReviseDraftRequest> {
  if (!isPlainObject(raw)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' } };
  }
  const { scenarioSuiteId, draftId, baseRevision, patch, idempotencyKey, actor } = raw as Record<string, unknown>;

  if (typeof scenarioSuiteId !== 'string' || !ID_PATTERN.test(scenarioSuiteId)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'scenarioSuiteId must be a non-empty id string' },
    };
  }
  if (typeof draftId !== 'string' || !ID_PATTERN.test(draftId)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'draftId must be a non-empty id string' } };
  }
  if (typeof baseRevision !== 'number' || !Number.isInteger(baseRevision) || baseRevision < 1) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'baseRevision must be a positive integer' },
    };
  }
  if (!isPlainObject(patch) || Object.keys(patch).length === 0) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'patch must be a non-empty object' } };
  }
  if (idempotencyKey !== undefined && (typeof idempotencyKey !== 'string' || idempotencyKey.length === 0)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'idempotencyKey must be a non-empty string when provided' },
    };
  }
  if (actor !== undefined && typeof actor !== 'string') {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'actor must be a string when provided' } };
  }

  return {
    ok: true,
    value: {
      scenarioSuiteId,
      draftId,
      baseRevision,
      patch: { ...patch },
      idempotencyKey: idempotencyKey as string | undefined,
      actor: actor as string | undefined,
    },
  };
}

function applyPatch(
  base: Record<string, unknown>,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) {
      delete next[key];
    } else {
      next[key] = value;
    }
  }
  return next;
}

function samePayload(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  const aKeys = Object.keys(a).sort();
  const bKeys = Object.keys(b).sort();
  if (aKeys.length !== bKeys.length) return false;
  for (let i = 0; i < aKeys.length; i += 1) {
    if (aKeys[i] !== bKeys[i]) return false;
  }
  return JSON.stringify(a) === JSON.stringify(b);
}

export interface ReviseDraftDeps {
  repo: ScenarioSuiteRepo;
  now?: () => Date;
  newId?: () => string;
}

export function createReviseDraftHandler(
  deps: ReviseDraftDeps,
): (req: unknown) => Promise<HandlerResult<ReviseDraftResponse>> {
  const now = deps.now ?? (() => new Date());
  const newId = deps.newId ?? (() => randomUUID());

  return async function reviseDraft(req: unknown): Promise<HandlerResult<ReviseDraftResponse>> {
    const validated = validateRequest(req);
    if (!validated.ok) return validated;
    const input = validated.value;

    const idempotencyKey = input.idempotencyKey ?? `auto:${input.scenarioSuiteId}:${input.draftId}:${input.baseRevision}`;

    const existingReceipt = await deps.repo.getReceipt(idempotencyKey);
    if (existingReceipt) {
      if (
        existingReceipt.scenarioSuiteId !== input.scenarioSuiteId ||
        existingReceipt.draftId !== input.draftId
      ) {
        return {
          ok: false,
          error: {
            code: 'IDEMPOTENCY_CONFLICT',
            message: 'idempotencyKey already used for a different draft',
            details: { idempotencyKey },
          },
        };
      }
      return {
        ok: true,
        value: {
          receiptId: existingReceipt.receiptId,
          idempotencyKey: existingReceipt.idempotencyKey,
          resultKind: existingReceipt.resultKind,
          scenarioSuiteId: existingReceipt.scenarioSuiteId,
          draftId: existingReceipt.draftId,
          revision: existingReceipt.revision,
          revisedAt: existingReceipt.revisedAt,
        },
      };
    }

    const draft = await deps.repo.getDraft(input.scenarioSuiteId, input.draftId);
    if (!draft) {
      return {
        ok: false,
        error: {
          code: 'NOT_FOUND',
          message: 'scenario suite draft not found',
          details: { scenarioSuiteId: input.scenarioSuiteId, draftId: input.draftId },
        },
      };
    }

    if (draft.revision !== input.baseRevision) {
      return {
        ok: false,
        error: {
          code: 'REVISION_CONFLICT',
          message: 'baseRevision does not match current draft revision',
          details: { expected: draft.revision, actual: input.baseRevision },
        },
      };
    }

    const nextPayload = applyPatch(draft.payload, input.patch);
    const unchanged = samePayload(draft.payload, nextPayload);
    const revisedAt = now().toISOString();
    const nextRevision = unchanged ? draft.revision : draft.revision + 1;

    if (!unchanged) {
      await deps.repo.saveDraft({
        scenarioSuiteId: draft.scenarioSuiteId,
        draftId: draft.draftId,
        revision: nextRevision,
        payload: nextPayload,
        updatedAt: revisedAt,
      });
    }

    const receipt: ReceiptRecord = {
      receiptId: newId(),
      idempotencyKey,
      resultKind: unchanged ? 'unchanged' : 'revised',
      scenarioSuiteId: draft.scenarioSuiteId,
      draftId: draft.draftId,
      revision: nextRevision,
      revisedAt,
    };
    await deps.repo.saveReceipt(receipt);

    return {
      ok: true,
      value: {
        receiptId: receipt.receiptId,
        idempotencyKey: receipt.idempotencyKey,
        resultKind: receipt.resultKind,
        scenarioSuiteId: receipt.scenarioSuiteId,
        draftId: receipt.draftId,
        revision: receipt.revision,
        revisedAt: receipt.revisedAt,
      },
    };
  };
}

export const handler = createReviseDraftHandler({ repo: new InMemoryScenarioSuiteRepo() });

export default handler;
