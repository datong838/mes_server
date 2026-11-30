import { describe, it, expect } from 'vitest';
import {
  InMemoryDemandRepo,
  AuthorizeDraftService,
  AuthorizeDraftHandler,
  createAuthorizeDraftHandler,
  validateRequest,
  type DemandRecord,
  type AuthorizeDraftRequest,
} from './demand.authorizeDraft.handler.js';

function seedRecord(overrides?: Partial<DemandRecord>): DemandRecord {
  return {
    demandId: 'D-1001',
    tenantId: 'T-1',
    status: 'draft',
    authorizedBy: null,
    authorizedAt: null,
    version: 1,
    ...overrides,
  };
}

function validRequest(overrides?: Partial<AuthorizeDraftRequest>): AuthorizeDraftRequest {
  return {
    demandId: 'D-1001',
    tenantId: 'T-1',
    operatorId: 'U-9',
    idempotencyKey: 'idem-1',
    ...overrides,
  };
}

describe('demand.authorizeDraft validateRequest', () => {
  it('accepts a valid request', () => {
    const res = validateRequest(validRequest());
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.value.demandId).toBe('D-1001');
      expect(res.value.tenantId).toBe('T-1');
    }
  });

  it('rejects non-object input', () => {
    const res = validateRequest(null);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('rejects missing idempotencyKey', () => {
    const res = validateRequest({ demandId: 'D-1', tenantId: 'T-1', operatorId: 'U-1' });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('INVALID_ARGUMENT');
      expect(res.message).toContain('idempotencyKey');
    }
  });
});

describe('demand.authorizeDraft service', () => {
  it('authorizes a draft demand', async () => {
    const repo = new InMemoryDemandRepo([seedRecord()]);
    const service = new AuthorizeDraftService(repo, () => '2024-01-01T00:00:00.000Z');
    const res = await service.authorize(validRequest());
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.data.status).toBe('authorized');
      expect(res.data.authorizedBy).toBe('U-9');
      expect(res.data.authorizedAt).toBe('2024-01-01T00:00:00.000Z');
      expect(res.data.version).toBe(2);
      expect(res.data.idempotentReplay).toBe(false);
    }
  });

  it('returns NOT_FOUND for unknown demand', async () => {
    const repo = new InMemoryDemandRepo([]);
    const service = new AuthorizeDraftService(repo);
    const res = await service.authorize(validRequest({ demandId: 'D-missing' }));
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('NOT_FOUND');
    }
  });

  it('replays idempotent result on duplicate submission', async () => {
    const repo = new InMemoryDemandRepo([seedRecord()]);
    const service = new AuthorizeDraftService(repo, () => '2024-01-01T00:00:00.000Z');
    const first = await service.authorize(validRequest());
    expect(first.ok).toBe(true);
    const second = await service.authorize(validRequest());
    expect(second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(second.data.idempotentReplay).toBe(true);
      expect(second.data.version).toBe(first.data.version);
      expect(second.data.authorizedAt).toBe(first.data.authorizedAt);
    }
  });
});

describe('demand.authorizeDraft handler', () => {
  it('returns 200 on success', async () => {
    const repo = new InMemoryDemandRepo([seedRecord()]);
    const handler = createAuthorizeDraftHandler(repo, () => '2024-02-02T00:00:00.000Z');
    const res = await handler.handle(validRequest(), { requestId: 'req-1' });
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    const data = res.body.data as Record<string, unknown>;
    expect(data.status).toBe('authorized');
    expect(res.body.requestId).toBe('req-1');
  });

  it('returns 400 on invalid input', async () => {
    const repo = new InMemoryDemandRepo([seedRecord()]);
    const handler = new AuthorizeDraftHandler(repo);
    const res = await handler.handle({ demandId: 'D-1001' });
    expect(res.status).toBe(400);
    expect(res.body.ok).toBe(false);
    expect(res.body.code).toBe('INVALID_ARGUMENT');
  });

  it('returns 200 with idempotentReplay on duplicate submission', async () => {
    const repo = new InMemoryDemandRepo([seedRecord()]);
    const handler = createAuthorizeDraftHandler(repo, () => '2024-03-03T00:00:00.000Z');
    const first = await handler.handle(validRequest());
    expect(first.status).toBe(200);
    const second = await handler.handle(validRequest());
    expect(second.status).toBe(200);
    const data = second.body.data as Record<string, unknown>;
    expect(data.idempotentReplay).toBe(true);
  });
});
