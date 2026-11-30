import { describe, expect, it } from 'vitest';
import {
  InMemoryReturnRepo,
  createPostReturnHandler,
  validatePostReturnRequest,
  type PostReturnRequest,
} from './auxMaterial.postReturn.handler.js';

function validRequest(overrides: Partial<PostReturnRequest> = {}): PostReturnRequest {
  return {
    requestId: 'req-001',
    tenantId: 'tenant-a',
    operatorId: 'user-1',
    warehouseCode: 'WH-01',
    returnReason: 'excess material',
    lines: [
      { materialCode: 'MAT-001', quantity: 2, unit: 'KG', batchNo: 'B-1' },
      { materialCode: 'MAT-002', quantity: 3.5, unit: 'L' },
    ],
    ...overrides,
  };
}

describe('auxMaterial.postReturn handler', () => {
  it('posts a valid return and computes total quantity', async () => {
    const handler = createPostReturnHandler(new InMemoryReturnRepo());
    const result = await handler(validRequest());

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.status).toBe('POSTED');
      expect(result.data.requestId).toBe('req-001');
      expect(result.data.totalQuantity).toBe(5.5);
      expect(result.data.returnId.length).toBeGreaterThan(0);
    }
  });

  it('rejects invalid arguments with INVALID_ARGUMENT', async () => {
    const handler = createPostReturnHandler(new InMemoryReturnRepo());

    const missingLines = await handler(validRequest({ lines: [] }));
    expect(missingLines.ok).toBe(false);
    if (!missingLines.ok) {
      expect(missingLines.code).toBe('INVALID_ARGUMENT');
    }

    const badQuantity = await handler({
      ...validRequest(),
      lines: [{ materialCode: 'MAT-001', quantity: -1, unit: 'KG' }],
    });
    expect(badQuantity.ok).toBe(false);
    if (!badQuantity.ok) {
      expect(badQuantity.code).toBe('INVALID_ARGUMENT');
    }

    const notObject = await handler('not-an-object');
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) {
      expect(notObject.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('is idempotent for duplicate requestId submissions', async () => {
    const repo = new InMemoryReturnRepo();
    const handler = createPostReturnHandler(repo);

    const first = await handler(validRequest());
    const second = await handler(validRequest());

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(second.data.returnId).toBe(first.data.returnId);
      expect(second.data.postedAt).toBe(first.data.postedAt);
    }
  });

  it('validates request shape directly', () => {
    const ok = validatePostReturnRequest(validRequest());
    expect(ok.ok).toBe(true);

    const bad = validatePostReturnRequest({ ...validRequest(), tenantId: '' });
    expect(bad.ok).toBe(false);
    if (!bad.ok) {
      expect(bad.code).toBe('INVALID_ARGUMENT');
    }
  });
});
