import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import handler, {
  clearIdempotencyCache,
  findExemptionBasisById,
  handler as namedHandler,
  putExemptionBasis,
  type ExemptionBasisDetailResponse,
  type ExemptionBasisRecord,
} from './quality.exemptionBasis.detail.handler.js';

function expectOk(response: ExemptionBasisDetailResponse): void {
  expect(response.ok).toBe(true);
  expect(response.code).toBe('OK');
  expect(response.resultKind).toBe('DETAIL');
  expect(response.data).not.toBeNull();
}

describe('quality.exemptionBasis.detail handler', () => {
  it('returns the detail view of an existing exemption basis (normal path)', async () => {
    const response = await handler({ exemptionBasisId: 'eb-0001' });

    expectOk(response);
    expect(response.receiptId).toMatch(/^rcpt-detail-/);
    expect(response.idempotencyKey.length).toBeGreaterThan(0);

    const data = response.data;
    expect(data?.id).toBe('eb-0001');
    expect(data?.tenantId).toBe('tenant-default');
    expect(data?.code).toBe('EB-0001');
    expect(data?.status).toBe('ACTIVE');
    expect(data?.basisType).toBe('LEGAL');
    expect(data?.version).toBe(3);
    expect(data?.auditTrail).toBeNull();
    expect(typeof data?.retrievedAt).toBe('string');

    // default export 与 named export 指向同一实现
    expect(handler).toBe(namedHandler);
  });

  it('includes the audit trail when includeAudit=true', async () => {
    const response = await handler({ exemptionBasisId: 'eb-0001', includeAudit: true });

    expectOk(response);
    const auditTrail = response.data?.auditTrail;
    expect(Array.isArray(auditTrail)).toBe(true);
    expect(auditTrail?.length).toBe(3);
    expect(auditTrail?.[0]?.action).toBe('CREATED');
    expect(auditTrail?.[2]?.actor).toBe('u-qa-007');
  });

  it('rejects malformed payloads with INVALID_ARGUMENT', async () => {
    const invalidPayloads: unknown[] = [
      null,
      undefined,
      42,
      'eb-0001',
      [],
      {},
      { exemptionBasisId: '' },
      { exemptionBasisId: '   ' },
      { exemptionBasisId: 123 },
      { exemptionBasisId: 'bad id!' },
      { exemptionBasisId: '-eb-0001' },
      { exemptionBasisId: 'a'.repeat(65) },
      { exemptionBasisId: 'eb-0001', idempotencyKey: 7 },
      { exemptionBasisId: 'eb-0001', idempotencyKey: '' },
      { exemptionBasisId: 'eb-0001', idempotencyKey: 'k'.repeat(129) },
      { exemptionBasisId: 'eb-0001', includeAudit: 'yes' },
    ];

    for (const payload of invalidPayloads) {
      const response = await handler(payload);
      expect(response.ok).toBe(false);
      expect(response.code).toBe('INVALID_ARGUMENT');
      expect(response.data).toBeNull();
      expect(response.resultKind).toBe('DETAIL');
      expect(response.receiptId).toMatch(/^rcpt-detail-/);
    }
  });

  it('is idempotent for repeated submissions with the same idempotencyKey', async () => {
    const idempotencyKey = `idem-${randomUUID()}`;
    const request = { exemptionBasisId: 'eb-0001', idempotencyKey, includeAudit: true };

    const first = await handler(request);
    const second = await handler(request);

    expectOk(first);
    expect(second).toEqual(first);
    expect(second.receiptId).toBe(first.receiptId);
    expect(second.idempotencyKey).toBe(idempotencyKey);
  });

  it('rejects reuse of an idempotencyKey with a different payload', async () => {
    const idempotencyKey = `idem-${randomUUID()}`;

    const first = await handler({ exemptionBasisId: 'eb-0001', idempotencyKey });
    expectOk(first);

    const conflict = await handler({ exemptionBasisId: 'eb-0002', idempotencyKey });
    expect(conflict.ok).toBe(false);
    expect(conflict.code).toBe('IDEMPOTENCY_CONFLICT');
    expect(conflict.data).toBeNull();
    expect(conflict.idempotencyKey).toBe(idempotencyKey);
  });

  it('returns NOT_FOUND for unknown ids and stays stable across retries', async () => {
    const idempotencyKey = `idem-${randomUUID()}`;

    const first = await handler({ exemptionBasisId: 'eb-missing', idempotencyKey });
    const second = await handler({ exemptionBasisId: 'eb-missing', idempotencyKey });

    expect(first.ok).toBe(false);
    expect(first.code).toBe('NOT_FOUND');
    expect(second.code).toBe('NOT_FOUND');
    expect(second.data).toBeNull();
  });

  it('serves a stable snapshot for a cached key even after the record changes', async () => {
    clearIdempotencyCache();

    const id = `eb-${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const base: Omit<ExemptionBasisRecord, 'version' | 'updatedAt'> = {
      id,
      tenantId: 'tenant-default',
      code: 'EB-DYN',
      name: 'Dynamic basis created in test',
      basisType: 'INTERNAL',
      description: 'fixture record for the detail handler test',
      status: 'DRAFT',
      effectiveFrom: '2024-05-01T00:00:00.000Z',
      effectiveTo: null,
      createdAt: '2024-05-01T00:00:00.000Z',
      createdBy: 'tester',
      updatedBy: 'tester',
      auditTrail: [],
    };

    putExemptionBasis({ ...base, version: 1, updatedAt: '2024-05-01T00:00:00.000Z' });
    expect(findExemptionBasisById(id)?.version).toBe(1);

    const idempotencyKey = `idem-${randomUUID()}`;
    const first = await handler({ exemptionBasisId: id, idempotencyKey });
    expectOk(first);
    expect(first.data?.version).toBe(1);

    putExemptionBasis({ ...base, version: 2, updatedAt: '2024-06-01T00:00:00.000Z' });

    const replay = await handler({ exemptionBasisId: id, idempotencyKey });
    expect(replay).toEqual(first);

    const fresh = await handler({ exemptionBasisId: id });
    expectOk(fresh);
    expect(fresh.data?.version).toBe(2);
  });
});
