import { describe, expect, it } from 'vitest';
import {
  InMemoryTemplateRepo,
  createCreateDraftHandler,
  validateCreateDraftRequest,
  type CreateDraftRequest,
} from './template.createDraft.handler.js';

function makeHandler() {
  return createCreateDraftHandler(new InMemoryTemplateRepo());
}

const validReq: CreateDraftRequest = {
  tenantId: 'tenant-1',
  code: 'TPL_ORDER',
  name: 'Order Template',
  description: 'draft for order flow',
  createdBy: 'user-1',
  requestId: 'req-1',
};

describe('template.createDraft handler', () => {
  it('creates a draft on the happy path', async () => {
    const handler = makeHandler();
    const res = await handler(validReq);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.idempotent).toBe(false);
      expect(res.data.status).toBe('draft');
      expect(res.data.version).toBe(1);
      expect(res.data.code).toBe('TPL_ORDER');
      expect(res.data.tenantId).toBe('tenant-1');
      expect(res.data.id).toMatch(/[0-9a-f-]{36}/);
    }
  });

  it('rejects invalid arguments with INVALID_ARGUMENT', async () => {
    const handler = makeHandler();
    const missingCode = await handler({ ...validReq, code: '' });
    expect(missingCode.ok).toBe(false);
    if (!missingCode.ok) {
      expect(missingCode.code).toBe('INVALID_ARGUMENT');
      expect(missingCode.details?.field).toBe('code');
    }

    const badCode = await handler({ ...validReq, code: '1bad code!' });
    expect(badCode.ok).toBe(false);
    if (!badCode.ok) {
      expect(badCode.code).toBe('INVALID_ARGUMENT');
    }

    const badDesc = await handler({ ...validReq, description: 42 });
    expect(badDesc.ok).toBe(false);
    if (!badDesc.ok) {
      expect(badDesc.details?.field).toBe('description');
    }

    const noTenant = await handler({ ...validReq, tenantId: undefined });
    expect(noTenant.ok).toBe(false);
    if (!noTenant.ok) {
      expect(noTenant.details?.field).toBe('tenantId');
    }
  });

  it('is idempotent for repeated submissions with the same requestId', async () => {
    const handler = makeHandler();
    const first = await handler(validReq);
    const second = await handler(validReq);
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(second.idempotent).toBe(true);
      expect(second.data.id).toBe(first.data.id);
    }
  });

  it('rejects duplicate code with a different requestId', async () => {
    const handler = makeHandler();
    const first = await handler(validReq);
    expect(first.ok).toBe(true);
    const dup = await handler({ ...validReq, requestId: 'req-2' });
    expect(dup.ok).toBe(false);
    if (!dup.ok) {
      expect(dup.code).toBe('DUPLICATE_DRAFT');
      expect(dup.details?.field).toBe('code');
    }
  });

  it('validateCreateDraftRequest trims and normalizes input', () => {
    const result = validateCreateDraftRequest({
      tenantId: '  tenant-1 ',
      code: ' TPL_A ',
      name: '  Name  ',
      createdBy: ' user-1 ',
    });
    expect('ok' in result && result.ok).toBe(true);
    if ('ok' in result && result.ok) {
      expect(result.value.tenantId).toBe('tenant-1');
      expect(result.value.code).toBe('TPL_A');
      expect(result.value.name).toBe('Name');
      expect(result.value.createdBy).toBe('user-1');
    }
  });
});
