import { describe, expect, it } from 'vitest';
import {
  COMMAND_CODE,
  InMemoryEnergyMeterRuleRepo,
  createDraftEnergyMeterRule,
  type BusinessRuleRevisionRecord,
  type CreateDraftDeps,
  type EnergyMeterParameters,
  type RuleRevisionControlRecord,
} from './rule.energyMeter.createDraft.handler.js';

const CONTROL_ID = '11111111-1111-4111-8111-111111111111';
const REVISION_ID = '22222222-2222-4222-8222-222222222222';
const UOM_ID = '33333333-3333-4333-8333-333333333333';
const POLICY_ID = '44444444-4444-4444-8444-444444444444';
const PROFILE_ID = '55555555-5555-4555-8555-555555555555';
const MANIFEST_ID = '66666666-6666-4666-8666-666666666666';

function seedParameters(): EnergyMeterParameters {
  return {
    multiplier: '1.000000',
    rolloverMaximum: '999999.000000',
    readingUom: { id: UOM_ID, expectedVersion: 1 },
    missingReading: 'reject',
    replacementBoundary: 'independent_segments',
    allocationBasis: 'metered',
    allocationPolicyRevision: { id: POLICY_ID, expectedVersion: 1 },
  };
}

function makeRepo(): InMemoryEnergyMeterRuleRepo {
  const control: RuleRevisionControlRecord = {
    id: CONTROL_ID,
    parameterFamily: 'energyMeter',
    committedVersion: '7',
  };
  const revision: BusinessRuleRevisionRecord = {
    id: REVISION_ID,
    controlId: CONTROL_ID,
    version: '1',
    businessDate: '2024-04-30',
    reason: 'seed revision',
    parameters: seedParameters(),
    lastIdempotencyKey: 'seed-idem-key',
  };
  return new InMemoryEnergyMeterRuleRepo({ controls: [control], revisions: [revision] });
}

function makeDeps(repo: InMemoryEnergyMeterRuleRepo): CreateDraftDeps {
  const fixed = new Date('2024-05-01T12:34:56.789Z');
  let seq = 0;
  return {
    repo,
    now: () => new Date(fixed.getTime()),
    newId: () => {
      seq += 1;
      return `00000000-0000-4000-8000-${String(seq).padStart(12, '0')}`;
    },
  };
}

interface RequestOverrides {
  idempotencyKey?: string;
  multiplier?: string;
  expectedVersion?: string;
}

function buildRequest(overrides: RequestOverrides = {}): Record<string, unknown> {
  return {
    schemaVersion: 'u21-native-rule-authoring.2',
    idempotencyKey: overrides.idempotencyKey ?? 'idem-0001',
    businessDate: '2024-05-01',
    reason: 'author energy meter rule draft',
    payload: {
      parameterFamily: 'energyMeter',
      definition: { id: REVISION_ID, expectedVersion: overrides.expectedVersion ?? '1' },
      profileAdoptionId: PROFILE_ID,
      engineManifestRevisionId: MANIFEST_ID,
      parameters: {
        multiplier: overrides.multiplier ?? '1.5',
        rolloverMaximum: '999999.000000',
        readingUom: { id: UOM_ID, expectedVersion: 3 },
        missingReading: 'approved_estimate',
        replacementBoundary: 'independent_segments',
        allocationBasis: 'metered',
        allocationPolicyRevision: { id: POLICY_ID, expectedVersion: 2 },
      },
    },
  };
}

describe('rule.energyMeter.createDraft', () => {
  it('creates an energy meter draft revision and returns the frozen receipt shape', async () => {
    const repo = makeRepo();
    const outcome = await createDraftEnergyMeterRule(buildRequest(), makeDeps(repo));
    if (!outcome.ok) {
      throw new Error(`unexpected failure: ${JSON.stringify(outcome.body)}`);
    }

    expect(outcome.status).toBe(200);
    expect(outcome.body.status).toBe('completed');
    expect(outcome.body.receipt.commandCode).toBe(COMMAND_CODE);
    expect(outcome.body.receipt.resultKind).toBe('native_rule_authored');
    expect(outcome.body.receipt.replayed).toBe(false);
    expect(outcome.body.receipt.idempotencyKey).toBe('idem-0001');
    expect(outcome.body.receipt.completedAt).toBe('2024-05-01T12:34:56.789000Z');
    expect(outcome.body.receipt.affectedObjects).toHaveLength(2);
    expect(outcome.body.receipt.affectedObjects.map((item) => item.objectType).sort()).toEqual([
      'business_rule_revision',
      'rule_revision_control',
    ]);
    expect(outcome.body.result.ruleRevisionId).toBe(REVISION_ID);
    expect(outcome.body.result.ruleVersion).toBe('2');

    const control = await repo.getControl('energyMeter');
    expect(control?.committedVersion).toBe('8');
    const revision = await repo.getRevision(REVISION_ID);
    expect(revision?.version).toBe('2');
    expect(revision?.lastIdempotencyKey).toBe('idem-0001');
  });

  it('rejects requests that violate the frozen request schema', async () => {
    const deps = makeDeps(makeRepo());

    const blankKey = buildRequest();
    blankKey['idempotencyKey'] = '';
    const badKeyOutcome = await createDraftEnergyMeterRule(blankKey, deps);
    if (badKeyOutcome.ok) {
      throw new Error('expected validation failure for empty idempotencyKey');
    }
    expect(badKeyOutcome.status).toBe(400);
    expect(badKeyOutcome.body.error.code).toBe('VALIDATION_ERROR');
    expect(badKeyOutcome.body.error.details.map((issue) => issue.path)).toContain('$.idempotencyKey');

    const badDecimal = await createDraftEnergyMeterRule(buildRequest({ multiplier: '1.1234567' }), deps);
    if (badDecimal.ok) {
      throw new Error('expected validation failure for multiplier with 7 fraction digits');
    }
    expect(badDecimal.status).toBe(400);
    expect(badDecimal.body.error.details.map((issue) => issue.path)).toContain(
      '$.payload.parameters.multiplier',
    );

    const unknownProperty = buildRequest();
    const payload = unknownProperty['payload'] as Record<string, unknown>;
    payload['unexpected'] = true;
    const unknownOutcome = await createDraftEnergyMeterRule(unknownProperty, deps);
    if (unknownOutcome.ok) {
      throw new Error('expected validation failure for additional property');
    }
    expect(unknownOutcome.body.error.details.map((issue) => issue.path)).toContain('$.payload.unexpected');
  });

  it('replays the stored receipt when the same command is submitted twice', async () => {
    const repo = makeRepo();
    const deps = makeDeps(repo);
    const request = buildRequest();

    const first = await createDraftEnergyMeterRule(request, deps);
    if (!first.ok) {
      throw new Error(`first submission failed: ${JSON.stringify(first.body)}`);
    }
    const second = await createDraftEnergyMeterRule(request, deps);
    if (!second.ok) {
      throw new Error(`replay failed: ${JSON.stringify(second.body)}`);
    }

    expect(first.body.receipt.replayed).toBe(false);
    expect(second.body.receipt.replayed).toBe(true);
    expect(second.body.receipt.receiptId).toBe(first.body.receipt.receiptId);
    expect(second.body.result).toEqual(first.body.result);

    const revision = await repo.getRevision(REVISION_ID);
    expect(revision?.version).toBe('2');
    const control = await repo.getControl('energyMeter');
    expect(control?.committedVersion).toBe('8');
  });

  it('rejects reuse of an idempotency key with a different payload', async () => {
    const deps = makeDeps(makeRepo());
    const first = await createDraftEnergyMeterRule(buildRequest(), deps);
    if (!first.ok) {
      throw new Error('first submission failed');
    }

    const conflicting = await createDraftEnergyMeterRule(buildRequest({ multiplier: '2.0' }), deps);
    if (conflicting.ok) {
      throw new Error('expected idempotency conflict');
    }
    expect(conflicting.status).toBe(409);
    expect(conflicting.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
  });

  it('rejects a stale expectedVersion with VERSION_CONFLICT', async () => {
    const deps = makeDeps(makeRepo());
    const outcome = await createDraftEnergyMeterRule(buildRequest({ expectedVersion: '9' }), deps);
    if (outcome.ok) {
      throw new Error('expected version conflict');
    }
    expect(outcome.status).toBe(409);
    expect(outcome.body.error.code).toBe('VERSION_CONFLICT');
    expect(outcome.body.error.details.map((issue) => issue.path)).toContain(
      '$.payload.definition.expectedVersion',
    );
  });

  it('blocks a non-positive multiplier through the domain guard', async () => {
    const deps = makeDeps(makeRepo());
    const outcome = await createDraftEnergyMeterRule(buildRequest({ multiplier: '0' }), deps);
    if (outcome.ok) {
      throw new Error('expected domain guard violation');
    }
    expect(outcome.status).toBe(422);
    expect(outcome.body.error.code).toBe('DOMAIN_GUARD_VIOLATION');
    expect(outcome.body.error.details.map((issue) => issue.path)).toContain(
      '$.payload.parameters.multiplier',
    );
  });

  it('returns 404 when the referenced rule revision does not exist', async () => {
    const deps = makeDeps(makeRepo());
    const request = buildRequest();
    const payload = request['payload'] as Record<string, unknown>;
    payload['definition'] = { id: '99999999-9999-4999-8999-999999999999', expectedVersion: '1' };

    const outcome = await createDraftEnergyMeterRule(request, deps);
    if (outcome.ok) {
      throw new Error('expected not found');
    }
    expect(outcome.status).toBe(404);
    expect(outcome.body.error.code).toBe('RULE_REVISION_NOT_FOUND');
  });
});
