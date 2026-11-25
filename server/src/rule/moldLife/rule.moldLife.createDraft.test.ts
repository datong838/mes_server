import { beforeEach, describe, expect, it } from 'vitest';
import {
  __resetCreateDraftStore,
  createDraft,
  RuleError
} from './rule.moldLife.createDraft.handler.js';
import type { CreateDraftCommand } from './rule.moldLife.createDraft.handler.js';

function makeCommand(idempotencyKey: string): CreateDraftCommand {
  return {
    schemaVersion: 'u21-native-rule-authoring.2',
    idempotencyKey,
    businessDate: '2025-01-15',
    reason: 'create mold life rule draft',
    payload: {
      parameterFamily: 'moldLife',
      definition: {
        id: '11111111-1111-4111-8111-111111111111',
        expectedVersion: '7'
      },
      profileAdoptionId: '22222222-2222-4222-8222-222222222222',
      engineManifestRevisionId: '33333333-3333-4333-8333-333333333333',
      parameters: {
        lifeMeasure: 'both',
        maximumMassKg: '1500.250000',
        maximumCycles: 100000,
        guaranteeDays: 365,
        feeAmount: '1200.5000',
        currencyCode: 'CNY',
        usageSource: 'accepted_output',
        reuseQualificationRevision: {
          id: '44444444-4444-4444-8444-444444444444',
          expectedVersion: 1
        }
      }
    }
  };
}

describe('rule.moldLife.createDraft', () => {
  beforeEach(() => {
    __resetCreateDraftStore();
  });

  it('creates a completed draft receipt with two affected objects', async () => {
    const response = await createDraft(makeCommand('normal-1'));
    expect(response.status).toBe('completed');
    expect(response.receipt.commandCode).toBe('rule.moldLife.createDraft');
    expect(response.receipt.resultKind).toBe('native_rule_authored');
    expect(response.receipt.replayed).toBe(false);
    expect(response.receipt.affectedObjects).toHaveLength(2);
    expect(response.receipt.affectedObjects[0].objectType).toBe('business_rule_revision');
    expect(response.receipt.affectedObjects[1].objectType).toBe('rule_revision_control');
    expect(response.result.ruleVersion).toBe('1');
    expect(response.receipt.completedAt.length).toBe(27);
    expect(response.receipt.completedAt.endsWith('Z')).toBe(true);
  });

  it('rejects invalid input with VALIDATION_ERROR', async () => {
    const invalid = { ...makeCommand('invalid-1'), schemaVersion: 'wrong-version' };
    await expect(createDraft(invalid)).rejects.toBeInstanceOf(RuleError);
    await expect(createDraft(invalid)).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  });

  it('replays the same idempotencyKey without creating new ids', async () => {
    const command = makeCommand('repeat-1');
    const first = await createDraft(command);
    const second = await createDraft(command);
    expect(first.receipt.replayed).toBe(false);
    expect(second.receipt.replayed).toBe(true);
    expect(second.receipt.receiptId).toBe(first.receipt.receiptId);
    expect(second.result).toEqual(first.result);
    expect(second.receipt.affectedObjects).toEqual(first.receipt.affectedObjects);
  });

  it('rejects reuse of an idempotencyKey with a different command', async () => {
    const command = makeCommand('conflict-1');
    await createDraft(command);
    const conflicting = { ...command, reason: 'different reason' };
    await expect(createDraft(conflicting)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
  });
});
