import { describe, expect, it } from 'vitest';
import {
  createInMemoryDeps,
  handleEnergyChannelRegister,
  validateRegisterRequest,
  type RegisterDeps,
} from './energy.channel.register.handler.js';

function validPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    channelCode: 'CH_ALPHA_01',
    channelName: 'Alpha Channel',
    channelType: 'DISTRIBUTOR',
    operatorId: 'op-1001',
    idempotencyKey: 'idem-key-0001',
    remark: 'first registration',
    ...overrides,
  };
}

describe('energy.channel.register', () => {
  it('registers a channel on the happy path', async () => {
    const deps = createInMemoryDeps();
    const result = await handleEnergyChannelRegister(deps, validPayload());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.channelCode).toBe('CH_ALPHA_01');
    expect(result.data.channelName).toBe('Alpha Channel');
    expect(result.data.channelType).toBe('DISTRIBUTOR');
    expect(result.data.status).toBe('ACTIVE');
    expect(result.data.idempotentReplay).toBe(false);
    expect(result.data.channelId.length).toBeGreaterThan(0);
    expect(result.data.createdAt).toBe('2024-01-01T00:00:00.000Z');
  });

  it('rejects invalid arguments with INVALID_ARGUMENT', async () => {
    const deps = createInMemoryDeps();

    const missingCode = await handleEnergyChannelRegister(
      deps,
      validPayload({ channelCode: '' }),
    );
    expect(missingCode.ok).toBe(false);
    if (!missingCode.ok) {
      expect(missingCode.error.code).toBe('INVALID_ARGUMENT');
    }

    const badCode = await handleEnergyChannelRegister(
      deps,
      validPayload({ channelCode: 'bad code!' }),
    );
    expect(badCode.ok).toBe(false);
    if (!badCode.ok) {
      expect(badCode.error.code).toBe('INVALID_ARGUMENT');
    }

    const badType = await handleEnergyChannelRegister(
      deps,
      validPayload({ channelType: 'lowercase' }),
    );
    expect(badType.ok).toBe(false);
    if (!badType.ok) {
      expect(badType.error.code).toBe('INVALID_ARGUMENT');
    }

    const notObject = await handleEnergyChannelRegister(deps, 'not-an-object');
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) {
      expect(notObject.error.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('is idempotent for repeated submissions with the same key', async () => {
    const deps = createInMemoryDeps();
    const first = await handleEnergyChannelRegister(deps, validPayload());
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    const second = await handleEnergyChannelRegister(deps, validPayload());
    expect(second.ok).toBe(true);
    if (!second.ok) return;

    expect(second.data.channelId).toBe(first.data.channelId);
    expect(second.data.idempotentReplay).toBe(true);
  });

  it('rejects idempotency key reuse with a different payload', async () => {
    const deps = createInMemoryDeps();
    const first = await handleEnergyChannelRegister(deps, validPayload());
    expect(first.ok).toBe(true);

    const conflict = await handleEnergyChannelRegister(
      deps,
      validPayload({ channelName: 'Different Name' }),
    );
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) {
      expect(conflict.error.code).toBe('IDEMPOTENCY_CONFLICT');
    }
  });

  it('rejects duplicate channelCode with a new idempotency key', async () => {
    const deps = createInMemoryDeps();
    const first = await handleEnergyChannelRegister(deps, validPayload());
    expect(first.ok).toBe(true);

    const duplicate = await handleEnergyChannelRegister(
      deps,
      validPayload({ idempotencyKey: 'idem-key-0002' }),
    );
    expect(duplicate.ok).toBe(false);
    if (!duplicate.ok) {
      expect(duplicate.error.code).toBe('DUPLICATE_CHANNEL_CODE');
    }
  });

  it('validateRegisterRequest normalizes whitespace and optional remark', () => {
    const validated = validateRegisterRequest(
      validPayload({ channelName: '  Trimmed Name  ', remark: '   ' }),
    );
    expect(validated.ok).toBe(true);
    if (!validated.ok) return;
    expect(validated.data.channelName).toBe('Trimmed Name');
    expect(validated.data.remark).toBeUndefined();
  });

  it('surfaces INTERNAL_ERROR when the repo throws', async () => {
    const base = createInMemoryDeps();
    const failing: RegisterDeps = {
      ...base,
      channelRepo: {
        async findByCode(): Promise<null> {
          return null;
        },
        async insert(): Promise<void> {
          throw new Error('db down');
        },
      },
    };
    const result = await handleEnergyChannelRegister(failing, validPayload());
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('INTERNAL_ERROR');
      expect(result.error.message).toBe('db down');
    }
  });
});
