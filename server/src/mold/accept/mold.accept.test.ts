import { describe, expect, it } from 'vitest';
import { createMoldAcceptHandler, MoldAcceptError } from './mold.accept.handler.js';

const SCHEMA_VERSION = 'u21-normal-consumer.design.1' as const;

interface RequestOverrides {
  baseRequest?: Record<string, unknown>;
  normalQualityAdmission?: Record<string, unknown>;
}

function makeRequest(overrides: RequestOverrides = {}) {
  return {
    schemaVersion: SCHEMA_VERSION,
    baseRequest: overrides.baseRequest ?? { moldId: 'M-001', requestId: 'req-001' },
    normalQualityAdmission: overrides.normalQualityAdmission ?? { result: 'PASS' },
  };
}

function expectMoldAcceptError(fn: () => void, code: MoldAcceptError['code']): MoldAcceptError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(MoldAcceptError);
    if (error instanceof MoldAcceptError) {
      expect(error.code).toBe(code);
      return error;
    }
    throw error;
  }
  throw new Error(`expected MoldAcceptError with code ${code}`);
}

describe('mold.accept handler', () => {
  it('accepts a valid mold request', () => {
    const handler = createMoldAcceptHandler({ now: () => new Date('2025-01-02T03:04:05.000Z') });
    const response = handler(makeRequest());

    expect(response.schemaVersion).toBe(SCHEMA_VERSION);
    expect(response.baseResult.accepted).toBe(true);
    expect(response.baseResult.moldId).toBe('M-001');
    expect(response.baseResult.acceptedAt).toBe('2025-01-02T03:04:05.000Z');
    expect(response.baseResult.acceptanceId).toMatch(/^MA-[0-9a-f]{8}$/);
    expect(response.normalQualityResult.admitted).toBe(true);
    expect(response.normalQualityResult.qualityRecordId).toMatch(/^MQ-[0-9a-f]{8}$/);
  });

  it('rejects an invalid request payload', () => {
    const handler = createMoldAcceptHandler();
    const error = expectMoldAcceptError(
      () => handler({ ...makeRequest(), unexpected: true }),
      'UNKNOWN_FIELD',
    );

    expect(error.status).toBe(400);
  });

  it('is idempotent for duplicate submissions with the same requestId', () => {
    const handler = createMoldAcceptHandler({ now: () => new Date('2025-02-03T04:05:06.000Z') });
    const payload = makeRequest({ baseRequest: { moldId: 'M-002', requestId: 'req-dup' } });

    const first = handler(payload);
    const second = handler(payload);

    expect(second).toEqual(first);
    expect(second.baseResult.acceptanceId).toBe(first.baseResult.acceptanceId);
    expect(second.normalQualityResult.qualityRecordId).toBe(first.normalQualityResult.qualityRecordId);
  });

  it('rejects idempotency key reuse with a different payload', () => {
    const handler = createMoldAcceptHandler();
    handler(makeRequest({ baseRequest: { moldId: 'M-003', requestId: 'req-conflict' } }));

    const error = expectMoldAcceptError(
      () =>
        handler(
          makeRequest({
            baseRequest: { moldId: 'M-003', requestId: 'req-conflict' },
            normalQualityAdmission: { result: 'PASS', extra: 'changed' },
          }),
        ),
      'IDEMPOTENCY_CONFLICT',
    );

    expect(error.status).toBe(409);
  });

  it('rejects a failed normal quality admission', () => {
    const handler = createMoldAcceptHandler();
    const error = expectMoldAcceptError(
      () => handler(makeRequest({ normalQualityAdmission: { result: 'FAIL' } })),
      'QUALITY_REJECTED',
    );

    expect(error.status).toBe(422);
  });
});
