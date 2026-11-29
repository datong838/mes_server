import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import {
  CommandError,
  InMemoryLegalEntityDraftRepo,
  handleCreateDraft,
  validateCreateDraftRequest,
  type HandlerDeps,
} from './master.legalEntity.createDraft.handler.js';

const DRAFT_ID = '9f1c2c1e-1a2b-4c3d-8e4f-5a6b7c8d9e0f';
const RECEIPT_ID = '11111111-2222-4333-8444-555555555555';
const POLICY_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const EVIDENCE_ID = '01234567-89ab-4cde-8f01-23456789abcd';
const TARGET_ID = 'abcdefab-cdef-4abc-8def-abcdefabcdef';
const FIXED_NOW = '2025-03-04T05:06:07.000Z';

function makeDeps(ids: readonly string[]): HandlerDeps {
  let index = 0;
  return {
    repo: new InMemoryLegalEntityDraftRepo(),
    clock: () => new Date(FIXED_NOW),
    newId: () => {
      const id = ids[index];
      index += 1;
      return id ?? randomUUID();
    },
  };
}

function asObject(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('expected a plain object');
  }
  return value as Record<string, unknown>;
}

function baseRequest(): Record<string, unknown> {
  return {
    schemaVersion: 'u21-core.1',
    idempotencyKey: 'idem-0001',
    businessDate: '2025-03-03',
    reason: '建立法律主体草稿以录入新主体',
    payload: {
      fields: {
        code: 'LE-001',
        name: '上海示例科技有限公司',
        functionalCurrency: 'CNY',
      },
      sourceEvidenceRevisionIds: [EVIDENCE_ID],
      policyRevisionId: POLICY_ID,
    },
  };
}

/** handler 自 M3 起异步：同步抛错与异步 reject 都要能捕获。 */
async function expectCommandError(run: () => unknown): Promise<CommandError> {
  try {
    await run();
  } catch (error) {
    expect(error).toBeInstanceOf(CommandError);
    return error as CommandError;
  }
  throw new Error('expected the handler to throw a CommandError');
}

describe('master.legalEntity.createDraft', () => {
  it('creates a new draft and returns a completed receipt (happy path)', async () => {
    const deps = makeDeps([DRAFT_ID, RECEIPT_ID]);

    const response = await handleCreateDraft(baseRequest(), deps);

    expect(response.status).toBe('completed');
    expect(response.result).toEqual({ draftId: DRAFT_ID, draftVersion: 1, changeKind: 'create' });
    expect(response.receipt.receiptId).toBe(RECEIPT_ID);
    expect(response.receipt.commandCode).toBe('master.legalEntity.createDraft');
    expect(response.receipt.idempotencyKey).toBe('idem-0001');
    expect(response.receipt.resultKind).toBe('draft');
    expect(response.receipt.replayed).toBe(false);
    expect(response.receipt.completedAt).toBe(FIXED_NOW);
    expect(response.receipt.completedAt.endsWith('Z')).toBe(true);
    expect(response.receipt.affectedObjects).toEqual([
      { objectType: 'master.legalEntityDraft', objectId: DRAFT_ID, version: 1 },
    ]);

    const stored = await deps.repo.findDraft(DRAFT_ID);
    expect(stored?.changeKind).toBe('create');
    expect(stored?.code).toBe('LE-001');
    expect(stored?.functionalCurrency).toBe('CNY');
    expect(await deps.repo.countDrafts()).toBe(1);
  });

  it('interprets a present target as amend and bumps the draft version', async () => {
    const request = baseRequest();
    const payload = asObject(request['payload']);
    payload['target'] = { id: TARGET_ID, expectedVersion: 3 };
    const deps = makeDeps([DRAFT_ID, RECEIPT_ID]);

    const response = await handleCreateDraft(request, deps);

    expect(response.result.changeKind).toBe('amend');
    expect(response.result.draftVersion).toBe(4);
    expect(response.receipt.affectedObjects[0]?.version).toBe(4);
    expect((await deps.repo.findDraft(DRAFT_ID))?.draftVersion).toBe(4);
  });

  it('rejects a request that misses the required `code` field', async () => {
    const request = baseRequest();
    const payload = asObject(request['payload']);
    const fields = asObject(payload['fields']);
    delete fields['code'];

    const error = await expectCommandError(() => handleCreateDraft(request, makeDeps([DRAFT_ID, RECEIPT_ID])));

    expect(error.code).toBe('VALIDATION_FAILED');
    expect(error.httpStatus).toBe(400);
    expect(error.message).toContain('#/payload/fields/code');
  });

  it('rejects a currency code that is not an enabled ISO-4217 uppercase code', async () => {
    const request = baseRequest();
    const payload = asObject(request['payload']);
    const fields = asObject(payload['fields']);
    fields['functionalCurrency'] = 'cny';

    const error = await expectCommandError(() => handleCreateDraft(request, makeDeps([DRAFT_ID, RECEIPT_ID])));

    expect(error.code).toBe('VALIDATION_FAILED');
    expect(error.message).toContain('#/payload/fields/functionalCurrency');
  });

  it('rejects unknown properties (additionalProperties: false) and empty evidence lists', async () => {
    const withExtra = baseRequest();
    withExtra['unexpected'] = true;
    const extraError = await expectCommandError(() => handleCreateDraft(withExtra, makeDeps([DRAFT_ID, RECEIPT_ID])));
    expect(extraError.code).toBe('VALIDATION_FAILED');
    expect(extraError.message).toContain('#/unexpected');

    const noEvidence = baseRequest();
    asObject(noEvidence['payload'])['sourceEvidenceRevisionIds'] = [];
    const evidenceError = await expectCommandError(() => handleCreateDraft(noEvidence, makeDeps([DRAFT_ID, RECEIPT_ID])));
    expect(evidenceError.code).toBe('VALIDATION_FAILED');
    expect(evidenceError.message).toContain('#/payload/sourceEvidenceRevisionIds');

    await expectCommandError(() => validateCreateDraftRequest(null));
  });

  it('replays the same idempotency key without creating a second draft', async () => {
    const deps = makeDeps([DRAFT_ID, RECEIPT_ID]);

    const first = await handleCreateDraft(baseRequest(), deps);
    const second = await handleCreateDraft(baseRequest(), deps);

    expect(first.receipt.replayed).toBe(false);
    expect(second.receipt.replayed).toBe(true);
    expect(second.receipt.receiptId).toBe(first.receipt.receiptId);
    expect(second.result).toEqual(first.result);
    expect(await deps.repo.countDrafts()).toBe(1);
  });

  it('rejects reuse of an idempotency key with a different payload', async () => {
    const deps = makeDeps([DRAFT_ID, RECEIPT_ID]);
    await handleCreateDraft(baseRequest(), deps);

    const conflicting = baseRequest();
    conflicting['reason'] = '另一个完全不同的变更原因';

    const error = await expectCommandError(() => handleCreateDraft(conflicting, deps));

    expect(error.code).toBe('IDEMPOTENCY_CONFLICT');
    expect(error.httpStatus).toBe(409);
    expect(error.details['idempotencyKey']).toBe('idem-0001');
    expect(await deps.repo.countDrafts()).toBe(1);
  });
});
