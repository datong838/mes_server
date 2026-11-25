import { describe, expect, it } from 'vitest';

import {
  ACTION_VARIANT_KEY,
  COMMAND_CODE,
  InMemoryShipmentPolicyDraftRepo,
  SCHEMA_VERSION,
  createCreateDraftHandler,
  fingerprintRequest,
  validateCreateDraftRequest,
  type CreateDraftRequest,
  type ShipmentPolicyDraftRepo,
} from './rule.shipmentPolicy.createDraft.handler.js';

const FIXED_NOW = new Date('2024-05-01T00:00:00.000Z');

function makeHarness(): {
  repo: InMemoryShipmentPolicyDraftRepo;
  handler: ReturnType<typeof createCreateDraftHandler>;
} {
  const repo = new InMemoryShipmentPolicyDraftRepo();
  const handler = createCreateDraftHandler({ repo, now: () => FIXED_NOW });
  return { repo, handler };
}

function validRequest(): CreateDraftRequest {
  return {
    schemaVersion: SCHEMA_VERSION,
    actionVariantKey: ACTION_VARIANT_KEY,
    commandCode: COMMAND_CODE,
    business: {
      policyCode: 'SP-2024-001',
      policyName: '华东区发货策略',
      carrierCode: 'SF',
      effectiveFrom: '2024-06-01',
      effectiveTo: '2024-12-31',
      remark: '首版草稿',
    },
    idempotencyKey: 'idem-0001',
  };
}

function asMutableRecord(request: CreateDraftRequest): Record<string, unknown> {
  return JSON.parse(JSON.stringify(request)) as Record<string, unknown>;
}

describe('rule.shipmentPolicy.createDraft handler', () => {
  it('creates a draft on the happy path', async () => {
    const { repo, handler } = makeHarness();

    const result = await handler(validRequest());
    if (!result.ok) {
      throw new Error(`expected success, got ${JSON.stringify(result.body)}`);
    }

    expect(result.status).toBe(201);
    expect(result.body.commandCode).toBe(COMMAND_CODE);
    expect(result.body.schemaVersion).toBe(SCHEMA_VERSION);
    expect(result.body.idempotent).toBe(false);
    expect(result.body.draft.draftId).toBe('SPD-000001');
    expect(result.body.draft.status).toBe('DRAFT');
    expect(result.body.draft.version).toBe(1);
    expect(result.body.draft.policyCode).toBe('SP-2024-001');
    expect(result.body.draft.carrierCode).toBe('SF');
    expect(result.body.draft.effectiveTo).toBe('2024-12-31');
    expect(result.body.draft.createdAt).toBe(FIXED_NOW.toISOString());
    expect(repo.size).toBe(1);
  });

  it('rejects invalid payloads with INVALID_ARGUMENT and issue details', async () => {
    const { repo, handler } = makeHarness();

    const broken = asMutableRecord(validRequest());
    broken['commandCode'] = 'rule.shipmentPolicy.delete';
    broken['unexpectedField'] = true;
    const business = broken['business'] as Record<string, unknown>;
    business['effectiveFrom'] = '2024-02-30';

    const result = await handler(broken);
    if (result.ok) {
      throw new Error('expected validation failure');
    }

    expect(result.status).toBe(400);
    expect(result.body.errorCode).toBe('INVALID_ARGUMENT');
    expect(result.body.details ?? []).toEqual(
      expect.arrayContaining([
        expect.stringContaining('commandCode'),
        expect.stringContaining('unexpectedField'),
        expect.stringContaining('business.effectiveFrom'),
      ]),
    );
    expect(repo.size).toBe(0);
  });

  it('rejects a non-object body and a missing idempotencyKey', async () => {
    const { handler } = makeHarness();

    const notAnObject = await handler('nope');
    expect(notAnObject.ok).toBe(false);
    if (notAnObject.ok) {
      throw new Error('expected failure');
    }
    expect(notAnObject.status).toBe(400);
    expect(notAnObject.body.errorCode).toBe('INVALID_ARGUMENT');

    const missingKey = asMutableRecord(validRequest());
    delete missingKey['idempotencyKey'];
    const second = await handler(missingKey);
    expect(second.ok).toBe(false);
    if (second.ok) {
      throw new Error('expected failure');
    }
    expect(second.body.errorCode).toBe('INVALID_ARGUMENT');
    expect(second.body.details ?? []).toEqual(
      expect.arrayContaining([expect.stringContaining('idempotencyKey')]),
    );
  });

  it('is idempotent for a repeated submission with the same payload', async () => {
    const { repo, handler } = makeHarness();
    const request = validRequest();

    const first = await handler(request);
    const second = await handler(request);

    if (!first.ok || !second.ok) {
      throw new Error('expected both calls to succeed');
    }

    expect(first.status).toBe(201);
    expect(first.body.idempotent).toBe(false);
    expect(second.status).toBe(200);
    expect(second.body.idempotent).toBe(true);
    expect(second.body.draft.draftId).toBe(first.body.draft.draftId);
    expect(second.body.draft.createdAt).toBe(first.body.draft.createdAt);
    expect(repo.size).toBe(1);
  });

  it('returns IDEMPOTENCY_CONFLICT when the same key is reused with a different payload', async () => {
    const { repo, handler } = makeHarness();

    const first = await handler(validRequest());
    expect(first.ok).toBe(true);

    const conflicting = asMutableRecord(validRequest());
    const business = conflicting['business'] as Record<string, unknown>;
    business['policyName'] = '华南区发货策略';

    const second = await handler(conflicting);
    if (second.ok) {
      throw new Error('expected idempotency conflict');
    }

    expect(second.status).toBe(409);
    expect(second.body.errorCode).toBe('IDEMPOTENCY_CONFLICT');
    expect(repo.size).toBe(1);
  });

  it('creates distinct drafts for distinct idempotency keys', async () => {
    const { repo, handler } = makeHarness();

    const first = await handler(validRequest());
    const other = validRequest();
    other.idempotencyKey = 'idem-0002';
    other.business.policyCode = 'SP-2024-002';
    const second = await handler(other);

    if (!first.ok || !second.ok) {
      throw new Error('expected both calls to succeed');
    }

    expect(second.body.draft.draftId).not.toBe(first.body.draft.draftId);
    expect(second.body.draft.policyCode).toBe('SP-2024-002');
    expect(repo.size).toBe(2);
  });

  it('maps storage failures to INTERNAL_ERROR', async () => {
    const failingRepo: ShipmentPolicyDraftRepo = {
      findByIdempotencyKey: async () => {
        throw new Error('storage unavailable');
      },
      save: async () => {
        throw new Error('storage unavailable');
      },
      nextSequence: async () => 1,
    };
    const handler = createCreateDraftHandler({ repo: failingRepo, now: () => FIXED_NOW });

    const result = await handler(validRequest());
    if (result.ok) {
      throw new Error('expected failure');
    }

    expect(result.status).toBe(500);
    expect(result.body.errorCode).toBe('INTERNAL_ERROR');
    expect(result.body.message).toBe('storage unavailable');
  });

  it('normalizes whitespace and produces a stable fingerprint', () => {
    const raw = asMutableRecord(validRequest());
    const business = raw['business'] as Record<string, unknown>;
    business['policyCode'] = '  SP-2024-001  ';
    business['policyName'] = '  华东区发货策略  ';

    const validation = validateCreateDraftRequest(raw);
    if (!validation.ok) {
      throw new Error(`expected valid payload: ${validation.issues.join('; ')}`);
    }

    expect(validation.value.business.policyCode).toBe('SP-2024-001');
    expect(validation.value.business.policyName).toBe('华东区发货策略');
    expect(fingerprintRequest(validation.value)).toBe(
      fingerprintRequest(validRequest()),
    );
  });
});
