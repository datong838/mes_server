import { describe, expect, it } from 'vitest';
import {
  InMemoryIssueInquiryRepo,
  IssueInquiryService,
  PurchaseIssueInquiryHandler,
  createPurchaseIssueInquiryHandler,
  validateIssueInquiryInput,
} from './purchase.issueInquiry.handler.js';

const validPayload = {
  tenantId: 'tenant-001',
  inquiryNo: 'INQ-2024-0001',
  supplierId: 'supplier-42',
  materialCode: 'MAT-001',
  quantity: 100,
  requestedBy: 'user-7',
  remark: 'urgent',
};

describe('purchase.issueInquiry handler', () => {
  it('creates an inquiry on the happy path', async () => {
    const handler = createPurchaseIssueInquiryHandler();
    const res = await handler.handle(validPayload);
    expect(res.status).toBe(201);
    expect(res.body['code']).toBe('CREATED');
    const data = res.body['data'] as Record<string, unknown>;
    expect(data['inquiryNo']).toBe('INQ-2024-0001');
    expect(data['status']).toBe('OPEN');
    expect(data['quantity']).toBe(100);
  });

  it('rejects invalid arguments with 400', async () => {
    const handler = createPurchaseIssueInquiryHandler();
    const res = await handler.handle({ ...validPayload, quantity: -5 });
    expect(res.status).toBe(400);
    expect(res.body['code']).toBe('INVALID_ARGUMENT');

    const res2 = await handler.handle({ ...validPayload, inquiryNo: '' });
    expect(res2.status).toBe(400);
    expect(res2.body['code']).toBe('INVALID_ARGUMENT');

    const res3 = await handler.handle(null);
    expect(res3.status).toBe(400);
  });

  it('is idempotent on duplicate submission', async () => {
    const handler = createPurchaseIssueInquiryHandler();
    const first = await handler.handle(validPayload);
    const second = await handler.handle(validPayload);
    expect(first.status).toBe(201);
    expect(second.status).toBe(200);
    expect(second.body['idempotent']).toBe(true);
    const a = first.body['data'] as Record<string, unknown>;
    const b = second.body['data'] as Record<string, unknown>;
    expect(a['id']).toBe(b['id']);
  });

  it('handles concurrent duplicate inserts idempotently', async () => {
    const repo = new InMemoryIssueInquiryRepo();
    const service = new IssueInquiryService(repo, () => new Date('2024-01-01T00:00:00.000Z'));
    const handler = new PurchaseIssueInquiryHandler(service);
    const [r1, r2] = await Promise.all([handler.handle(validPayload), handler.handle(validPayload)]);
    const statuses = [r1.status, r2.status].sort();
    expect(statuses).toEqual([200, 201]);
  });

  it('validates input shape directly', () => {
    const parsed = validateIssueInquiryInput(validPayload);
    expect(parsed.tenantId).toBe('tenant-001');
    expect(parsed.remark).toBe('urgent');
    expect(() => validateIssueInquiryInput({ ...validPayload, quantity: 1.5 })).toThrowError();
    expect(() => validateIssueInquiryInput({ ...validPayload, materialCode: 'bad code!' })).toThrowError();
  });
});
