import { describe, expect, it } from 'vitest';

import {
  COMMAND_CODE,
  InMemoryWageSharingDraftRepo,
  handleCreateDraft,
  type CommandError,
  type CommandResult,
  type CreateDraftResponse,
} from './rule.wageSharing.createDraft.handler.js';

const DEFINITION_ID = '11111111-1111-4111-8111-111111111111';
const PAY_UOM_ID = '22222222-2222-4222-8222-222222222222';
const WEIGHT_POLICY_ID = '33333333-3333-4333-8333-333333333333';
const MIN_QUALIFICATION_ID = '44444444-4444-4444-8444-444444444444';
const FIXED_NOW = new Date('2024-06-03T08:09:10.123Z');
const BIGINT_PATTERN = /^[1-9][0-9]{0,18}$/;

interface TestRequest {
  schemaVersion: string;
  idempotencyKey: string;
  businessDate: string;
  reason: string;
  payload: {
    parameterFamily: string;
    definition: { id: string; expectedVersion: string };
    parameters: {
      unitRate: string;
      currencyCode: string;
      payUom: { id: string; expectedVersion: number };
      productionBasis: string;
      sharing: string;
      weightPolicyRevision?: { id: string; expectedVersion: number };
      minimumQualificationRevision?: { id: string; expectedVersion: number };
    };
  };
}

function makeRequest(): TestRequest {
  return {
    schemaVersion: 'u21-native-rule-authoring.2',
    idempotencyKey: 'wage-sharing-draft-0001',
    businessDate: '2024-06-03',
    reason: '新建计件工资分摊规则草稿',
    payload: {
      parameterFamily: 'wageSharing',
      definition: { id: DEFINITION_ID, expectedVersion: '41' },
      parameters: {
        unitRate: '12.5000',
        currencyCode: 'CNY',
        payUom: { id: PAY_UOM_ID, expectedVersion: 3 },
        productionBasis: 'first_accepted',
        sharing: 'equal',
      },
    },
  };
}

function makeDeps() {
  let seq = 0;
  return {
    repo: new InMemoryWageSharingDraftRepo(),
    now: () => new Date(FIXED_NOW.getTime()),
    newId: () => {
      seq += 1;
      return `00000000-0000-4000-8000-${seq.toString(16).padStart(12, '0')}`;
    },
  };
}

function expectCompleted(result: CommandResult): CreateDraftResponse {
  expect(result.ok).toBe(true);
  if (!result.ok) {
    throw new Error(`expected success but got error ${result.error.code}`);
  }
  expect(result.status).toBe(200);
  return result.body;
}

function expectFailure(result: CommandResult): { status: number; error: CommandError } {
  expect(result.ok).toBe(false);
  if (result.ok) {
    throw new Error('expected failure but command succeeded');
  }
  return { status: result.status, error: result.error };
}

describe('rule.wageSharing.createDraft', () => {
  it('creates a wage sharing draft rule revision (happy path)', async () => {
    const body = expectCompleted(await handleCreateDraft(makeRequest(), makeDeps()));

    expect(body.status).toBe('completed');
    expect(body.receipt.commandCode).toBe(COMMAND_CODE);
    expect(body.receipt.idempotencyKey).toBe('wage-sharing-draft-0001');
    expect(body.receipt.completedAt).toBe('2024-06-03T08:09:10.123000Z');
    expect(body.receipt.resultKind).toBe('native_rule_authored');
    expect(body.receipt.replayed).toBe(false);

    expect(body.receipt.affectedObjects).toHaveLength(2);
    const objectTypes = body.receipt.affectedObjects.map((item) => item.objectType).sort();
    expect(objectTypes).toEqual(['business_rule_revision', 'rule_revision_control']);

    const ruleRevision = body.receipt.affectedObjects.find(
      (item) => item.objectType === 'business_rule_revision',
    );
    expect(ruleRevision?.revisionRef.kind).toBe('cas');
    expect(ruleRevision?.revisionRef.committedVersion).toBe('42');
    expect(ruleRevision?.objectId).toBe(body.result.ruleRevisionId);

    expect(body.result.ruleVersion).toBe('42');
    expect(BIGINT_PATTERN.test(body.result.ruleVersion)).toBe(true);
    for (const item of body.receipt.affectedObjects) {
      expect(BIGINT_PATTERN.test(item.revisionRef.committedVersion)).toBe(true);
    }
  });

  it('replays the same idempotency key without creating a second revision', async () => {
    const deps = makeDeps();
    const first = expectCompleted(await handleCreateDraft(makeRequest(), deps));
    const second = expectCompleted(await handleCreateDraft(makeRequest(), deps));

    expect(first.receipt.replayed).toBe(false);
    expect(second.receipt.replayed).toBe(true);
    expect(second.receipt.receiptId).toBe(first.receipt.receiptId);
    expect(second.result.ruleRevisionId).toBe(first.result.ruleRevisionId);
    expect(second.result.ruleVersion).toBe(first.result.ruleVersion);
    expect(second.receipt.affectedObjects).toEqual(first.receipt.affectedObjects);

    // 回放不再推进版本：新 key + 已提交版本仍可成功，得到 43
    const next = makeRequest();
    next.idempotencyKey = 'wage-sharing-draft-0002';
    next.payload.definition.expectedVersion = '42';
    const third = expectCompleted(await handleCreateDraft(next, deps));
    expect(third.result.ruleVersion).toBe('43');
  });

  it('rejects a reused idempotency key with a different payload', async () => {
    const deps = makeDeps();
    expectCompleted(await handleCreateDraft(makeRequest(), deps));

    const conflicting = makeRequest();
    conflicting.reason = '重复提交但内容不同';
    const { status, error } = expectFailure(await handleCreateDraft(conflicting, deps));

    expect(status).toBe(409);
    expect(error.code).toBe('IDEMPOTENCY_CONFLICT');
    expect(error.details?.idempotencyKey).toBe('wage-sharing-draft-0001');
  });

  it('rejects a request without idempotencyKey', async () => {
    const request: Record<string, unknown> = { ...makeRequest() };
    delete request['idempotencyKey'];

    const { status, error } = expectFailure(await handleCreateDraft(request, makeDeps()));
    expect(status).toBe(400);
    expect(error.code).toBe('INVALID_IDEMPOTENCY_KEY');
  });

  it('rejects an impossible businessDate and a bad currency code', async () => {
    const badDate = makeRequest();
    badDate.businessDate = '2024-02-31';
    const dateFailure = expectFailure(await handleCreateDraft(badDate, makeDeps()));
    expect(dateFailure.status).toBe(400);
    expect(dateFailure.error.code).toBe('INVALID_BUSINESS_DATE');

    const badCurrency = makeRequest();
    badCurrency.payload.parameters.currencyCode = 'cny';
    const currencyFailure = expectFailure(await handleCreateDraft(badCurrency, makeDeps()));
    expect(currencyFailure.status).toBe(400);
    expect(currencyFailure.error.code).toBe('INVALID_PARAMETERS');
    expect(currencyFailure.error.details?.field).toBe('parameters.currencyCode');
  });

  it('requires weightPolicyRevision when sharing is approved_weights', async () => {
    const missing = makeRequest();
    missing.payload.parameters.sharing = 'approved_weights';
    const missingFailure = expectFailure(await handleCreateDraft(missing, makeDeps()));
    expect(missingFailure.status).toBe(400);
    expect(missingFailure.error.code).toBe('INVALID_PARAMETERS');
    expect(missingFailure.error.details?.field).toBe('parameters.weightPolicyRevision');

    const complete = makeRequest();
    complete.payload.parameters.sharing = 'approved_weights';
    complete.payload.parameters.weightPolicyRevision = { id: WEIGHT_POLICY_ID, expectedVersion: 7 };
    complete.payload.parameters.minimumQualificationRevision = {
      id: MIN_QUALIFICATION_ID,
      expectedVersion: 2,
    };
    const body = expectCompleted(await handleCreateDraft(complete, makeDeps()));
    expect(body.result.ruleVersion).toBe('42');
  });

  it('rejects a stale expectedVersion for a new idempotency key', async () => {
    const deps = makeDeps();
    expectCompleted(await handleCreateDraft(makeRequest(), deps));

    const stale = makeRequest();
    stale.idempotencyKey = 'wage-sharing-draft-0003';
    const { status, error } = expectFailure(await handleCreateDraft(stale, deps));

    expect(status).toBe(409);
    expect(error.code).toBe('VERSION_CONFLICT');
    expect(error.details?.committedVersion).toBe('42');
  });

  it('rejects unknown top-level properties and a wrong schemaVersion', async () => {
    const extra = { ...makeRequest(), unexpected: true };
    const extraFailure = expectFailure(await handleCreateDraft(extra, makeDeps()));
    expect(extraFailure.status).toBe(400);
    expect(extraFailure.error.code).toBe('INVALID_REQUEST');
    expect(extraFailure.error.details?.unknownKeys).toEqual(['unexpected']);

    const wrongVersion = makeRequest();
    wrongVersion.schemaVersion = 'u21-native-rule-authoring.1';
    const versionFailure = expectFailure(await handleCreateDraft(wrongVersion, makeDeps()));
    expect(versionFailure.status).toBe(400);
    expect(versionFailure.error.code).toBe('INVALID_SCHEMA_VERSION');
  });
});
