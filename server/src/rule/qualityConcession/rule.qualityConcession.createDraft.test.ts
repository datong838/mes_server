import { describe, expect, it } from 'vitest';
import {
  COMMAND_CODE,
  PARAMETER_FAMILY,
  QualityConcessionRepository,
  SCHEMA_VERSION,
  handleCreateDraft,
} from './rule.qualityConcession.createDraft.handler.js';
import type { HandlerError, HandlerResult } from './rule.qualityConcession.createDraft.handler.js';

const UUIDS = {
  definition: '11111111-1111-4111-8111-111111111111',
  profileAdoption: '22222222-2222-4222-8222-222222222222',
  engineManifest: '33333333-3333-4333-8333-333333333333',
  standard: '44444444-4444-4444-8444-444444444444',
  sampling: '55555555-5555-4555-8555-555555555555',
  uom: '66666666-6666-4666-8666-666666666666',
} as const;

function sequentialIds(): () => string {
  let counter = 0;
  return () => {
    counter += 1;
    return '00000000-0000-4000-8000-' + counter.toString(16).padStart(12, '0');
  };
}

function baseRequest(): Record<string, unknown> {
  return {
    schemaVersion: SCHEMA_VERSION,
    idempotencyKey: 'idem-0001',
    businessDate: '2024-05-01',
    reason: '客户书面让步接收，限定本批次',
    payload: {
      parameterFamily: PARAMETER_FAMILY,
      definition: { id: UUIDS.definition, expectedVersion: '1' },
      profileAdoptionId: UUIDS.profileAdoption,
      engineManifestRevisionId: UUIDS.engineManifest,
      parameters: {
        standardRevision: { id: UUIDS.standard, expectedVersion: 3 },
        samplingRevision: { id: UUIDS.sampling, expectedVersion: 1 },
        permittedPurpose: 'specified_customer',
        maximumQuantity: { value: '12.5', uomId: UUIDS.uom },
        validityDays: 30,
        requireCustomerEvidence: true,
      },
    },
  };
}

function withoutKey(source: Record<string, unknown>, key: string): Record<string, unknown> {
  const copy: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(source)) {
    if (name !== key) copy[name] = value;
  }
  return copy;
}

function patchPayload(
  request: Record<string, unknown>,
  payloadPatch: Record<string, unknown>,
): Record<string, unknown> {
  const payload = (request['payload'] ?? {}) as Record<string, unknown>;
  return { ...request, payload: { ...payload, ...payloadPatch } };
}

function patchParameters(
  request: Record<string, unknown>,
  parametersPatch: Record<string, unknown>,
): Record<string, unknown> {
  const payload = (request['payload'] ?? {}) as Record<string, unknown>;
  const parameters = (payload['parameters'] ?? {}) as Record<string, unknown>;
  return {
    ...request,
    payload: { ...payload, parameters: { ...parameters, ...parametersPatch } },
  };
}

function expectOk<T>(result: HandlerResult<T>): T {
  if (!result.ok) {
    throw new Error('expected success but got ' + result.error.code + ': ' + result.error.message);
  }
  return result.value;
}

function expectErr<T>(result: HandlerResult<T>): HandlerError {
  if (result.ok) throw new Error('expected failure but the command succeeded');
  return result.error;
}

describe('rule.qualityConcession.createDraft', () => {
  it('creates a quality concession rule revision draft and returns a completed receipt', () => {
    const repo = new QualityConcessionRepository(sequentialIds());
    const response = expectOk(
      handleCreateDraft(baseRequest(), {
        repo,
        newId: sequentialIds(),
        now: () => new Date('2024-05-01T10:00:00.123Z'),
      }),
    );

    expect(response.status).toBe('completed');
    expect(response.receipt.commandCode).toBe(COMMAND_CODE);
    expect(response.receipt.resultKind).toBe('native_rule_authored');
    expect(response.receipt.replayed).toBe(false);
    expect(response.receipt.idempotencyKey).toBe('idem-0001');
    expect(response.receipt.completedAt).toBe('2024-05-01T10:00:00.123000Z');
    expect(response.receipt.completedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/);
    expect(response.receipt.affectedObjects).toHaveLength(2);
    expect(response.receipt.affectedObjects[0].objectType).toBe('business_rule_revision');
    expect(response.receipt.affectedObjects[1].objectType).toBe('rule_revision_control');
    expect(response.receipt.affectedObjects[0].revisionRef).toEqual({
      kind: 'cas',
      committedVersion: '1',
    });
    expect(response.receipt.affectedObjects[1].revisionRef).toEqual({
      kind: 'cas',
      committedVersion: '2',
    });
    expect(response.result.ruleVersion).toBe('1');
    expect(response.result.ruleRevisionId).toMatch(/^[0-9a-f-]{36}$/);
    expect(repo.countRevisions()).toBe(1);
    expect(repo.findRevision(response.result.ruleRevisionId)?.businessDate).toBe('2024-05-01');
  });

  it('rejects a request without reason', () => {
    const error = expectErr(handleCreateDraft(withoutKey(baseRequest(), 'reason')));
    expect(error.code).toBe('INVALID_ARGUMENT');
    expect(error.details?.['path']).toBe('request.reason');
  });

  it('rejects unknown top-level properties', () => {
    const request = { ...baseRequest(), unexpected: true };
    const error = expectErr(handleCreateDraft(request));
    expect(error.code).toBe('INVALID_ARGUMENT');
    expect(error.details?.['path']).toBe('request.unexpected');
  });

  it('rejects an impossible businessDate', () => {
    const request = { ...baseRequest(), businessDate: '2024-02-30' };
    const error = expectErr(handleCreateDraft(request));
    expect(error.code).toBe('INVALID_ARGUMENT');
    expect(error.details?.['path']).toBe('request.businessDate');
  });

  it('rejects a non-positive maximum quantity', () => {
    const request = patchParameters(baseRequest(), {
      maximumQuantity: { value: '0', uomId: UUIDS.uom },
    });
    const error = expectErr(handleCreateDraft(request));
    expect(error.code).toBe('INVALID_ARGUMENT');
    expect(error.details?.['path']).toBe('request.payload.parameters.maximumQuantity.value');
  });

  it('rejects an invalid definition.expectedVersion', () => {
    const request = patchPayload(baseRequest(), {
      definition: { id: UUIDS.definition, expectedVersion: '0' },
    });
    const error = expectErr(handleCreateDraft(request));
    expect(error.code).toBe('INVALID_ARGUMENT');
    expect(error.details?.['path']).toBe('request.payload.definition.expectedVersion');
  });

  it('replays the same idempotency key without creating a second revision', () => {
    const repo = new QualityConcessionRepository(sequentialIds());
    const dependencies = {
      repo,
      newId: sequentialIds(),
      now: () => new Date('2024-05-01T10:00:00.123Z'),
    };

    const first = expectOk(handleCreateDraft(baseRequest(), dependencies));
    const second = expectOk(handleCreateDraft(baseRequest(), dependencies));

    expect(first.receipt.replayed).toBe(false);
    expect(second.receipt.replayed).toBe(true);
    expect(second.receipt.receiptId).toBe(first.receipt.receiptId);
    expect(second.receipt.affectedObjects).toEqual(first.receipt.affectedObjects);
    expect(second.result).toEqual(first.result);
    expect(repo.countRevisions()).toBe(1);
  });

  it('rejects reuse of an idempotency key with a different request body', () => {
    const repo = new QualityConcessionRepository(sequentialIds());
    expectOk(handleCreateDraft(baseRequest(), { repo }));

    const changed = { ...baseRequest(), reason: '另一条完全不同的理由' };
    const error = expectErr(handleCreateDraft(changed, { repo }));

    expect(error.code).toBe('IDEMPOTENCY_CONFLICT');
    expect(error.details?.['idempotencyKey']).toBe('idem-0001');
    expect(repo.countRevisions()).toBe(1);
  });

  it('rejects a stale definition.expectedVersion with a version conflict', () => {
    const repo = new QualityConcessionRepository(sequentialIds());
    const request = patchPayload(baseRequest(), {
      definition: { id: UUIDS.definition, expectedVersion: '5' },
    });

    const error = expectErr(handleCreateDraft(request, { repo }));

    expect(error.code).toBe('VERSION_CONFLICT');
    expect(error.details?.['expectedVersion']).toBe('5');
    expect(error.details?.['currentVersion']).toBe('1');
    expect(repo.countRevisions()).toBe(0);
  });
});
