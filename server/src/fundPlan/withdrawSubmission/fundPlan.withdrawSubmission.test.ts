import { describe, expect, it } from 'vitest';
import {
  createInMemoryDeps,
  hashRequest,
  validateRequest,
  withdrawSubmission,
  type FundPlanSubmissionRecord,
  type WithdrawSubmissionRequest,
} from './fundPlan.withdrawSubmission.handler.js';

const FIXED_NOW = new Date('2024-05-01T08:30:00.000Z');

function seedSubmission(
  overrides: Partial<FundPlanSubmissionRecord> = {},
): FundPlanSubmissionRecord {
  return {
    fundPlanId: 'FP-1001',
    submissionId: 'SUB-2001',
    status: 'SUBMITTED',
    withdrawnAt: null,
    ...overrides,
  };
}

function validRequest(
  overrides: Partial<WithdrawSubmissionRequest> = {},
): WithdrawSubmissionRequest {
  return {
    fundPlanId: 'FP-1001',
    submissionId: 'SUB-2001',
    operatorId: 'USER-9001',
    reason: 'duplicated submission',
    idempotencyKey: 'idem-key-0001',
    ...overrides,
  };
}

describe('fundPlan.withdrawSubmission handler', () => {
  it('withdraws a submitted fund plan submission (happy path)', async () => {
    const deps = createInMemoryDeps({
      now: FIXED_NOW,
      submissions: [seedSubmission()],
    });

    const result = await withdrawSubmission(deps, validRequest());

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value).toEqual({
      fundPlanId: 'FP-1001',
      submissionId: 'SUB-2001',
      status: 'WITHDRAWN',
      withdrawnAt: FIXED_NOW.toISOString(),
      idempotentReplay: false,
    });

    const stored = await deps.fundPlanRepo.findSubmission('FP-1001', 'SUB-2001');
    expect(stored?.status).toBe('WITHDRAWN');
    expect(stored?.withdrawnAt).toBe(FIXED_NOW.toISOString());
  });

  it('rejects invalid arguments with INVALID_ARGUMENT', async () => {
    const deps = createInMemoryDeps({ submissions: [seedSubmission()] });

    const missingId = await withdrawSubmission(deps, {
      fundPlanId: '',
      submissionId: 'SUB-2001',
      operatorId: 'USER-9001',
      idempotencyKey: 'idem-key-0001',
    });
    expect(missingId.ok).toBe(false);
    if (missingId.ok) return;
    expect(missingId.error.code).toBe('INVALID_ARGUMENT');
    expect(missingId.error.details).toEqual({ field: 'fundPlanId' });

    const badKey = await withdrawSubmission(
      deps,
      validRequest({ idempotencyKey: 'short' }),
    );
    expect(badKey.ok).toBe(false);
    if (badKey.ok) return;
    expect(badKey.error.code).toBe('INVALID_ARGUMENT');
    expect(badKey.error.details).toEqual({ field: 'idempotencyKey' });

    const notObject = await withdrawSubmission(deps, null);
    expect(notObject.ok).toBe(false);
    if (notObject.ok) return;
    expect(notObject.error.code).toBe('INVALID_ARGUMENT');

    const tooLongReason = await withdrawSubmission(
      deps,
      validRequest({ reason: 'x'.repeat(513) }),
    );
    expect(tooLongReason.ok).toBe(false);
    if (tooLongReason.ok) return;
    expect(tooLongReason.error.details).toEqual({ field: 'reason' });
  });

  it('returns NOT_FOUND when the submission does not exist', async () => {
    const deps = createInMemoryDeps({ submissions: [] });
    const result = await withdrawSubmission(deps, validRequest());
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('NOT_FOUND');
  });

  it('is idempotent for repeated submissions with the same key', async () => {
    const deps = createInMemoryDeps({
      now: FIXED_NOW,
      submissions: [seedSubmission()],
    });

    const first = await withdrawSubmission(deps, validRequest());
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.value.idempotentReplay).toBe(false);

    const second = await withdrawSubmission(deps, validRequest());
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.value.idempotentReplay).toBe(true);
    expect(second.value.withdrawnAt).toBe(first.value.withdrawnAt);
    expect(second.value.status).toBe('WITHDRAWN');
  });

  it('rejects reuse of an idempotency key with a different payload', async () => {
    const deps = createInMemoryDeps({
      now: FIXED_NOW,
      submissions: [seedSubmission()],
    });

    const first = await withdrawSubmission(deps, validRequest());
    expect(first.ok).toBe(true);

    const conflicting = await withdrawSubmission(
      deps,
      validRequest({ reason: 'different reason' }),
    );
    expect(conflicting.ok).toBe(false);
    if (conflicting.ok) return;
    expect(conflicting.error.code).toBe('IDEMPOTENCY_MISMATCH');
  });

  it('validateRequest and hashRequest are deterministic', () => {
    const validated = validateRequest(validRequest());
    expect(validated.ok).toBe(true);
    if (!validated.ok) return;
    expect(hashRequest(validated.value)).toBe(hashRequest(validated.value));
    expect(hashRequest(validated.value)).toMatch(/^[0-9a-f]{64}$/);
  });
});
