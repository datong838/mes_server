import { describe, expect, it } from 'vitest';
import {
  BankAccountCreateDraftService,
  BankAccountError,
  InMemoryBankAccountRepo,
  createBankAccountCreateDraftHandler,
  validateCreateDraftInput,
} from './bankAccount.createDraft.handler.js';

function makeService(): BankAccountCreateDraftService {
  let seq = 0;
  return new BankAccountCreateDraftService(
    new InMemoryBankAccountRepo(),
    () => new Date('2024-01-01T00:00:00.000Z'),
    () => `id-${++seq}`,
  );
}

const validPayload = {
  tenantId: 'tenant-1',
  accountNo: '6222-0001-0002',
  accountName: 'Main Operating Account',
  bankName: 'ICBC',
  currency: 'cny',
  requestId: 'req-1',
};

describe('bankAccount.createDraft', () => {
  it('creates a draft on the happy path', async () => {
    const service = makeService();
    const result = await service.createDraft(validPayload);

    expect(result.code).toBe('OK');
    expect(result.data.id).toBe('id-1');
    expect(result.data.status).toBe('DRAFT');
    expect(result.data.currency).toBe('CNY');
    expect(result.data.createdAt).toBe('2024-01-01T00:00:00.000Z');
  });

  it('rejects invalid payloads with INVALID_ARGUMENT / MISSING_FIELD', async () => {
    const service = makeService();

    await expect(service.createDraft(null)).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });

    await expect(
      service.createDraft({ ...validPayload, accountNo: '' }),
    ).rejects.toBeInstanceOf(BankAccountError);

    await expect(
      service.createDraft({ ...validPayload, currency: 'RMB1' }),
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });

    expect(() => validateCreateDraftInput({ ...validPayload, bankName: 42 })).toThrow(
      BankAccountError,
    );
  });

  it('is idempotent for repeated submissions with the same requestId', async () => {
    const service = makeService();
    const first = await service.createDraft(validPayload);
    const second = await service.createDraft(validPayload);

    expect(first.code).toBe('OK');
    expect(second.code).toBe('IDEMPOTENT_REPLAY');
    expect(second.data.id).toBe(first.data.id);
  });

  it('rejects duplicate accountNo under a different requestId', async () => {
    const service = makeService();
    await service.createDraft(validPayload);

    await expect(
      service.createDraft({ ...validPayload, requestId: 'req-2' }),
    ).rejects.toMatchObject({ code: 'DUPLICATE_ACCOUNT' });
  });

  it('maps service outcomes to HTTP responses in the handler', async () => {
    const handler = createBankAccountCreateDraftHandler(makeService());

    const created = await handler(validPayload);
    expect(created.status).toBe(201);
    expect(created.body.code).toBe('OK');

    const replay = await handler(validPayload);
    expect(replay.status).toBe(200);
    expect(replay.body.code).toBe('IDEMPOTENT_REPLAY');

    const bad = await handler({ ...validPayload, requestId: 'req-x', accountNo: '!!' });
    expect(bad.status).toBe(400);
    expect(bad.body.code).toBe('INVALID_ARGUMENT');
  });
});
