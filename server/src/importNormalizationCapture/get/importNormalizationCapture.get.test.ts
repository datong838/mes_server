import { describe, it, expect, vi } from 'vitest';
import {
  getCapture,
  validateRequest,
  type CaptureRepo,
  type CaptureRecord,
} from './importNormalizationCapture.get.handler.js';

const TENANT = 'tenant-001';
const CAPTURE_ID = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
const CAPTURE_DATE = '2024-05-01';

function makeRecord(): CaptureRecord {
  return {
    tenantId: TENANT,
    captureId: CAPTURE_ID,
    captureDate: CAPTURE_DATE,
    sourceSystem: 'ERP',
    status: 'NORMALIZED',
    normalizedCount: 42,
    createdAt: '2024-05-01T10:00:00.000Z',
    updatedAt: '2024-05-01T10:05:00.000Z',
  };
}

function makeRepo(record: CaptureRecord | null): CaptureRepo {
  return { findOne: vi.fn(async () => record) };
}

describe('importNormalizationCapture.get', () => {
  it('returns the record on the happy path with tenant + date anchor', async () => {
    const repo = makeRepo(makeRecord());
    const result = await getCapture(repo, {
      tenantId: TENANT,
      captureId: CAPTURE_ID,
      captureDate: CAPTURE_DATE,
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.captureId).toBe(CAPTURE_ID);
      expect(result.data.tenantId).toBe(TENANT);
    }
    expect(repo.findOne).toHaveBeenCalledWith({
      tenantId: TENANT,
      captureId: CAPTURE_ID,
      captureDate: CAPTURE_DATE,
    });
  });

  it('rejects invalid arguments (missing tenant / bad date / bad uuid)', async () => {
    const repo = makeRepo(makeRecord());

    const noTenant = await getCapture(repo, {
      captureId: CAPTURE_ID,
      captureDate: CAPTURE_DATE,
    });
    expect(noTenant.ok).toBe(false);
    if (!noTenant.ok) expect(noTenant.code).toBe('INVALID_ARGUMENT');

    const badDate = await getCapture(repo, {
      tenantId: TENANT,
      captureId: CAPTURE_ID,
      captureDate: '2024-13-40',
    });
    expect(badDate.ok).toBe(false);
    if (!badDate.ok) expect(badDate.code).toBe('INVALID_ARGUMENT');

    const badId = await getCapture(repo, {
      tenantId: TENANT,
      captureId: 'not-a-uuid',
      captureDate: CAPTURE_DATE,
    });
    expect(badId.ok).toBe(false);
    if (!badId.ok) expect(badId.code).toBe('INVALID_ARGUMENT');

    expect(repo.findOne).not.toHaveBeenCalled();
  });

  it('is idempotent on repeated identical reads', async () => {
    const repo = makeRepo(makeRecord());
    const input = {
      tenantId: TENANT,
      captureId: CAPTURE_ID,
      captureDate: CAPTURE_DATE,
    };

    const first = await getCapture(repo, input);
    const second = await getCapture(repo, input);

    expect(first).toEqual(second);
    expect(repo.findOne).toHaveBeenCalledTimes(2);
  });

  it('returns NOT_FOUND when the anchored lookup misses', async () => {
    const repo = makeRepo(null);
    const result = await getCapture(repo, {
      tenantId: TENANT,
      captureId: CAPTURE_ID,
      captureDate: CAPTURE_DATE,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('NOT_FOUND');
  });

  it('validateRequest trims and accepts a well-formed anchor', () => {
    const v = validateRequest({
      tenantId: ` ${TENANT} `,
      captureId: CAPTURE_ID,
      captureDate: CAPTURE_DATE,
    });
    expect(v.ok).toBe(true);
    if (v.ok) expect(v.value.tenantId).toBe(TENANT);
  });
});
