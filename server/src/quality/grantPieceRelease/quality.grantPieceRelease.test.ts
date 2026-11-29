import { beforeEach, describe, expect, it } from 'vitest';
import {
  ACTION_VARIANT_KEY,
  COMMAND_CODE,
  SCHEMA_VERSION,
  grantPieceReleaseRepoSize,
  handleGrantPieceRelease,
  resetGrantPieceReleaseRepo,
  type GrantPieceReleaseCommand,
} from './quality.grantPieceRelease.handler.js';

function makeCommand(overrides: Partial<GrantPieceReleaseCommand> = {}): GrantPieceReleaseCommand {
  const base: GrantPieceReleaseCommand = {
    schemaVersion: SCHEMA_VERSION,
    actionVariantKey: ACTION_VARIANT_KEY,
    commandCode: COMMAND_CODE,
    idempotencyKey: 'idem-quality-grant-001',
    business: {
      pieceId: 'PIECE-0001',
      workOrderNo: 'WO-2024-0001',
      lineCode: 'LINE-A',
      releasedBy: 'operator-1001',
      reason: 'quality release after final inspection',
      quantity: 12,
    },
  };
  return { ...base, ...overrides };
}

describe('quality.grantPieceRelease', () => {
  beforeEach(() => {
    resetGrantPieceReleaseRepo();
  });

  it('releases a piece and returns a deterministic grant record', async () => {
    const response = await handleGrantPieceRelease(makeCommand());

    expect(response.ok).toBe(true);
    if (!response.ok) throw new Error(response.message);

    expect(response.code).toBe('OK');
    expect(response.data.status).toBe('RELEASED');
    expect(response.data.pieceId).toBe('PIECE-0001');
    expect(response.data.workOrderNo).toBe('WO-2024-0001');
    expect(response.data.releasedBy).toBe('operator-1001');
    expect(response.data.quantity).toBe(12);
    expect(response.data.duplicate).toBe(false);
    expect(response.data.grantId).toMatch(/^GPR-[0-9a-f]{8}$/);
    expect(grantPieceReleaseRepoSize()).toBe(1);
  });

  it('rejects malformed payloads with INVALID_REQUEST', async () => {
    const valid = makeCommand();
    const cases: unknown[] = [
      null,
      { ...valid, commandCode: 'quality.otherCommand' },
      { ...valid, schemaVersion: 'mes.piece-logical.design.999.1' },
      { ...valid, idempotencyKey: '' },
      { ...valid, unexpectedField: true },
      { ...valid, business: { ...valid.business, pieceId: '' } },
      { ...valid, business: { ...valid.business, quantity: -1 } },
      { ...valid, business: undefined },
    ];

    for (const payload of cases) {
      const response = await handleGrantPieceRelease(payload);
      expect(response.ok).toBe(false);
      if (response.ok) throw new Error('expected validation failure');
      expect(response.code).toBe('INVALID_REQUEST');
    }
    expect(grantPieceReleaseRepoSize()).toBe(0);
  });

  it('replays the same idempotent submission without creating a new grant', async () => {
    const command = makeCommand();
    const first = await handleGrantPieceRelease(command);
    const second = await handleGrantPieceRelease(command);

    if (!first.ok) throw new Error(first.message);
    if (!second.ok) throw new Error(second.message);

    expect(second.data.grantId).toBe(first.data.grantId);
    expect(first.data.duplicate).toBe(false);
    expect(second.data.duplicate).toBe(true);
    expect(grantPieceReleaseRepoSize()).toBe(1);
  });

  it('rejects the same idempotency key with a different payload', async () => {
    const first = await handleGrantPieceRelease(makeCommand());
    if (!first.ok) throw new Error(first.message);

    const base = makeCommand();
    const conflicting = makeCommand({
      business: { ...base.business, pieceId: 'PIECE-0002' },
    });
    const second = await handleGrantPieceRelease(conflicting);

    expect(second.ok).toBe(false);
    if (second.ok) throw new Error('expected conflict');
    expect(second.code).toBe('IDEMPOTENCY_CONFLICT');
    expect(second.field).toBe('idempotencyKey');
    expect(grantPieceReleaseRepoSize()).toBe(1);
  });
});
