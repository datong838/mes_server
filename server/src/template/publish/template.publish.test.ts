import { describe, it, expect, beforeEach } from 'vitest';
import {
  publishTemplate,
  validatePublishRequest,
  type HandlerDeps,
  type IdempotencyStore,
  type PublishTemplateResponse,
  type TemplateRecord,
  type TemplateRepo,
} from './template.publish.handler.js';

class InMemoryRepo implements TemplateRepo {
  private store = new Map<string, TemplateRecord>();
  seed(record: TemplateRecord): void {
    this.store.set(`${record.tenantId}:${record.templateId}`, { ...record });
  }
  async findById(tenantId: string, templateId: string): Promise<TemplateRecord | null> {
    const found = this.store.get(`${tenantId}:${templateId}`);
    return found ? { ...found } : null;
  }
  async save(record: TemplateRecord): Promise<void> {
    this.store.set(`${record.tenantId}:${record.templateId}`, { ...record });
  }
}

class InMemoryIdempotency implements IdempotencyStore {
  private store = new Map<string, PublishTemplateResponse>();
  async get(key: string): Promise<PublishTemplateResponse | null> {
    const v = this.store.get(key);
    return v ? { ...v } : null;
  }
  async put(key: string, value: PublishTemplateResponse): Promise<void> {
    this.store.set(key, { ...value });
  }
}

const FIXED_NOW = new Date('2024-05-01T10:00:00.000Z');

function makeDeps(repo: TemplateRepo): HandlerDeps {
  return {
    repo,
    idempotency: new InMemoryIdempotency(),
    clock: { now: () => FIXED_NOW },
  };
}

function draftRecord(): TemplateRecord {
  return {
    templateId: 'tpl_001',
    tenantId: 'tenant_a',
    name: 'Welcome Template',
    version: 1,
    status: 'draft',
    publishedAt: null,
    publishedBy: null,
    contentHash: null,
    updatedAt: '2024-04-01T00:00:00.000Z',
  };
}

const validInput = {
  templateId: 'tpl_001',
  tenantId: 'tenant_a',
  operatorId: 'user_42',
  expectedVersion: 1,
  idempotencyKey: 'idem-key-0001',
};

describe('template.publish handler', () => {
  let repo: InMemoryRepo;
  let deps: HandlerDeps;

  beforeEach(() => {
    repo = new InMemoryRepo();
    repo.seed(draftRecord());
    deps = makeDeps(repo);
  });

  it('publishes a draft template successfully', async () => {
    const result = await publishTemplate(deps, validInput);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe('published');
    expect(result.value.version).toBe(2);
    expect(result.value.publishedBy).toBe('user_42');
    expect(result.value.publishedAt).toBe(FIXED_NOW.toISOString());
    expect(result.value.contentHash).toMatch(/^[0-9a-f]{64}$/);
    expect(result.value.idempotentReplay).toBe(false);

    const stored = await repo.findById('tenant_a', 'tpl_001');
    expect(stored?.status).toBe('published');
    expect(stored?.version).toBe(2);
  });

  it('rejects invalid arguments', async () => {
    const bad = await publishTemplate(deps, { templateId: '', tenantId: 'tenant_a', operatorId: 'user_42' });
    expect(bad.ok).toBe(false);
    if (bad.ok) return;
    expect(bad.error.code).toBe('INVALID_ARGUMENT');

    const notObject = validatePublishRequest('nope');
    expect(notObject.ok).toBe(false);

    const badVersion = validatePublishRequest({ ...validInput, expectedVersion: 0 });
    expect(badVersion.ok).toBe(false);
    if (badVersion.ok) return;
    expect(badVersion.error.code).toBe('INVALID_ARGUMENT');
  });

  it('is idempotent on repeated submission with same key', async () => {
    const first = await publishTemplate(deps, validInput);
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    const second = await publishTemplate(deps, validInput);
    expect(second.ok).toBe(true);
    if (!second.ok) return;

    expect(second.value.idempotentReplay).toBe(true);
    expect(second.value.version).toBe(first.value.version);
    expect(second.value.contentHash).toBe(first.value.contentHash);

    const stored = await repo.findById('tenant_a', 'tpl_001');
    expect(stored?.version).toBe(2);
  });

  it('returns TEMPLATE_NOT_FOUND for unknown template', async () => {
    const result = await publishTemplate(deps, { ...validInput, templateId: 'tpl_missing' });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('TEMPLATE_NOT_FOUND');
  });

  it('returns VERSION_CONFLICT when expectedVersion mismatches', async () => {
    const result = await publishTemplate(deps, { ...validInput, expectedVersion: 9 });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('VERSION_CONFLICT');
  });
});
