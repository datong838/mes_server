import { describe, expect, it } from 'vitest';
import {
  ReviseDraftService,
  UomDraftRepo,
  UomReviseErrorCode,
  defaultUomDraftRepo,
  handler,
} from './master.uom.reviseDraft.handler.js';
import type { ReviseDraftRequest, UomDraftRecord } from './master.uom.reviseDraft.handler.js';

function seedRecord(overrides: Partial<UomDraftRecord> = {}): UomDraftRecord {
  return {
    id: 'uom-1',
    version: 1,
    code: 'KG',
    name: 'Kilogram',
    ratio: 1,
    precision: 3,
    remark: 'base',
    status: 'draft',
    updatedAt: '2024-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeRepo(): UomDraftRepo {
  const repo = new UomDraftRepo();
  repo.seed(seedRecord());
  return repo;
}

function validRequest(overrides: Partial<ReviseDraftRequest> = {}): ReviseDraftRequest {
  return {
    id: 'uom-1',
    expectedVersion: 1,
    idempotencyKey: 'idem-1',
    patch: { name: 'Kilogram (revised)', ratio: 1.5 },
    ...overrides,
  };
}

describe('master.uom.reviseDraft handler', () => {
  it('revises a draft on the happy path', () => {
    const repo = makeRepo();
    const resp = handler(validRequest(), repo);
    expect(resp.ok).toBe(true);
    expect(resp.code).toBe('OK');
    expect(resp.resultKind).toBe('revised');
    expect(typeof resp.receiptId).toBe('string');
    expect(resp.idempotencyKey).toBe('idem-1');
    expect(resp.data).toBeDefined();
    expect(resp.data?.version).toBe(2);
    expect(resp.data?.name).toBe('Kilogram (revised)');
    expect(resp.data?.ratio).toBe(1.5);
    expect(resp.data?.code).toBe('KG');
    expect(resp.data?.status).toBe('draft');
  });

  it('rejects invalid input with INVALID_INPUT', () => {
    const repo = makeRepo();
    const bad = handler({ id: '', expectedVersion: -1, idempotencyKey: '', patch: {} }, repo);
    expect(bad.ok).toBe(false);
    expect(bad.code).toBe(UomReviseErrorCode.INVALID_INPUT);

    const notObject = handler('nope', repo);
    expect(notObject.ok).toBe(false);
    expect(notObject.code).toBe(UomReviseErrorCode.INVALID_INPUT);

    const badRatio = handler(validRequest({ patch: { ratio: -2 } }), repo);
    expect(badRatio.ok).toBe(false);
    expect(badRatio.code).toBe(UomReviseErrorCode.INVALID_INPUT);
  });

  it('replays the same receipt for a duplicate idempotency key', () => {
    const repo = makeRepo();
    const first = handler(validRequest(), repo);
    expect(first.ok).toBe(true);
    expect(first.resultKind).toBe('revised');

    const second = handler(validRequest(), repo);
    expect(second.ok).toBe(true);
    expect(second.resultKind).toBe('replayed');
    expect(second.receiptId).toBe(first.receiptId);
    expect(second.data?.version).toBe(first.data?.version);
  });

  it('reports VERSION_CONFLICT when expectedVersion is stale', () => {
    const repo = makeRepo();
    const resp = handler(validRequest({ expectedVersion: 99 }), repo);
    expect(resp.ok).toBe(false);
    expect(resp.code).toBe(UomReviseErrorCode.VERSION_CONFLICT);
  });

  it('reports NOT_FOUND for unknown draft id', () => {
    const repo = makeRepo();
    const resp = handler(validRequest({ id: 'missing' }), repo);
    expect(resp.ok).toBe(false);
    expect(resp.code).toBe(UomReviseErrorCode.NOT_FOUND);
  });

  it('reports IDEMPOTENCY_CONFLICT when key reused with different payload', () => {
    const repo = makeRepo();
    const first = handler(validRequest(), repo);
    expect(first.ok).toBe(true);
    const second = handler(validRequest({ patch: { name: 'Other' } }), repo);
    expect(second.ok).toBe(false);
    expect(second.code).toBe(UomReviseErrorCode.IDEMPOTENCY_CONFLICT);
  });

  it('service can be constructed with injected id and clock', () => {
    const repo = makeRepo();
    const service = new ReviseDraftService(repo, () => 'fixed-receipt', () => '2024-02-02T00:00:00.000Z');
    const resp = service.revise(validRequest());
    expect(resp.ok).toBe(true);
    expect(resp.receiptId).toBe('fixed-receipt');
    expect(resp.data?.updatedAt).toBe('2024-02-02T00:00:00.000Z');
  });

  it('default repo is exported and usable', () => {
    expect(defaultUomDraftRepo).toBeInstanceOf(UomDraftRepo);
  });
});
