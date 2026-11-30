import { describe, expect, it } from 'vitest';
import {
  createSimulateHandler,
  type SimulateRepo,
  type SimulateRequest,
  type SimulateResponse,
  type SimulateTaskRow,
} from './schedule.simulate.handler.js';

interface StoredSim {
  tenantId: string;
  simulationId: string;
  requestId: string;
  response: SimulateResponse;
}

function makeRepo(tasks: SimulateTaskRow[]): SimulateRepo & { stored: StoredSim[] } {
  const stored: StoredSim[] = [];
  return {
    stored,
    async listTasks(tenantId, planId, horizonStart, horizonEnd, resourceIds) {
      void tenantId;
      void planId;
      void horizonStart;
      void horizonEnd;
      if (resourceIds && resourceIds.length > 0) {
        return tasks.filter((t) => resourceIds.includes(t.resourceId));
      }
      return tasks;
    },
    async saveSimulation(tenantId, simulationId, requestId, response) {
      stored.push({ tenantId, simulationId, requestId, response });
    },
    async findSimulationByRequestId(tenantId, requestId) {
      const hit = stored.find((s) => s.tenantId === tenantId && s.requestId === requestId);
      return hit ? hit.response : null;
    },
  };
}

const baseReq: SimulateRequest = {
  tenantId: 't-1',
  planId: 'p-1',
  horizonStart: '2025-01-01T00:00:00Z',
  horizonEnd: '2025-01-02T00:00:00Z',
  requestId: 'req-1',
};

const tasks: SimulateTaskRow[] = [
  { taskId: 'a', resourceId: 'r1', start: '2025-01-01T01:00:00Z', end: '2025-01-01T03:00:00Z' },
  { taskId: 'b', resourceId: 'r1', start: '2025-01-01T02:00:00Z', end: '2025-01-01T04:00:00Z' },
];

describe('schedule.simulate handler', () => {
  it('computes slots and detects conflicts on normal path', async () => {
    const repo = makeRepo(tasks);
    let seq = 0;
    const handler = createSimulateHandler({ repo, newId: () => `id-${++seq}` });
    const res = await handler(baseReq);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.status).toBe('conflict');
    expect(res.value.slots).toHaveLength(2);
    expect(res.value.conflicts).toHaveLength(1);
    expect(res.value.conflicts[0]?.reason).toBe('overlap');
    expect(res.value.utilization).toBeGreaterThan(0);
    expect(repo.stored).toHaveLength(1);
  });

  it('rejects invalid horizon', async () => {
    const repo = makeRepo(tasks);
    const handler = createSimulateHandler({ repo, newId: () => 'id-x' });
    const res = await handler({ ...baseReq, horizonStart: '2025-01-03T00:00:00Z' });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe('INVALID_HORIZON');
    expect(repo.stored).toHaveLength(0);
  });

  it('rejects missing tenant and bad resourceIds', async () => {
    const repo = makeRepo(tasks);
    const handler = createSimulateHandler({ repo, newId: () => 'id-y' });
    const noTenant = await handler({ ...baseReq, tenantId: '  ' });
    expect(noTenant.ok).toBe(false);
    if (!noTenant.ok) expect(noTenant.error.code).toBe('MISSING_TENANT');

    const badRes = await handler({ ...baseReq, resourceIds: [''] });
    expect(badRes.ok).toBe(false);
    if (!badRes.ok) expect(badRes.error.code).toBe('INVALID_RESOURCE_IDS');
  });

  it('is idempotent for repeated requestId', async () => {
    const repo = makeRepo(tasks);
    let seq = 0;
    const handler = createSimulateHandler({ repo, newId: () => `id-${++seq}` });
    const first = await handler(baseReq);
    const second = await handler(baseReq);
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(second.value.simulationId).toBe(first.value.simulationId);
    expect(repo.stored).toHaveLength(1);
  });
});
