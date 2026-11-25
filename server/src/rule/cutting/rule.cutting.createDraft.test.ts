import { describe, expect, it } from 'vitest';
import {
  COMMAND_CODE,
  CuttingDraftStore,
  RuleCommandError,
  SCHEMA_VERSION,
  createDraftCuttingRule,
  toCommandFailure,
  type CreateDraftRequest,
  type CreateDraftResponse,
} from './rule.cutting.createDraft.handler.js';

const DEFINITION_ID = '3f2b1c9e-0d4a-4c5b-8f6e-1a2b3c4d5e6f';
const LEGAL_ENTITY_ID = '7a1b2c3d-4e5f-4a6b-8c9d-0e1f2a3b4c5d';
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const COMPLETED_AT_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

function buildRequest(): CreateDraftRequest {
  return {
    schemaVersion: SCHEMA_VERSION,
    idempotencyKey: 'idem-cutting-0001',
    businessDate: '2024-06-01',
    reason: 'author cutting draft per approved profile adoption',
    payload: {
      parameterFamily: 'cutting',
      definition: { id: DEFINITION_ID, expectedVersion: '1' },
      parameters: {
        headAllowanceMm: '12.5',
        tailAllowanceMm: '0',
        kerfMm: '3.2',
        lastKerf: 'included',
        cavityInterpretation: 'parallel_outputs',
        rounding: 'floor',
        remnantMinimumMm: '250.000001',
        mixing: 'forbidden',
      },
      scope: { legalEntityIds: [LEGAL_ENTITY_ID] },
    },
  };
}

function seededStore(): CuttingDraftStore {
  const store = new CuttingDraftStore();
  store.seedDefinition(DEFINITION_ID, '1');
  return store;
}

function captureError(run: () => unknown): RuleCommandError {
  try {
    run();
  } catch (error) {
    if (error instanceof RuleCommandError) return error;
    throw error;
  }
  throw new Error('expected a RuleCommandError but nothing was thrown');
}

describe('rule.cutting.createDraft', () => {
  it('creates a cutting draft revision and returns a completed receipt (happy path)', () => {
    const store = seededStore();
    const response: CreateDraftResponse = createDraftCuttingRule(buildRequest(), {
      store,
      now: () => new Date('2024-06-01T08:30:15.250Z'),
    });

    expect(response.status).toBe('completed');
    expect(response.receipt.commandCode).toBe(COMMAND_CODE);
    expect(response.receipt.resultKind).toBe('native_rule_authored');
    expect(response.receipt.replayed).toBe(false);
    expect(response.receipt.idempotencyKey).toBe('idem-cutting-0001');
    expect(response.receipt.receiptId).toMatch(UUID_PATTERN);
    expect(response.receipt.completedAt).toBe('2024-06-01T08:30:15.250000Z');
    expect(response.receipt.completedAt).toMatch(COMPLETED_AT_PATTERN);

    expect(response.receipt.affectedObjects).toHaveLength(2);
    expect(response.receipt.affectedObjects.map((item) => item.objectType).sort()).toEqual([
      'business_rule_revision',
      'rule_revision_control',
    ]);
    for (const affected of response.receipt.affectedObjects) {
      expect(affected.objectId).toMatch(UUID_PATTERN);
      expect(affected.revisionRef).toEqual({ kind: 'cas', committedVersion: '2' });
    }

    expect(response.result.ruleRevisionId).toMatch(UUID_PATTERN);
    expect(response.result.ruleVersion).toBe('2');
    expect(store.getControl(DEFINITION_ID)?.committedVersion).toBe('2');
    expect(store.listRevisions(DEFINITION_ID)).toHaveLength(1);
  });

  it('replays an identical resubmission idempotently without writing twice', () => {
    const store = seededStore();
    const now = () => new Date('2024-06-01T08:30:15.250Z');

    const first = createDraftCuttingRule(buildRequest(), { store, now });
    const second = createDraftCuttingRule(buildRequest(), { store, now });

    expect(second.receipt.replayed).toBe(true);
    expect(first.receipt.replayed).toBe(false);
    expect(second.receipt.receiptId).toBe(first.receipt.receiptId);
    expect(second.receipt.completedAt).toBe(first.receipt.completedAt);
    expect(second.receipt.affectedObjects).toEqual(first.receipt.affectedObjects);
    expect(second.result).toEqual(first.result);

    expect(store.listRevisions(DEFINITION_ID)).toHaveLength(1);
    expect(store.getControl(DEFINITION_ID)?.committedVersion).toBe('2');
  });

  it('rejects a reused idempotencyKey with a different payload (IDEMPOTENCY_CONFLICT)', () => {
    const store = seededStore();
    createDraftCuttingRule(buildRequest(), { store });

    const tampered = buildRequest();
    tampered.reason = 'same idempotency key but a different reason';

    const error = captureError(() => createDraftCuttingRule(tampered, { store }));
    expect(error.code).toBe('IDEMPOTENCY_CONFLICT');
    expect(error.httpStatus).toBe(409);
    expect(error.details.join(' | ')).toContain('idem-cutting-0001');
    expect(store.listRevisions(DEFINITION_ID)).toHaveLength(1);
  });

  it('rejects illegal parameters with VALIDATION_ERROR and detailed paths', () => {
    const store = seededStore();
    const raw = buildRequest() as unknown as { payload: { parameters: Record<string, unknown> } };
    raw.payload.parameters['kerfMm'] = '3.1234567';
    raw.payload.parameters['lastKerf'] = 'sometimes';

    const error = captureError(() => createDraftCuttingRule(raw, { store }));
    expect(error.code).toBe('VALIDATION_ERROR');
    expect(error.httpStatus).toBe(400);
    const joined = error.details.join(' | ');
    expect(joined).toContain('$.payload.parameters.kerfMm');
    expect(joined).toContain('$.payload.parameters.lastKerf');
    expect(store.listRevisions(DEFINITION_ID)).toHaveLength(0);
  });

  it('rejects unknown properties and a missing schemaVersion (VALIDATION_ERROR)', () => {
    const store = seededStore();
    const withUnknownKey = buildRequest() as unknown as Record<string, unknown>;
    withUnknownKey['unexpectedField'] = true;

    const unknownKeyError = captureError(() => createDraftCuttingRule(withUnknownKey, { store }));
    expect(unknownKeyError.code).toBe('VALIDATION_ERROR');
    expect(unknownKeyError.details.join(' | ')).toContain('$.unexpectedField');

    const missingVersion = buildRequest() as unknown as Record<string, unknown>;
    delete missingVersion['schemaVersion'];

    const missingVersionError = captureError(() => createDraftCuttingRule(missingVersion, { store }));
    expect(missingVersionError.code).toBe('VALIDATION_ERROR');
    expect(missingVersionError.details.join(' | ')).toContain('$.schemaVersion');
  });

  it('rejects a stale expectedVersion with VERSION_CONFLICT (409)', () => {
    const store = new CuttingDraftStore();
    store.seedDefinition(DEFINITION_ID, '5');

    const stale = buildRequest();
    stale.payload.definition.expectedVersion = '4';

    const error = captureError(() => createDraftCuttingRule(stale, { store }));
    expect(error.code).toBe('VERSION_CONFLICT');
    expect(error.httpStatus).toBe(409);
    expect(error.details.join(' | ')).toContain('currentVersion: 5');
    expect(store.getControl(DEFINITION_ID)?.committedVersion).toBe('5');
    expect(store.listRevisions(DEFINITION_ID)).toHaveLength(0);
  });

  it('rejects an unknown rule definition and maps the failure payload', () => {
    const store = new CuttingDraftStore();

    const error = captureError(() => createDraftCuttingRule(buildRequest(), { store }));
    expect(error.code).toBe('RULE_DEFINITION_NOT_FOUND');
    expect(error.httpStatus).toBe(404);

    const failure = toCommandFailure(error);
    expect(failure.status).toBe('failed');
    expect(failure.error.code).toBe('RULE_DEFINITION_NOT_FOUND');
    expect(failure.error.details.join(' | ')).toContain(DEFINITION_ID);
  });
});
