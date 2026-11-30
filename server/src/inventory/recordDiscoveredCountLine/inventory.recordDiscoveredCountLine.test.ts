import { describe, expect, it } from 'vitest';
import {
  recordDiscoveredCountLine,
  validateRequest,
  type CountLineRecord,
  type CountSessionRecord,
  type HandlerDeps,
  type InventoryRepo,
} from './inventory.recordDiscoveredCountLine.handler.js';

interface FakeRepoState {
  sessions: CountSessionRecord[];
  lines: CountLineRecord[];
}

function createFakeRepo(state: FakeRepoState): InventoryRepo {
  return {
    async findSession(tenantId, countSessionId) {
      return (
        state.sessions.find(
          (s) => s.tenantId === tenantId && s.countSessionId === countSessionId,
        ) ?? null
      );
    },
    async findLineByIdempotencyKey(tenantId, idempotencyKey) {
      return (
        state.lines.find(
          (l) => l.tenantId === tenantId && l.idempotencyKey === idempotencyKey,
        ) ?? null
      );
    },
    async findLineBySessionAndLineNo(tenantId, countSessionId, lineNo) {
      return (
        state.lines.find(
          (l) =>
            l.tenantId === tenantId &&
            l.countSessionId === countSessionId &&
            l.lineNo === lineNo,
        ) ?? null
      );
    },
    async insertLine(line) {
      state.lines.push(line);
    },
  };
}

function createDeps(state: FakeRepoState): HandlerDeps {
  let seq = 0;
  return {
    repo: createFakeRepo(state),
    clock: { now: () => new Date('2024-05-01T10:00:00.000Z') },
    ids: { next: () => `line-${++seq}` },
  };
}

function baseRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    tenantId: 'tenant-1',
    countSessionId: 'session-1',
    lineNo: 1,
    sku: 'SKU-001',
    locationId: 'loc-A1',
    discoveredQuantity: 12.5,
    uom: 'EA',
    idempotencyKey: 'idem-1',
    recordedBy: 'user-7',
    ...overrides,
  };
}

function openSessionState(): FakeRepoState {
  return {
    sessions: [{ tenantId: 'tenant-1', countSessionId: 'session-1', status: 'OPEN' }],
    lines: [],
  };
}

describe('inventory.recordDiscoveredCountLine', () => {
  it('records a discovered count line on the happy path', async () => {
    const state = openSessionState();
    const result = await recordDiscoveredCountLine(createDeps(state), baseRequest());

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.lineId).toBe('line-1');
    expect(result.data.status).toBe('RECORDED');
    expect(result.data.discoveredQuantity).toBe(12.5);
    expect(result.data.recordedAt).toBe('2024-05-01T10:00:00.000Z');
    expect(result.data.replayed).toBe(false);
    expect(state.lines).toHaveLength(1);
  });

  it('rejects invalid arguments with INVALID_ARGUMENT and field details', async () => {
    const state = openSessionState();
    const result = await recordDiscoveredCountLine(
      createDeps(state),
      baseRequest({ lineNo: 0, discoveredQuantity: -3, uom: 'each' }),
    );

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('INVALID_ARGUMENT');
    expect(result.error.details).toMatchObject({
      lineNo: expect.any(String),
      discoveredQuantity: expect.any(String),
      uom: expect.any(String),
    });
    expect(state.lines).toHaveLength(0);
  });

  it('is idempotent for repeated submissions with the same idempotency key', async () => {
    const state = openSessionState();
    const deps = createDeps(state);

    const first = await recordDiscoveredCountLine(deps, baseRequest());
    const second = await recordDiscoveredCountLine(deps, baseRequest());

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(second.data.lineId).toBe(first.data.lineId);
    expect(second.data.replayed).toBe(true);
    expect(state.lines).toHaveLength(1);
  });

  it('returns NOT_FOUND when the count session does not exist', async () => {
    const state: FakeRepoState = { sessions: [], lines: [] };
    const result = await recordDiscoveredCountLine(createDeps(state), baseRequest());

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('NOT_FOUND');
  });

  it('returns CONFLICT when the same lineNo is recorded twice in a session', async () => {
    const state = openSessionState();
    const deps = createDeps(state);

    const first = await recordDiscoveredCountLine(deps, baseRequest());
    expect(first.ok).toBe(true);

    const second = await recordDiscoveredCountLine(
      deps,
      baseRequest({ idempotencyKey: 'idem-2' }),
    );
    expect(second.ok).toBe(false);
    if (second.ok) return;
    expect(second.error.code).toBe('CONFLICT');
  });

  it('validateRequest accepts a well-formed payload', () => {
    const validated = validateRequest(baseRequest());
    expect(validated.ok).toBe(true);
    if (!validated.ok) return;
    expect(validated.data.sku).toBe('SKU-001');
  });
});
