import { randomUUID } from 'node:crypto';

export type DeviceBindAuthorizedRequest = {
  deviceId: string;
  tenantId: string;
  operatorId: string;
  authorizedUserId: string;
  requestId?: string;
};

export type DeviceBindAuthorizedResponse = {
  bindingId: string;
  deviceId: string;
  tenantId: string;
  authorizedUserId: string;
  status: 'bound';
  boundAt: string;
};

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'DEVICE_NOT_FOUND'
  | 'DEVICE_ALREADY_BOUND'
  | 'DUPLICATE_REQUEST'
  | 'INTERNAL_ERROR';

export type HandlerResult<T> =
  | { ok: true; data: T }
  | { ok: false; code: ErrorCode; message: string };

export interface DeviceRecord {
  deviceId: string;
  tenantId: string;
  boundUserId: string | null;
  boundAt: string | null;
}

export interface DeviceRepo {
  findById(deviceId: string): Promise<DeviceRecord | null>;
  bind(deviceId: string, tenantId: string, authorizedUserId: string, boundAt: string): Promise<void>;
}

export interface BindingRepo {
  findByRequestId(requestId: string): Promise<DeviceBindAuthorizedResponse | null>;
  save(requestId: string, response: DeviceBindAuthorizedResponse): Promise<void>;
}

export interface Clock {
  now(): Date;
}

export interface IdGenerator {
  next(): string;
}

export interface Deps {
  deviceRepo: DeviceRepo;
  bindingRepo: BindingRepo;
  clock: Clock;
  idGenerator: IdGenerator;
}

const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

function isNonEmptyId(value: unknown): value is string {
  return typeof value === 'string' && ID_PATTERN.test(value);
}

function validate(input: unknown): HandlerResult<DeviceBindAuthorizedRequest> {
  if (typeof input !== 'object' || input === null) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'request body must be an object' };
  }
  const raw = input as Record<string, unknown>;
  if (!isNonEmptyId(raw.deviceId)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'deviceId is invalid' };
  }
  if (!isNonEmptyId(raw.tenantId)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'tenantId is invalid' };
  }
  if (!isNonEmptyId(raw.operatorId)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'operatorId is invalid' };
  }
  if (!isNonEmptyId(raw.authorizedUserId)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'authorizedUserId is invalid' };
  }
  if (raw.requestId !== undefined && !isNonEmptyId(raw.requestId)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'requestId is invalid' };
  }
  return {
    ok: true,
    data: {
      deviceId: raw.deviceId,
      tenantId: raw.tenantId,
      operatorId: raw.operatorId,
      authorizedUserId: raw.authorizedUserId,
      requestId: raw.requestId as string | undefined,
    },
  };
}

export function createBindAuthorizedHandler(deps: Deps) {
  return async function bindAuthorized(input: unknown): Promise<HandlerResult<DeviceBindAuthorizedResponse>> {
    const validated = validate(input);
    if (!validated.ok) {
      return validated;
    }
    const req = validated.data;
    const requestId = req.requestId ?? `auto-${req.deviceId}-${req.authorizedUserId}`;

    try {
      const existing = await deps.bindingRepo.findByRequestId(requestId);
      if (existing) {
        return { ok: true, data: existing };
      }

      const device = await deps.deviceRepo.findById(req.deviceId);
      if (!device) {
        return { ok: false, code: 'DEVICE_NOT_FOUND', message: `device ${req.deviceId} not found` };
      }
      if (device.tenantId !== req.tenantId) {
        return { ok: false, code: 'DEVICE_NOT_FOUND', message: `device ${req.deviceId} not found in tenant` };
      }
      if (device.boundUserId !== null) {
        if (device.boundUserId === req.authorizedUserId) {
          const replay: DeviceBindAuthorizedResponse = {
            bindingId: `binding-${req.deviceId}-${req.authorizedUserId}`,
            deviceId: req.deviceId,
            tenantId: req.tenantId,
            authorizedUserId: req.authorizedUserId,
            status: 'bound',
            boundAt: device.boundAt ?? deps.clock.now().toISOString(),
          };
          await deps.bindingRepo.save(requestId, replay);
          return { ok: true, data: replay };
        }
        return {
          ok: false,
          code: 'DEVICE_ALREADY_BOUND',
          message: `device ${req.deviceId} already bound to another user`,
        };
      }

      const boundAt = deps.clock.now().toISOString();
      await deps.deviceRepo.bind(req.deviceId, req.tenantId, req.authorizedUserId, boundAt);
      const response: DeviceBindAuthorizedResponse = {
        bindingId: deps.idGenerator.next(),
        deviceId: req.deviceId,
        tenantId: req.tenantId,
        authorizedUserId: req.authorizedUserId,
        status: 'bound',
        boundAt,
      };
      await deps.bindingRepo.save(requestId, response);
      return { ok: true, data: response };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'unknown error';
      return { ok: false, code: 'INTERNAL_ERROR', message };
    }
  };
}

export function createInMemoryDeps(): Deps {
  const devices = new Map<string, DeviceRecord>();
  const bindings = new Map<string, DeviceBindAuthorizedResponse>();
  return {
    deviceRepo: {
      async findById(deviceId: string): Promise<DeviceRecord | null> {
        return devices.get(deviceId) ?? null;
      },
      async bind(deviceId: string, tenantId: string, authorizedUserId: string, boundAt: string): Promise<void> {
        const current = devices.get(deviceId);
        if (!current) {
          throw new Error(`device ${deviceId} missing during bind`);
        }
        devices.set(deviceId, { ...current, tenantId, boundUserId: authorizedUserId, boundAt });
      },
    },
    bindingRepo: {
      async findByRequestId(requestId: string): Promise<DeviceBindAuthorizedResponse | null> {
        return bindings.get(requestId) ?? null;
      },
      async save(requestId: string, response: DeviceBindAuthorizedResponse): Promise<void> {
        bindings.set(requestId, response);
      },
    },
    clock: { now: () => new Date('2024-01-01T00:00:00.000Z') },
    idGenerator: { next: () => randomUUID() },
  };
}

export function seedDevice(deps: Deps, record: DeviceRecord): void {
  const repo = deps.deviceRepo as DeviceRepo & { __seed?: (r: DeviceRecord) => void };
  if (typeof repo.__seed === 'function') {
    repo.__seed(record);
  }
}
