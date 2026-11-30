import { randomUUID } from 'node:crypto';

export type SimulateStatus = 'ok' | 'conflict' | 'invalid';

export interface SimulateRequest {
  tenantId: string;
  planId: string;
  horizonStart: string;
  horizonEnd: string;
  resourceIds?: string[];
  requestId?: string;
}

export interface SimulateSlot {
  resourceId: string;
  taskId: string;
  start: string;
  end: string;
}

export interface SimulateConflict {
  resourceId: string;
  taskIds: string[];
  start: string;
  end: string;
  reason: string;
}

export interface SimulateResponse {
  simulationId: string;
  status: SimulateStatus;
  slots: SimulateSlot[];
  conflicts: SimulateConflict[];
  utilization: number;
}

export interface SimulateTaskRow {
  taskId: string;
  resourceId: string;
  start: string;
  end: string;
}

export interface SimulateRepo {
  listTasks(tenantId: string, planId: string, horizonStart: string, horizonEnd: string, resourceIds?: string[]): Promise<SimulateTaskRow[]>;
  saveSimulation(tenantId: string, simulationId: string, requestId: string, response: SimulateResponse): Promise<void>;
  findSimulationByRequestId(tenantId: string, requestId: string): Promise<SimulateResponse | null>;
}

export interface SimulateDeps {
  repo: SimulateRepo;
  newId?: () => string;
  now?: () => Date;
}

export type SimulateErrorCode =
  | 'INVALID_ARGUMENT'
  | 'MISSING_TENANT'
  | 'MISSING_PLAN'
  | 'INVALID_HORIZON'
  | 'INVALID_RESOURCE_IDS'
  | 'INTERNAL_ERROR';

export interface SimulateError {
  code: SimulateErrorCode;
  message: string;
}

export type SimulateResult =
  | { ok: true; value: SimulateResponse }
  | { ok: false; error: SimulateError };

const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function parseIso(v: string): number | null {
  if (!ISO_RE.test(v)) return null;
  const t = Date.parse(v);
  return Number.isNaN(t) ? null : t;
}

function fail(code: SimulateErrorCode, message: string): SimulateResult {
  return { ok: false, error: { code, message } };
}

function validate(input: SimulateRequest): SimulateError | null {
  if (input == null || typeof input !== 'object') {
    return { code: 'INVALID_ARGUMENT', message: 'request body must be an object' };
  }
  if (!isNonEmptyString(input.tenantId)) {
    return { code: 'MISSING_TENANT', message: 'tenantId is required' };
  }
  if (!isNonEmptyString(input.planId)) {
    return { code: 'MISSING_PLAN', message: 'planId is required' };
  }
  const start = parseIso(input.horizonStart);
  const end = parseIso(input.horizonEnd);
  if (start === null || end === null || start >= end) {
    return { code: 'INVALID_HORIZON', message: 'horizonStart/horizonEnd must be valid ISO-8601 UTC and start < end' };
  }
  if (input.resourceIds !== undefined) {
    if (!Array.isArray(input.resourceIds) || input.resourceIds.some((r) => !isNonEmptyString(r))) {
      return { code: 'INVALID_RESOURCE_IDS', message: 'resourceIds must be an array of non-empty strings' };
    }
  }
  if (input.requestId !== undefined && !isNonEmptyString(input.requestId)) {
    return { code: 'INVALID_ARGUMENT', message: 'requestId must be a non-empty string when provided' };
  }
  return null;
}

function computeSimulation(
  simulationId: string,
  tasks: SimulateTaskRow[],
  horizonStart: number,
  horizonEnd: number,
): SimulateResponse {
  const slots: SimulateSlot[] = [];
  const conflicts: SimulateConflict[] = [];
  const byResource = new Map<string, SimulateTaskRow[]>();

  for (const t of tasks) {
    const list = byResource.get(t.resourceId);
    if (list) list.push(t);
    else byResource.set(t.resourceId, [t]);
  }

  let busyMs = 0;
  for (const [resourceId, rows] of byResource) {
    const sorted = [...rows].sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
    let lastEnd = -Infinity;
    let lastTaskId = '';
    for (const row of sorted) {
      const s = Date.parse(row.start);
      const e = Date.parse(row.end);
      if (Number.isNaN(s) || Number.isNaN(e) || s >= e) {
        conflicts.push({ resourceId, taskIds: [row.taskId], start: row.start, end: row.end, reason: 'invalid_interval' });
        continue;
      }
      const clippedStart = Math.max(s, horizonStart);
      const clippedEnd = Math.min(e, horizonEnd);
      if (clippedStart >= clippedEnd) continue;
      slots.push({ resourceId, taskId: row.taskId, start: row.start, end: row.end });
      busyMs += clippedEnd - clippedStart;
      if (s < lastEnd) {
        conflicts.push({
          resourceId,
          taskIds: [lastTaskId, row.taskId],
          start: row.start,
          end: row.end,
          reason: 'overlap',
        });
      }
      if (e > lastEnd) {
        lastEnd = e;
        lastTaskId = row.taskId;
      }
    }
  }

  const horizonMs = horizonEnd - horizonStart;
  const resourceCount = Math.max(byResource.size, 1);
  const utilization = horizonMs > 0 ? Math.min(1, busyMs / (horizonMs * resourceCount)) : 0;

  return {
    simulationId,
    status: conflicts.length > 0 ? 'conflict' : 'ok',
    slots,
    conflicts,
    utilization: Math.round(utilization * 10000) / 10000,
  };
}

export function createSimulateHandler(deps: SimulateDeps) {
  const newId = deps.newId ?? randomUUID;

  return async function simulate(input: SimulateRequest): Promise<SimulateResult> {
    const invalid = validate(input);
    if (invalid) return { ok: false, error: invalid };

    const requestId = input.requestId ?? newId();

    try {
      const existing = await deps.repo.findSimulationByRequestId(input.tenantId, requestId);
      if (existing) return { ok: true, value: existing };

      const tasks = await deps.repo.listTasks(
        input.tenantId,
        input.planId,
        input.horizonStart,
        input.horizonEnd,
        input.resourceIds,
      );

      const simulationId = newId();
      const response = computeSimulation(
        simulationId,
        tasks,
        Date.parse(input.horizonStart),
        Date.parse(input.horizonEnd),
      );

      await deps.repo.saveSimulation(input.tenantId, simulationId, requestId, response);
      return { ok: true, value: response };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'unexpected error';
      return fail('INTERNAL_ERROR', message);
    }
  };
}

export type SimulateHandler = ReturnType<typeof createSimulateHandler>;
