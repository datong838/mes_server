import { describe, expect, it } from 'vitest';
import {
  COMMAND_CODE,
  CreateDraftHandler,
  InMemoryDraftCommandRepo,
  PARAMETER_FAMILY,
  POLICY_SCHEMA_VERSION,
  REQUEST_SCHEMA_VERSION,
  parseCreateDraftRequest,
} from './rule.sampling_sharing.createDraft.handler.js';
import type {
  CommandFailure,
  CommandOutcome,
  CreateDraftResponse,
} from './rule.sampling_sharing.createDraft.handler.js';

const RULE_ID = '11111111-1111-4111-8111-111111111111';
const UNKNOWN_RULE_ID = '99999999-9999-4999-8999-999999999999';
const PROFILE_ADOPTION_ID = '22222222-2222-4222-8222-222222222222';
const MANIFEST_REVISION_ID = '33333333-3333-4333-8333-333333333333';
const LEGAL_ENTITY_ID = '44444444-4444-4444-8444-444444444444';
const SITE_ID = '55555555-5555-4555-8555-555555555555';
const SPEC_REVISION_ID = '66666666-6666-4666-8666-666666666666';
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const COMPLETED_AT_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

type Json = Record<string, unknown>;

interface Harness {
  handler: CreateDraftHandler;
  repo: InMemoryDraftCommandRepo;
}

function baseRequest(): Json {
  return {
    schemaVersion: REQUEST_SCHEMA_VERSION,
    idempotencyKey: 'draft-key-0001',
    businessDate: '2024-05-06',
    reason: 'author sampling sharing draft',
    payload: {
      parameterFamily: PARAMETER_FAMILY,
      definition: { id: RULE_ID, expectedVersion: '7' },
      profileAdoptionId: PROFILE_ADOPTION_ID,
      engineManifestRevisionId: MANIFEST_REVISION_ID,
      parameters: {
        schemaVersion: POLICY_SCHEMA_VERSION,
        sharingMode: 'compatible_shared',
        requiredEqual: ['batchId', 'uomId'],
        mismatchHandling: 'separate',
        minimumSizeMerge: 'maximum',
        requiredMerge: 'logical_or',
      },
      scope: {
        legalEntityIds: [LEGAL_ENTITY_ID],
        siteIds: [SITE_ID],
        itemIds: [],
        partnerIds: [],
        specRevisionId: SPEC_REVISION_ID,
      },
    },
  };
}

function payloadOf(body: Json): Json {
  const payload = body.payload;
  if (payload === undefined || typeof payload !== 'object' || payload === null) {
    throw new Error('test fixture payload is missing');
  }
  return payload as Json;
}

function setup(): Harness {
  const repo = new InMemoryDraftCommandRepo();
  repo.seedRule(RULE_ID, '7');
  let sequence = 0;
  const handler = new CreateDraftHandler({
    repo,
    clock: () => new Date('2024-05-06T08:09:10.123Z'),
    newId: () => {
      sequence += 1;
      return '00000000-0000-4000-8000-' + sequence.toString().padStart(12, '0');
    },
  });
  return { handler, repo };
}

function expectFailure(outcome: CommandOutcome): CommandFailure {
  expect(outcome.ok).toBe(false);
  if (outcome.ok) throw new Error('expected a command failure');
  return outcome.error;
}

function expectSuccess(outcome: CommandOutcome): CreateDraftResponse {
  if (!outcome.ok) {
    throw new Error('expected success but got ' + outcome.error.code + ': ' + outcome.error.message);
  }
  return outcome.value;
}

describe('rule.sampling_sharing.createDraft', () => {
  it('creates the draft revision and returns a completed native-rule receipt', async () => {
    const { handler, repo } = setup();

    const response = expectSuccess(await handler.execute(baseRequest()));

    expect(response.status).toBe('completed');
    expect(response.receipt.commandCode).toBe(COMMAND_CODE);
    expect(response.receipt.idempotencyKey).toBe('draft-key-0001');
    expect(response.receipt.resultKind).toBe('native_rule_authored');
    expect(response.receipt.replayed).toBe(false);
    expect(response.receipt.completedAt).toBe('2024-05-06T08:09:10.123000Z');
    expect(response.receipt.completedAt).toMatch(COMPLETED_AT_PATTERN);
    expect(response.receipt.receiptId).toMatch(UUID_PATTERN);

    expect(response.receipt.affectedObjects).toHaveLength(2);
    expect(response.receipt.affectedObjects.map((affected) => affected.objectType)).toEqual([
      'business_rule_revision',
      'rule_revision_control',
    ]);
    for (const affected of response.receipt.affectedObjects) {
      expect(affected.objectId).toMatch(UUID_PATTERN);
      expect(affected.revisionRef.kind).toBe('cas');
      expect(affected.revisionRef.committedVersion).toBe('8');
    }

    expect(response.result.ruleRevisionId).toMatch(UUID_PATTERN);
    expect(response.result.ruleVersion).toBe('8');
    expect(response.receipt.affectedObjects[0]?.objectId).toBe(response.result.ruleRevisionId);
    expect(await repo.getCurrentRuleVersion(RULE_ID)).toBe('8');
  });

  it('rejects malformed requests with VALIDATION_FAILED and writes nothing', async () => {
    const { handler, repo } = setup();

    const missingKey = baseRequest();
    delete missingKey.idempotencyKey;
    const keyFailure = expectFailure(await handler.execute(missingKey));
    expect(keyFailure.code).toBe('VALIDATION_FAILED');
    expect(keyFailure.details[0]?.path).toBe('request.idempotencyKey');

    const badVersion = baseRequest();
    payloadOf(badVersion).definition = { id: RULE_ID, expectedVersion: '007' };
    const versionFailure = expectFailure(await handler.execute(badVersion));
    expect(versionFailure.code).toBe('VALIDATION_FAILED');
    expect(versionFailure.details[0]?.path).toBe('request.payload.definition.expectedVersion');

    const badDate = baseRequest();
    badDate.businessDate = '2024-02-31';
    const dateFailure = expectFailure(await handler.execute(badDate));
    expect(dateFailure.code).toBe('VALIDATION_FAILED');
    expect(dateFailure.details[0]?.path).toBe('request.businessDate');

    const badSharingMode = baseRequest();
    const parameters = payloadOf(badSharingMode).parameters as Json;
    parameters.sharingMode = 'shared_ok';
    const modeFailure = expectFailure(await handler.execute(badSharingMode));
    expect(modeFailure.code).toBe('VALIDATION_FAILED');
    expect(modeFailure.details[0]?.path).toBe('request.payload.parameters.sharingMode');

    const extraProperty = { ...baseRequest(), unexpected: true };
    expect(expectFailure(await handler.execute(extraProperty)).code).toBe('VALIDATION_FAILED');

    expect(expectFailure(await handler.execute(null)).code).toBe('VALIDATION_FAILED');
    expect(await repo.getCurrentRuleVersion(RULE_ID)).toBe('7');
  });

  it('replays the stored receipt for a repeated idempotent submission', async () => {
    const { handler, repo } = setup();

    const first = expectSuccess(await handler.execute(baseRequest()));
    const second = expectSuccess(await handler.execute(baseRequest()));

    expect(second.receipt.replayed).toBe(true);
    expect(second.receipt.receiptId).toBe(first.receipt.receiptId);
    expect(second.receipt.completedAt).toBe(first.receipt.completedAt);
    expect(second.result.ruleRevisionId).toBe(first.result.ruleRevisionId);
    expect(second.result.ruleVersion).toBe(first.result.ruleVersion);
    expect(second.receipt.affectedObjects).toEqual(first.receipt.affectedObjects);
    expect(await repo.getCurrentRuleVersion(RULE_ID)).toBe('8');

    const freshKey = baseRequest();
    freshKey.idempotencyKey = 'draft-key-0002';
    expect(expectFailure(await handler.execute(freshKey)).code).toBe('VERSION_CONFLICT');
  });

  it('rejects reuse of an idempotency key with a different payload', async () => {
    const { handler } = setup();

    expectSuccess(await handler.execute(baseRequest()));

    const differentReason = baseRequest();
    differentReason.reason = 'a different reason for the same key';
    const failure = expectFailure(await handler.execute(differentReason));
    expect(failure.code).toBe('IDEMPOTENCY_KEY_REUSED');
    expect(failure.details[0]?.path).toBe('idempotencyKey');
  });

  it('enforces CAS on the rule definition version and rule existence', async () => {
    const { handler, repo } = setup();

    const stale = baseRequest();
    payloadOf(stale).definition = { id: RULE_ID, expectedVersion: '6' };
    const staleFailure = expectFailure(await handler.execute(stale));
    expect(staleFailure.code).toBe('VERSION_CONFLICT');
    expect(staleFailure.details[0]?.path).toBe('payload.definition.expectedVersion');

    const unknownRule = baseRequest();
    unknownRule.idempotencyKey = 'draft-key-unknown';
    payloadOf(unknownRule).definition = { id: UNKNOWN_RULE_ID, expectedVersion: '1' };
    const missingFailure = expectFailure(await handler.execute(unknownRule));
    expect(missingFailure.code).toBe('RULE_NOT_FOUND');
    expect(missingFailure.details[0]?.path).toBe('payload.definition.id');

    expect(await repo.getCurrentRuleVersion(RULE_ID)).toBe('7');
    expect(await repo.getCurrentRuleVersion(UNKNOWN_RULE_ID)).toBeUndefined();
  });

  it('normalizes optional fields while parsing', async () => {
    const body = baseRequest();
    const payload = payloadOf(body);
    delete payload.profileAdoptionId;
    delete payload.engineManifestRevisionId;
    const scope = payload.scope as Json;
    delete scope.siteIds;
    delete scope.itemIds;
    delete scope.partnerIds;
    delete scope.specRevisionId;

    const parsed = parseCreateDraftRequest(body);

    expect(parsed.schemaVersion).toBe(REQUEST_SCHEMA_VERSION);
    expect(parsed.payload.parameterFamily).toBe(PARAMETER_FAMILY);
    expect(parsed.payload.profileAdoptionId).toBeNull();
    expect(parsed.payload.engineManifestRevisionId).toBeNull();
    expect(parsed.payload.scope.legalEntityIds).toEqual([LEGAL_ENTITY_ID]);
    expect(parsed.payload.scope.siteIds).toEqual([]);
    expect(parsed.payload.scope.itemIds).toEqual([]);
    expect(parsed.payload.scope.partnerIds).toEqual([]);
    expect(parsed.payload.scope.specRevisionId).toBeNull();
    expect(parsed.payload.parameters.requiredEqual).toEqual(['batchId', 'uomId']);
    expect(parsed.payload.parameters.mismatchHandling).toBe('separate');
    expect(() => parseCreateDraftRequest(body)).not.toThrow();
  });
});
