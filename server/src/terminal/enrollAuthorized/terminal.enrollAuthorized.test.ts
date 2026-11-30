import { describe, expect, it } from 'vitest';
import {
  createTerminalEnrollAuthorizedHandler,
  TerminalEnrollAuthorizedService,
  validateEnrollAuthorizedRequest,
  type EnrollmentRecord,
  type EnrollmentRepo,
  type TerminalRecord,
  type TerminalRepo,
} from './terminal.enrollAuthorized.handler.js';

function createFakes(initial: TerminalRecord | null) {
  const terminals = new Map<string, TerminalRecord>();
  if (initial != null) {
    terminals.set(`${initial.tenantId}:${initial.terminalId}`, { ...initial });
  }
  const enrollments = new Map<string, EnrollmentRecord>();

  const terminalRepo: TerminalRepo = {
    async findTerminal(tenantId, terminalId) {
      return terminals.get(`${tenantId}:${terminalId}`) ?? null;
    },
    async markAuthorized(tenantId, terminalId, authorizedAt) {
      const key = `${tenantId}:${terminalId}`;
      const current = terminals.get(key);
      if (current != null) {
        terminals.set(key, { ...current, status: 'active', authorizedAt });
      }
    },
  };

  const enrollmentRepo: EnrollmentRepo = {
    async findByIdempotencyKey(tenantId, idempotencyKey) {
      return enrollments.get(`${tenantId}:${idempotencyKey}`) ?? null;
    },
    async insert(record) {
      enrollments.set(`${record.tenantId}:${record.idempotencyKey}`, { ...record });
    },
  };

  return { terminalRepo, enrollmentRepo, terminals, enrollments };
}

const baseTerminal: TerminalRecord = {
  tenantId: 'tenant-1',
  terminalId: 'term-1',
  deviceFingerprint: 'fp-abc',
  status: 'pending',
  authorizedAt: null,
};

const validRequest = {
  tenantId: 'tenant-1',
  terminalId: 'term-1',
  deviceFingerprint: 'fp-abc',
  operatorId: 'op-1',
  idempotencyKey: 'idem-1',
};

describe('terminal.enrollAuthorized', () => {
  it('authorizes a pending terminal (normal path)', async () => {
    const fakes = createFakes(baseTerminal);
    const handler = createTerminalEnrollAuthorizedHandler({
      terminalRepo: fakes.terminalRepo,
      enrollmentRepo: fakes.enrollmentRepo,
      clock: { now: () => new Date('2024-01-01T00:00:00.000Z') },
      idGenerator: { next: () => 'enr-1' },
    });

    const result = await handler(validRequest);
    expect(result.status).toBe(201);
    expect(result.body.ok).toBe(true);
    const data = result.body.data as Record<string, unknown>;
    expect(data.enrollmentId).toBe('enr-1');
    expect(data.status).toBe('authorized');
    expect(data.authorizedAt).toBe('2024-01-01T00:00:00.000Z');
    expect(fakes.terminals.get('tenant-1:term-1')?.status).toBe('active');
  });

  it('rejects invalid request payload', async () => {
    const fakes = createFakes(baseTerminal);
    const handler = createTerminalEnrollAuthorizedHandler({
      terminalRepo: fakes.terminalRepo,
      enrollmentRepo: fakes.enrollmentRepo,
    });

    const result = await handler({ tenantId: 'tenant-1' });
    expect(result.status).toBe(400);
    expect(result.body.ok).toBe(false);
    expect(result.body.code).toBe('INVALID_REQUEST');

    expect(() => validateEnrollAuthorizedRequest(null)).toThrow();
    expect(() => validateEnrollAuthorizedRequest('nope')).toThrow();
  });

  it('is idempotent on repeated submission', async () => {
    const fakes = createFakes(baseTerminal);
    const service = new TerminalEnrollAuthorizedService({
      terminalRepo: fakes.terminalRepo,
      enrollmentRepo: fakes.enrollmentRepo,
      clock: { now: () => new Date('2024-01-01T00:00:00.000Z') },
      idGenerator: { next: () => 'enr-1' },
    });

    const first = await service.enroll(validateEnrollAuthorizedRequest(validRequest));
    const second = await service.enroll(validateEnrollAuthorizedRequest(validRequest));

    expect(first.status).toBe('authorized');
    expect(second.status).toBe('already_authorized');
    expect(second.enrollmentId).toBe(first.enrollmentId);
    expect(fakes.enrollments.size).toBe(1);
  });

  it('rejects fingerprint mismatch and missing terminal', async () => {
    const fakes = createFakes(baseTerminal);
    const handler = createTerminalEnrollAuthorizedHandler({
      terminalRepo: fakes.terminalRepo,
      enrollmentRepo: fakes.enrollmentRepo,
    });

    const mismatch = await handler({ ...validRequest, deviceFingerprint: 'fp-other' });
    expect(mismatch.status).toBe(409);
    expect(mismatch.body.code).toBe('FINGERPRINT_MISMATCH');

    const missing = await handler({ ...validRequest, terminalId: 'term-unknown' });
    expect(missing.status).toBe(404);
    expect(missing.body.code).toBe('TERMINAL_NOT_FOUND');
  });
});
