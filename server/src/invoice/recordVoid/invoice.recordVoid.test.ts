import { describe, it, expect, beforeEach } from 'vitest';
import {
  recordVoid,
  validateRequest,
  isHandlerError,
  type InvoiceRepo,
  type InvoiceRecord,
  type VoidIdempotencyRecord,
  type HandlerDeps,
} from './invoice.recordVoid.handler.js';

class InMemoryInvoiceRepo implements InvoiceRepo {
  invoices = new Map<string, InvoiceRecord>();
  idempotency = new Map<string, VoidIdempotencyRecord>();
  markVoidedCalls = 0;

  async findById(invoiceId: string): Promise<InvoiceRecord | null> {
    return this.invoices.get(invoiceId) ?? null;
  }

  async findIdempotency(key: string): Promise<VoidIdempotencyRecord | null> {
    return this.idempotency.get(key) ?? null;
  }

  async markVoided(
    invoiceId: string,
    voidId: string,
    voidedAt: string,
    reason: string,
  ): Promise<void> {
    this.markVoidedCalls += 1;
    const current = this.invoices.get(invoiceId);
    if (current === undefined) {
      throw new Error('invoice disappeared');
    }
    this.invoices.set(invoiceId, {
      ...current,
      status: 'VOIDED',
      voidedAt,
    });
    void reason;
  }

  async saveIdempotency(record: VoidIdempotencyRecord): Promise<void> {
    this.idempotency.set(record.idempotencyKey, record);
  }
}

function makeDeps(repo: InvoiceRepo): HandlerDeps {
  let seq = 0;
  return {
    repo,
    newId: () => `void-${++seq}`,
    now: () => new Date('2024-05-01T00:00:00.000Z'),
  };
}

function seedIssued(repo: InMemoryInvoiceRepo, invoiceId: string): void {
  repo.invoices.set(invoiceId, {
    invoiceId,
    tenantId: 'tenant-1',
    status: 'ISSUED',
    amountCents: 12345,
    voidedAt: null,
  });
}

describe('invoice.recordVoid', () => {
  let repo: InMemoryInvoiceRepo;
  let deps: HandlerDeps;

  beforeEach(() => {
    repo = new InMemoryInvoiceRepo();
    deps = makeDeps(repo);
  });

  it('正常路径：作废已开具发票并返回 VOIDED', async () => {
    seedIssued(repo, 'inv-1');
    const result = await recordVoid(
      { invoiceId: 'inv-1', reason: 'customer request', operatorId: 'user-1' },
      deps,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) {
      throw new Error('expected success');
    }
    expect(result.data.invoiceId).toBe('inv-1');
    expect(result.data.status).toBe('VOIDED');
    expect(result.data.voidId).toBe('void-1');
    expect(result.data.voidedAt).toBe('2024-05-01T00:00:00.000Z');
    expect(repo.markVoidedCalls).toBe(1);
    expect(repo.invoices.get('inv-1')?.status).toBe('VOIDED');
  });

  it('参数非法：缺少 invoiceId 返回 INVALID_ARGUMENT', async () => {
    const result = await recordVoid({ reason: 'x', operatorId: 'user-1' }, deps);
    expect(result.ok).toBe(false);
    if (result.ok) {
      throw new Error('expected failure');
    }
    expect(isHandlerError(result.error)).toBe(true);
    expect(result.error.code).toBe('INVALID_ARGUMENT');
    expect(repo.markVoidedCalls).toBe(0);
  });

  it('参数非法：非对象入参被拒绝', () => {
    const result = validateRequest('not-an-object');
    expect(result.ok).toBe(false);
    if (result.ok) {
      throw new Error('expected failure');
    }
    expect(result.error.code).toBe('INVALID_ARGUMENT');
  });

  it('重复提交：相同 idempotencyKey 返回同一结果且不重复落库', async () => {
    seedIssued(repo, 'inv-2');
    const payload = {
      invoiceId: 'inv-2',
      reason: 'duplicate test',
      operatorId: 'user-1',
      idempotencyKey: 'idem-abc',
    };
    const first = await recordVoid(payload, deps);
    const second = await recordVoid(payload, deps);
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) {
      throw new Error('expected both success');
    }
    expect(second.data.voidId).toBe(first.data.voidId);
    expect(second.data.voidedAt).toBe(first.data.voidedAt);
    expect(repo.markVoidedCalls).toBe(1);
  });

  it('重复提交：同一 idempotencyKey 指向不同发票返回 IDEMPOTENCY_CONFLICT', async () => {
    seedIssued(repo, 'inv-3');
    seedIssued(repo, 'inv-4');
    const first = await recordVoid(
      { invoiceId: 'inv-3', reason: 'r', operatorId: 'u', idempotencyKey: 'idem-x' },
      deps,
    );
    expect(first.ok).toBe(true);
    const second = await recordVoid(
      { invoiceId: 'inv-4', reason: 'r', operatorId: 'u', idempotencyKey: 'idem-x' },
      deps,
    );
    expect(second.ok).toBe(false);
    if (second.ok) {
      throw new Error('expected failure');
    }
    expect(second.error.code).toBe('IDEMPOTENCY_CONFLICT');
  });

  it('发票不存在返回 INVOICE_NOT_FOUND', async () => {
    const result = await recordVoid(
      { invoiceId: 'missing', reason: 'r', operatorId: 'u' },
      deps,
    );
    expect(result.ok).toBe(false);
    if (result.ok) {
      throw new Error('expected failure');
    }
    expect(result.error.code).toBe('INVOICE_NOT_FOUND');
  });

  it('已作废发票返回 INVOICE_ALREADY_VOIDED', async () => {
    repo.invoices.set('inv-5', {
      invoiceId: 'inv-5',
      tenantId: 'tenant-1',
      status: 'VOIDED',
      amountCents: 100,
      voidedAt: '2024-04-01T00:00:00.000Z',
    });
    const result = await recordVoid(
      { invoiceId: 'inv-5', reason: 'r', operatorId: 'u' },
      deps,
    );
    expect(result.ok).toBe(false);
    if (result.ok) {
      throw new Error('expected failure');
    }
    expect(result.error.code).toBe('INVOICE_ALREADY_VOIDED');
  });
});
