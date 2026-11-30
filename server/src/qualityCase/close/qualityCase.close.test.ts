import { describe, expect, it, beforeEach } from 'vitest';
import {
  createQualityCaseCloseHandler,
  FixedClock,
  InMemoryIdempotencyStore,
  InMemoryQualityCaseRepo,
  type CloseQualityCaseResponse,
  type HandlerResult,
  type QualityCaseRecord,
} from './qualityCase.close.handler.js';

const TENANT = 'tenant-001';
const CASE_ID = 'case-001';
const OPERATOR = 'user-42';
const IDEMP_KEY = 'idem-key-0001';
const FIXED_NOW = new Date('2024-06-01T10:00:00.000Z');

function seedOpenCase(repo: InMemoryQualityCaseRepo): QualityCaseRecord {
  const record: QualityCaseRecord = {
    id: CASE_ID,
    tenantId: TENANT,
    status: 'open',
    closedAt: null,
    closedBy: null,
    closeRemark: null,
    version: 1,
  };
  repo.seed(record);
  return record;
}

function validRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    tenantId: TENANT,
    caseId: CASE_ID,
    operatorId: OPERATOR,
    remark: 'resolved after review',
    idempotencyKey: IDEMP_KEY,
    ...overrides,
  };
}

function expectOk(result: HandlerResult<CloseQualityCaseResponse>): CloseQualityCaseResponse {
  if (!result.ok) {
    throw new Error(`expected ok result, got error ${result.error.code}: ${result.error.message}`);
  }
  return result.data;
}

describe('qualityCase.close handler', () => {
  let repo: InMemoryQualityCaseRepo;
  let idempotency: InMemoryIdempotencyStore;
  let handler: (input: unknown) => Promise<HandlerResult<CloseQualityCaseResponse>>;

  beforeEach(() => {
    repo = new InMemoryQualityCaseRepo();
    idempotency = new InMemoryIdempotencyStore();
    handler = createQualityCaseCloseHandler({ repo, idempotency, clock: new FixedClock(FIXED_NOW) });
  });

  it('closes an open case successfully (happy path)', async () => {
    seedOpenCase(repo);
    const result = await handler(validRequest());
    const data = expectOk(result);

    expect(data.caseId).toBe(CASE_ID);
    expect(data.status).toBe('closed');
    expect(data.closedBy).toBe(OPERATOR);
    expect(data.closedAt).toBe(FIXED_NOW.toISOString());
    expect(data.closeRemark).toBe('resolved after review');
    expect(data.version).toBe(2);
    expect(data.idempotentReplay).toBe(false);

    const persisted = await repo.findById(TENANT, CASE_ID);
    expect(persisted?.status).toBe('closed');
    expect(persisted?.version).toBe(2);
  });

  it('rejects invalid arguments with INVALID_ARGUMENT', async () => {
    seedOpenCase(repo);

    const missingTenant = await handler(validRequest({ tenantId: '' }));
    expect(missingTenant.ok).toBe(false);
    if (!missingTenant.ok) {
      expect(missingTenant.error.code).toBe('INVALID_ARGUMENT');
      expect(missingTenant.error.details?.field).toBe('tenantId');
    }

    const badKey = await handler(validRequest({ idempotencyKey: 'short' }));
    expect(badKey.ok).toBe(false);
    if (!badKey.ok) {
      expect(badKey.error.code).toBe('INVALID_ARGUMENT');
      expect(badKey.error.details?.field).toBe('idempotencyKey');
    }

    const longRemark = await handler(validRequest({ remark: 'x'.repeat(501) }));
    expect(longRemark.ok).toBe(false);
    if (!longRemark.ok) {
      expect(longRemark.error.code).toBe('INVALID_ARGUMENT');
      expect(longRemark.error.details?.field).toBe('remark');
    }

    const notObject = await handler('not-an-object');
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) {
      expect(notObject.error.code).toBe('INVALID_ARGUMENT');
    }

    const persisted = await repo.findById(TENANT, CASE_ID);
    expect(persisted?.status).toBe('open');
  });

  it('is idempotent on duplicate submission with same key', async () => {
    seedOpenCase(repo);

    const first = expectOk(await handler(validRequest()));
    expect(first.idempotentReplay).toBe(false);

    const second = expectOk(await handler(validRequest()));
    expect(second.idempotentReplay).toBe(true);
    expect(second.caseId).toBe(first.caseId);
    expect(second.closedAt).toBe(first.closedAt);
    expect(second.version).toBe(first.version);

    const persisted = await repo.findById(TENANT, CASE_ID);
    expect(persisted?.version).toBe(2);
  });

  it('returns CASE_NOT_FOUND for unknown case', async () => {
    const result = await handler(validRequest({ caseId: 'case-missing' }));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('CASE_NOT_FOUND');
    }
  });

  it('returns CASE_ALREADY_CLOSED when closing a closed case with a new key', async () => {
    seedOpenCase(repo);
    expectOk(await handler(validRequest()));

    const result = await handler(validRequest({ idempotencyKey: 'idem-key-0002' }));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('CASE_ALREADY_CLOSED');
    }
  });

  it('returns IDEMPOTENCY_CONFLICT when key reused for another case', async () => {
    seedOpenCase(repo);
    repo.seed({
      id: 'case-002',
      tenantId: TENANT,
      status: 'open',
      closedAt: null,
      closedBy: null,
      closeRemark: null,
      version: 1,
    });

    expectOk(await handler(validRequest()));

    const result = await handler(validRequest({ caseId: 'case-002' }));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('IDEMPOTENCY_CONFLICT');
    }
  });
});
