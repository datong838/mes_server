import { describe, expect, it } from 'vitest';
import {
  createFixedClock,
  createInMemoryNotificationRepo,
  createPublishScopedHandler,
  createSequentialIdGenerator,
  type PublishScopedRequest,
} from './notification.publishScoped.handler.js';

function buildHandler() {
  const repo = createInMemoryNotificationRepo();
  const handler = createPublishScopedHandler({
    repo,
    clock: createFixedClock('2024-05-01T10:00:00.000Z'),
    idGenerator: createSequentialIdGenerator('ntf'),
  });
  return { repo, handler };
}

function validRequest(overrides: Partial<PublishScopedRequest> = {}): PublishScopedRequest {
  return {
    tenantId: 'tenant-1',
    scope: 'org',
    scopeId: 'org-42',
    channel: 'in_app',
    title: 'Maintenance window',
    body: 'Scheduled maintenance at 22:00 UTC.',
    idempotencyKey: 'idem-001',
    payload: { severity: 'info' },
    ...overrides,
  };
}

describe('notification.publishScoped handler', () => {
  it('publishes a scoped notification on the happy path', async () => {
    const { handler } = buildHandler();
    const result = await handler(validRequest());

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe('published');
    expect(result.value.deduplicated).toBe(false);
    expect(result.value.tenantId).toBe('tenant-1');
    expect(result.value.scope).toBe('org');
    expect(result.value.scopeId).toBe('org-42');
    expect(result.value.channel).toBe('in_app');
    expect(result.value.notificationId).toMatch(/^ntf_/);
    expect(result.value.publishedAt).toBe('2024-05-01T10:00:00.000Z');
  });

  it('rejects invalid arguments with explicit error codes', async () => {
    const { handler } = buildHandler();

    const notObject = await handler(null);
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) expect(notObject.error.code).toBe('INVALID_ARGUMENT');

    const missing = await handler({ tenantId: 'tenant-1', scope: 'org' });
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error.code).toBe('MISSING_FIELD');

    const badScope = await handler(validRequest({ scope: 'planet' as unknown as PublishScopedRequest['scope'] }));
    expect(badScope.ok).toBe(false);
    if (!badScope.ok) expect(badScope.error.code).toBe('INVALID_SCOPE');

    const badChannel = await handler(validRequest({ channel: 'fax' as unknown as PublishScopedRequest['channel'] }));
    expect(badChannel.ok).toBe(false);
    if (!badChannel.ok) expect(badChannel.error.code).toBe('INVALID_CHANNEL');

    const badPayload = await handler({ ...validRequest(), payload: [1, 2, 3] as unknown as Record<string, unknown> });
    expect(badPayload.ok).toBe(false);
    if (!badPayload.ok) expect(badPayload.error.code).toBe('INVALID_ARGUMENT');
  });

  it('is idempotent for repeated submissions with the same key', async () => {
    const { handler } = buildHandler();
    const first = await handler(validRequest());
    const second = await handler(validRequest());

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(second.value.deduplicated).toBe(true);
    expect(second.value.notificationId).toBe(first.value.notificationId);
    expect(second.value.publishedAt).toBe(first.value.publishedAt);
  });

  it('rejects reuse of an idempotency key with a different scope', async () => {
    const { handler } = buildHandler();
    const first = await handler(validRequest());
    expect(first.ok).toBe(true);

    const conflict = await handler(validRequest({ scope: 'user', scopeId: 'user-7' }));
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) expect(conflict.error.code).toBe('IDEMPOTENCY_CONFLICT');
  });
});
