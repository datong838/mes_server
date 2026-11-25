import { describe, it, expect } from 'vitest';
import { randomUUID } from 'node:crypto';
import {
  COMMAND_CODE,
  createPartnerCreateDraftHandler,
  MasterPartnerError,
} from './master.partner.createDraft.handler.js';

interface BuildRequestOptions {
  idempotencyKey?: string;
  currencyCode?: string;
  customerEnabled?: boolean;
  supplierEnabled?: boolean;
  subcontractorEnabled?: boolean;
  target?: { id: string; expectedVersion: number };
}

function buildRequest(options: BuildRequestOptions = {}): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    fields: {
      code: 'P-001',
      name: 'ACME Components',
      taxNo: '91310000MA1FL0XX0X',
      customerEnabled: options.customerEnabled ?? true,
      supplierEnabled: options.supplierEnabled ?? false,
      subcontractorEnabled: options.subcontractorEnabled ?? false,
      currencyCode: options.currencyCode ?? 'USD',
      paymentTermsDays: 30,
    },
    sourceEvidenceRevisionIds: [randomUUID()],
    policyRevisionId: randomUUID(),
  };
  if (options.target !== undefined) {
    payload.target = options.target;
  }
  return {
    schemaVersion: 'u21-core.1',
    idempotencyKey: options.idempotencyKey ?? randomUUID(),
    businessDate: '2025-02-01',
    reason: 'Create partner draft for supplier onboarding',
    approvalRef: randomUUID(),
    dependencySnapshotId: randomUUID(),
    payload,
  };
}

function captureError(fn: () => unknown): MasterPartnerError {
  try {
    fn();
  } catch (error) {
    if (error instanceof MasterPartnerError) {
      return error;
    }
    throw error;
  }
  throw new Error('Expected MasterPartnerError but no error was thrown');
}

describe('master.partner.createDraft', () => {
  it('creates a draft and returns a completed receipt', () => {
    const handler = createPartnerCreateDraftHandler({
      clock: () => new Date('2025-02-01T12:34:56.000Z'),
    });

    const response = handler.execute(buildRequest());

    expect(response.status).toBe('completed');
    expect(response.receipt.commandCode).toBe(COMMAND_CODE);
    expect(response.receipt.resultKind).toBe('draft');
    expect(response.receipt.replayed).toBe(false);
    expect(response.receipt.completedAt).toBe('2025-02-01T12:34:56.000Z');
    expect(response.result.changeKind).toBe('create');
    expect(response.result.draftVersion).toBe(1);
    expect(response.receipt.affectedObjects).toHaveLength(1);
    expect(response.receipt.affectedObjects[0]?.objectId).toBe(response.result.draftId);
  });

  it('rejects a request with invalid parameters', () => {
    const handler = createPartnerCreateDraftHandler();

    const error = captureError(() => handler.execute(buildRequest({ currencyCode: 'usd' })));

    expect(error.code).toBe('INVALID_REQUEST');
    expect(error.httpStatus).toBe(400);
  });

  it('replays an identical duplicate without creating a second draft', () => {
    const handler = createPartnerCreateDraftHandler({
      clock: () => new Date('2025-02-01T00:00:00.000Z'),
    });
    const request = buildRequest({ idempotencyKey: randomUUID() });

    const first = handler.execute(request);
    const second = handler.execute(request);

    expect(second.receipt.replayed).toBe(true);
    expect(second.receipt.receiptId).toBe(first.receipt.receiptId);
    expect(second.result.draftId).toBe(first.result.draftId);
    expect(second.result.draftVersion).toBe(first.result.draftVersion);
  });

  it('rejects reuse of an idempotency key with a different payload', () => {
    const handler = createPartnerCreateDraftHandler();
    const idempotencyKey = randomUUID();

    handler.execute(buildRequest({ idempotencyKey }));
    const error = captureError(() =>
      handler.execute(buildRequest({ idempotencyKey, currencyCode: 'EUR' })),
    );

    expect(error.code).toBe('IDEMPOTENCY_CONFLICT');
    expect(error.httpStatus).toBe(409);
  });
});
