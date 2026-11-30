import { describe, expect, it } from 'vitest';
import {
  InMemoryQualityCaseRepo,
  registerQualityCase,
  validateRegisterRequest,
  type QualityCaseRegisterDeps,
} from './qualityCase.register.handler.js';

function makeDeps(): QualityCaseRegisterDeps {
  let seq = 0;
  return {
    repo: new InMemoryQualityCaseRepo(),
    now: () => new Date('2024-01-01T00:00:00.000Z'),
    newId: () => `id-${++seq}`,
  };
}

const validInput = {
  caseCode: 'QC-001',
  title: 'Login flow regression',
  description: 'Verify login works',
  severity: 'high',
  ownerId: 'user-1',
  tags: ['auth', 'smoke'],
  idempotencyKey: 'idem-1',
};

describe('qualityCase.register', () => {
  it('registers a valid quality case (happy path)', async () => {
    const deps = makeDeps();
    const result = await registerQualityCase(validInput, deps);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.idempotentReplay).toBe(false);
      expect(result.data.caseCode).toBe('QC-001');
      expect(result.data.status).toBe('draft');
      expect(result.data.tags).toEqual(['auth', 'smoke']);
      expect(result.data.createdAt).toBe('2024-01-01T00:00:00.000Z');
    }
  });

  it('rejects invalid arguments with INVALID_ARGUMENT', async () => {
    const deps = makeDeps();
    const bad = await registerQualityCase({ ...validInput, caseCode: 'bad code' }, deps);
    expect(bad.ok).toBe(false);
    if (!bad.ok) {
      expect(bad.error.code).toBe('INVALID_ARGUMENT');
      expect(bad.error.details?.field).toBe('caseCode');
    }

    const missing = await registerQualityCase({ ...validInput, idempotencyKey: '' }, deps);
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.error.code).toBe('INVALID_ARGUMENT');
    }

    const notObject = await registerQualityCase(null, deps);
    expect(notObject.ok).toBe(false);
  });

  it('replays idempotently on duplicate submission', async () => {
    const deps = makeDeps();
    const first = await registerQualityCase(validInput, deps);
    const second = await registerQualityCase(validInput, deps);
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(second.idempotentReplay).toBe(true);
      expect(second.data.id).toBe(first.data.id);
    }
  });

  it('detects idempotency conflict and duplicate caseCode', async () => {
    const deps = makeDeps();
    await registerQualityCase(validInput, deps);

    const conflict = await registerQualityCase(
      { ...validInput, caseCode: 'QC-002' },
      deps,
    );
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) {
      expect(conflict.error.code).toBe('IDEMPOTENCY_CONFLICT');
    }

    const dupCode = await registerQualityCase(
      { ...validInput, idempotencyKey: 'idem-2' },
      deps,
    );
    expect(dupCode.ok).toBe(false);
    if (!dupCode.ok) {
      expect(dupCode.error.code).toBe('DUPLICATE_CASE_CODE');
    }
  });

  it('validateRegisterRequest normalizes optional fields', () => {
    const res = validateRegisterRequest({
      caseCode: 'QC-100',
      title: '  Trimmed title  ',
      severity: 'low',
      ownerId: 'user-9',
      idempotencyKey: 'idem-100',
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.value.title).toBe('Trimmed title');
      expect(res.value.status).toBe('draft');
      expect(res.value.tags).toEqual([]);
      expect(res.value.description).toBe('');
    }
  });
});
