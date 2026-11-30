import { readFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export type ErrorCode =
  | 'INVALID_REQUEST'
  | 'REGISTRY_LOAD_FAILED'
  | 'REGISTRY_INVALID'
  | 'NO_PROVIDER'
  | 'CONTEXT_TOO_LARGE';

export interface GatewayError {
  ok: false;
  code: ErrorCode;
  message: string;
}

export interface ProviderConfig {
  id: string;
  /** Model families this provider can serve, e.g. ["chat","embedding"]. */
  capabilities: string[];
  /** Relative priority; higher wins when multiple providers match. */
  priority: number;
  /** Whether the provider is currently enabled. */
  enabled: boolean;
  /** Optional max context tokens supported by the provider. */
  maxContextTokens?: number;
}

export interface ProviderRegistry {
  version: string;
  providers: ProviderConfig[];
}

export interface RouteRequest {
  /** Idempotency key for the request. */
  requestId: string;
  /** Task identifier, e.g. "T-Z2-context-pack". */
  task: string;
  /** Required capability, e.g. "chat". */
  capability: string;
  /** Optional estimated context size in tokens. */
  contextTokens?: number;
}

export interface RouteResult {
  ok: true;
  requestId: string;
  providerId: string;
  registryVersion: string;
  /** True when the result was served from the idempotency cache. */
  cached: boolean;
}

export type RouteResponse = RouteResult | GatewayError;

const DEFAULT_REGISTRY_FILE = 'providers.json';

function defaultRegistryPath(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  return join(here, DEFAULT_REGISTRY_FILE);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function parseProvider(raw: unknown, index: number): ProviderConfig {
  if (raw == null || typeof raw !== 'object') {
    throw new Error(`providers[${index}] must be an object`);
  }
  const record = raw as Record<string, unknown>;
  if (!isNonEmptyString(record.id)) {
    throw new Error(`providers[${index}].id must be a non-empty string`);
  }
  if (!Array.isArray(record.capabilities) || record.capabilities.length === 0) {
    throw new Error(`providers[${index}].capabilities must be a non-empty array`);
  }
  const capabilities: string[] = [];
  for (const cap of record.capabilities) {
    if (!isNonEmptyString(cap)) {
      throw new Error(`providers[${index}].capabilities must contain non-empty strings`);
    }
    capabilities.push(cap);
  }
  if (typeof record.priority !== 'number' || !Number.isFinite(record.priority)) {
    throw new Error(`providers[${index}].priority must be a finite number`);
  }
  if (typeof record.enabled !== 'boolean') {
    throw new Error(`providers[${index}].enabled must be a boolean`);
  }
  const provider: ProviderConfig = {
    id: record.id,
    capabilities,
    priority: record.priority,
    enabled: record.enabled,
  };
  if (record.maxContextTokens !== undefined) {
    if (
      typeof record.maxContextTokens !== 'number' ||
      !Number.isFinite(record.maxContextTokens) ||
      record.maxContextTokens <= 0
    ) {
      throw new Error(`providers[${index}].maxContextTokens must be a positive number`);
    }
    provider.maxContextTokens = record.maxContextTokens;
  }
  return provider;
}

function parseRegistry(raw: unknown): ProviderRegistry {
  if (raw == null || typeof raw !== 'object') {
    throw new Error('registry must be an object');
  }
  const record = raw as Record<string, unknown>;
  if (!isNonEmptyString(record.version)) {
    throw new Error('registry.version must be a non-empty string');
  }
  if (!Array.isArray(record.providers)) {
    throw new Error('registry.providers must be an array');
  }
  const providers = record.providers.map((item, index) => parseProvider(item, index));
  return { version: record.version, providers };
}

export function loadRegistry(filePath?: string): ProviderRegistry {
  const target = filePath ?? defaultRegistryPath();
  let text: string;
  try {
    text = readFileSync(target, 'utf8');
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(`failed to read registry at ${target}: ${reason}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(`failed to parse registry at ${target}: ${reason}`);
  }
  return parseRegistry(parsed);
}

export function selectProvider(
  registry: ProviderRegistry,
  capability: string,
  contextTokens?: number,
): ProviderConfig | undefined {
  if (!isNonEmptyString(capability)) {
    return undefined;
  }
  const candidates = registry.providers.filter((provider) => {
    if (!provider.enabled) {
      return false;
    }
    if (!provider.capabilities.includes(capability)) {
      return false;
    }
    if (contextTokens !== undefined && provider.maxContextTokens !== undefined) {
      return provider.maxContextTokens >= contextTokens;
    }
    return true;
  });
  if (candidates.length === 0) {
    return undefined;
  }
  let best = candidates[0];
  for (const candidate of candidates) {
    if (candidate.priority > best.priority) {
      best = candidate;
    }
  }
  return best;
}

function validateRouteRequest(input: unknown): RouteRequest | GatewayError {
  if (input == null || typeof input !== 'object') {
    return { ok: false, code: 'INVALID_REQUEST', message: 'request must be an object' };
  }
  const record = input as Record<string, unknown>;
  if (!isNonEmptyString(record.requestId)) {
    return { ok: false, code: 'INVALID_REQUEST', message: 'requestId must be a non-empty string' };
  }
  if (!isNonEmptyString(record.task)) {
    return { ok: false, code: 'INVALID_REQUEST', message: 'task must be a non-empty string' };
  }
  if (!isNonEmptyString(record.capability)) {
    return { ok: false, code: 'INVALID_REQUEST', message: 'capability must be a non-empty string' };
  }
  const request: RouteRequest = {
    requestId: record.requestId,
    task: record.task,
    capability: record.capability,
  };
  if (record.contextTokens !== undefined) {
    if (
      typeof record.contextTokens !== 'number' ||
      !Number.isFinite(record.contextTokens) ||
      record.contextTokens < 0
    ) {
      return {
        ok: false,
        code: 'INVALID_REQUEST',
        message: 'contextTokens must be a non-negative number',
      };
    }
    request.contextTokens = record.contextTokens;
  }
  return request;
}

function isGatewayError<T>(value: T | GatewayError): value is GatewayError {
  return (
    value != null &&
    typeof value === 'object' &&
    (value as { ok?: unknown }).ok === false &&
    typeof (value as { code?: unknown }).code === 'string'
  );
}

export class ModelGatewayRouter {
  private readonly registry: ProviderRegistry;
  private readonly cache = new Map<string, RouteResult>();

  constructor(registry: ProviderRegistry) {
    this.registry = registry;
  }

  getRegistry(): ProviderRegistry {
    return this.registry;
  }

  route(input: unknown): RouteResponse {
    const validated = validateRouteRequest(input);
    if (isGatewayError(validated)) {
      return validated;
    }
    const request = validated;

    const cached = this.cache.get(request.requestId);
    if (cached !== undefined) {
      return { ...cached, cached: true };
    }

    const provider = selectProvider(this.registry, request.capability, request.contextTokens);
    if (provider === undefined) {
      const tooLarge = this.registry.providers.some(
        (candidate) =>
          candidate.enabled &&
          candidate.capabilities.includes(request.capability) &&
          candidate.maxContextTokens !== undefined &&
          request.contextTokens !== undefined &&
          candidate.maxContextTokens < request.contextTokens,
      );
      if (tooLarge) {
        return {
          ok: false,
          code: 'CONTEXT_TOO_LARGE',
          message: `no provider for capability "${request.capability}" supports ${String(
            request.contextTokens,
          )} context tokens`,
        };
      }
      return {
        ok: false,
        code: 'NO_PROVIDER',
        message: `no enabled provider serves capability "${request.capability}"`,
      };
    }

    const result: RouteResult = {
      ok: true,
      requestId: request.requestId,
      providerId: provider.id,
      registryVersion: this.registry.version,
      cached: false,
    };
    this.cache.set(request.requestId, result);
    return result;
  }
}

export function createRouter(filePath?: string): ModelGatewayRouter {
  const resolved = filePath ?? defaultRegistryPath();
  const registry = loadRegistry(isAbsolute(resolved) ? resolved : resolved);
  return new ModelGatewayRouter(registry);
}
