import { describe, expect, it, vi } from 'vitest';
import {
  createOrchestrator,
  OrchestrationError,
  type Citation,
  type OrchestrationRequest,
  type RetrieveFn,
} from './orchestrator.js';

const WHITELIST = ['uom.lookup', 'master.search'];

function makeCitations(): Citation[] {
  return [
    { docId: 'd1', title: 'UOM Basics', snippet: 'A unit of measure defines quantity.', score: 0.95 },
    { docId: 'd2', title: 'UOM Draft', snippet: 'Draft creation requires idempotency.', score: 0.8 },
    { docId: 'd3', title: 'Extra', snippet: 'Extra doc.', score: 0.5 },
  ];
}

function baseRequest(overrides: Partial<OrchestrationRequest> = {}): OrchestrationRequest {
  return {
    schemaVersion: '1.0.0',
    idempotencyKey: 'idem-1',
    query: 'what is a unit of measure',
    ...overrides,
  };
}

describe('I3.orchestration e2e knowledge QA', () => {
  it('happy path: retrieves, composes answer and returns receipt', async () => {
    const retrieve = vi.fn<RetrieveFn>(async () => makeCitations());
    const orchestrator = createOrchestrator({
      retrieve,
      toolWhitelist: WHITELIST,
      newId: () => 'receipt-1',
    });

    const res = await orchestrator.handle(baseRequest({ topK: 2, tool: 'uom.lookup' }));

    expect(res.receiptId).toBe('receipt-1');
    expect(res.schemaVersion).toBe('1.0.0');
    expect(res.idempotentReplay).toBe(false);
    expect(res.citations).toHaveLength(2);
    expect(res.answer).toContain('UOM Basics');
    expect(retrieve).toHaveBeenCalledTimes(1);
    expect(retrieve).toHaveBeenCalledWith('what is a unit of measure', 'knowledge');
  });

  it('invalid params: rejects missing query and disallowed tool', async () => {
    const retrieve = vi.fn<RetrieveFn>(async () => makeCitations());
    const orchestrator = createOrchestrator({ retrieve, toolWhitelist: WHITELIST });

    await expect(
      orchestrator.handle(baseRequest({ query: '   ' })),
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });

    await expect(
      orchestrator.handle(baseRequest({ idempotencyKey: '' })),
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });

    await expect(
      orchestrator.handle(baseRequest({ topK: 0 })),
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });

    await expect(
      orchestrator.handle(baseRequest({ tool: 'shell.exec' })),
    ).rejects.toMatchObject({ code: 'TOOL_NOT_ALLOWED' });

    await expect(
      orchestrator.handle(baseRequest({ schemaVersion: '9.9.9' })),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED_SCHEMA_VERSION' });

    expect(retrieve).not.toHaveBeenCalled();
  });

  it('duplicate submission: same idempotencyKey replays without re-retrieving', async () => {
    const retrieve = vi.fn<RetrieveFn>(async () => makeCitations());
    let counter = 0;
    const orchestrator = createOrchestrator({
      retrieve,
      toolWhitelist: WHITELIST,
      newId: () => `receipt-${++counter}`,
    });

    const first = await orchestrator.handle(baseRequest());
    const second = await orchestrator.handle(baseRequest());

    expect(first.idempotentReplay).toBe(false);
    expect(second.idempotentReplay).toBe(true);
    expect(second.receiptId).toBe(first.receiptId);
    expect(retrieve).toHaveBeenCalledTimes(1);
  });

  it('retrieval failure surfaces RETRIEVAL_FAILED with 502', async () => {
    const retrieve = vi.fn<RetrieveFn>(async () => {
      throw new Error('index offline');
    });
    const orchestrator = createOrchestrator({ retrieve, toolWhitelist: WHITELIST });

    await expect(orchestrator.handle(baseRequest())).rejects.toBeInstanceOf(OrchestrationError);
    await expect(orchestrator.handle(baseRequest())).rejects.toMatchObject({
      code: 'RETRIEVAL_FAILED',
      status: 502,
    });
  });
});
