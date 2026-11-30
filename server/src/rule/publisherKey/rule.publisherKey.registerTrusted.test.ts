import { describe, expect, it } from 'vitest';
import {
  InMemoryPublisherKeyRepo,
  createRegisterTrustedHandler,
} from './rule.publisherKey.registerTrusted.handler.js';

const KEY = 'pubkey-abc-123456';

function makeHandler() {
  const repo = new InMemoryPublisherKeyRepo([KEY]);
  return createRegisterTrustedHandler(repo);
}

describe('rule.publisherKey.registerTrusted', () => {
  it('registers trusted flag on normal path', async () => {
    const handler = makeHandler();
    const res = await handler({
      publisherKey: KEY,
      trusted: true,
      reason: 'verified by security review',
      operatorId: 'op-1',
      requestId: 'req-1',
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.data.idempotent).toBe(false);
      expect(res.data.record.publisherKey).toBe(KEY);
      expect(res.data.record.trusted).toBe(true);
      expect(res.data.record.reason).toBe('verified by security review');
      expect(res.data.record.operatorId).toBe('op-1');
      expect(res.data.record.id.length).toBeGreaterThan(0);
    }
  });

  it('rejects invalid arguments', async () => {
    const handler = makeHandler();

    const badKey = await handler({ publisherKey: 'x', trusted: true, operatorId: 'op-1' });
    expect(badKey.ok).toBe(false);
    if (!badKey.ok) expect(badKey.code).toBe('INVALID_ARGUMENT');

    const badTrusted = await handler({ publisherKey: KEY, trusted: 'yes', operatorId: 'op-1' });
    expect(badTrusted.ok).toBe(false);
    if (!badTrusted.ok) expect(badTrusted.code).toBe('INVALID_ARGUMENT');

    const missingOperator = await handler({ publisherKey: KEY, trusted: true });
    expect(missingOperator.ok).toBe(false);
    if (!missingOperator.ok) expect(missingOperator.code).toBe('INVALID_ARGUMENT');

    const notObject = await handler(null);
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) expect(notObject.code).toBe('INVALID_ARGUMENT');
  });

  it('is idempotent on duplicate submission', async () => {
    const handler = makeHandler();
    const payload = {
      publisherKey: KEY,
      trusted: false,
      reason: 'revoked',
      operatorId: 'op-2',
      requestId: 'req-dup',
    };

    const first = await handler(payload);
    expect(first.ok).toBe(true);
    if (first.ok) expect(first.data.idempotent).toBe(false);

    const second = await handler(payload);
    expect(second.ok).toBe(true);
    if (second.ok && first.ok) {
      expect(second.data.idempotent).toBe(true);
      expect(second.data.record.id).toBe(first.data.record.id);
    }
  });

  it('returns PUBLISHER_KEY_NOT_FOUND for unknown key', async () => {
    const handler = makeHandler();
    const res = await handler({
      publisherKey: 'unknown-key-999999',
      trusted: true,
      operatorId: 'op-3',
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('PUBLISHER_KEY_NOT_FOUND');
  });
});
