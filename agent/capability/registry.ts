import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

/**
 * Capability registry for module A-CAP (domain: agent).
 *
 * A capability describes a discrete, invokable agent ability. The registry
 * loads a static catalog (ac01-14.json), validates every entry, and exposes
 * lookup / listing helpers. All inputs are validated and failures surface as
 * typed errors carrying stable error codes.
 */

export type CapabilityRisk = 'low' | 'medium' | 'high';

export interface Capability {
  /** Stable identifier, e.g. "AC-01". */
  id: string;
  /** Human readable name. */
  name: string;
  /** Short description of what the capability does. */
  description: string;
  /** Semantic version of the capability definition. */
  version: string;
  /** Risk classification used for gating / approval. */
  risk: CapabilityRisk;
  /** Whether the capability is enabled by default. */
  enabledByDefault: boolean;
  /** Free-form tags for discovery. */
  tags: string[];
}

export interface CapabilityCatalog {
  /** Catalog schema version. */
  schemaVersion: string;
  /** All capability definitions. */
  capabilities: Capability[];
}

export type RegistryErrorCode =
  | 'E_INVALID_INPUT'
  | 'E_CATALOG_INVALID'
  | 'E_CAPABILITY_NOT_FOUND'
  | 'E_DUPLICATE_CAPABILITY';

export class RegistryError extends Error {
  public readonly code: RegistryErrorCode;

  constructor(code: RegistryErrorCode, message: string) {
    super(message);
    this.name = 'RegistryError';
    this.code = code;
  }
}

const CAPABILITY_ID_PATTERN = /^AC-\d{2}$/;
const SEMVER_PATTERN = /^\d+\.\d+\.\d+$/;
const RISK_VALUES: readonly CapabilityRisk[] = ['low', 'medium', 'high'];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new RegistryError(
      'E_CATALOG_INVALID',
      `field "${field}" must be a non-empty string`,
    );
  }
  return value;
}

function parseCapability(raw: unknown, index: number): Capability {
  if (!isRecord(raw)) {
    throw new RegistryError(
      'E_CATALOG_INVALID',
      `capability at index ${index} must be an object`,
    );
  }

  const id = assertNonEmptyString(raw.id, `capabilities[${index}].id`);
  if (!CAPABILITY_ID_PATTERN.test(id)) {
    throw new RegistryError(
      'E_CATALOG_INVALID',
      `capability id "${id}" must match AC-NN`,
    );
  }

  const name = assertNonEmptyString(raw.name, `capabilities[${index}].name`);
  const description = assertNonEmptyString(
    raw.description,
    `capabilities[${index}].description`,
  );
  const version = assertNonEmptyString(
    raw.version,
    `capabilities[${index}].version`,
  );
  if (!SEMVER_PATTERN.test(version)) {
    throw new RegistryError(
      'E_CATALOG_INVALID',
      `capability "${id}" version "${version}" must be semver`,
    );
  }

  const risk = raw.risk;
  if (typeof risk !== 'string' || !RISK_VALUES.includes(risk as CapabilityRisk)) {
    throw new RegistryError(
      'E_CATALOG_INVALID',
      `capability "${id}" risk must be one of ${RISK_VALUES.join(', ')}`,
    );
  }

  if (typeof raw.enabledByDefault !== 'boolean') {
    throw new RegistryError(
      'E_CATALOG_INVALID',
      `capability "${id}" enabledByDefault must be boolean`,
    );
  }

  if (!Array.isArray(raw.tags) || raw.tags.some((t) => typeof t !== 'string')) {
    throw new RegistryError(
      'E_CATALOG_INVALID',
      `capability "${id}" tags must be a string array`,
    );
  }

  return {
    id,
    name,
    description,
    version,
    risk: risk as CapabilityRisk,
    enabledByDefault: raw.enabledByDefault,
    tags: [...(raw.tags as string[])],
  };
}

export function parseCatalog(raw: unknown): CapabilityCatalog {
  if (!isRecord(raw)) {
    throw new RegistryError('E_CATALOG_INVALID', 'catalog must be an object');
  }
  const schemaVersion = assertNonEmptyString(raw.schemaVersion, 'schemaVersion');
  if (!Array.isArray(raw.capabilities)) {
    throw new RegistryError(
      'E_CATALOG_INVALID',
      'capabilities must be an array',
    );
  }

  const seen = new Set<string>();
  const capabilities: Capability[] = [];
  raw.capabilities.forEach((entry, index) => {
    const capability = parseCapability(entry, index);
    if (seen.has(capability.id)) {
      throw new RegistryError(
        'E_DUPLICATE_CAPABILITY',
        `duplicate capability id "${capability.id}"`,
      );
    }
    seen.add(capability.id);
    capabilities.push(capability);
  });

  return { schemaVersion, capabilities };
}

export class CapabilityRegistry {
  private readonly byId: Map<string, Capability>;
  private readonly catalog: CapabilityCatalog;

  constructor(catalog: CapabilityCatalog) {
    this.catalog = catalog;
    this.byId = new Map();
    for (const capability of catalog.capabilities) {
      if (this.byId.has(capability.id)) {
        throw new RegistryError(
          'E_DUPLICATE_CAPABILITY',
          `duplicate capability id "${capability.id}"`,
        );
      }
      this.byId.set(capability.id, capability);
    }
  }

  static fromJSON(raw: unknown): CapabilityRegistry {
    return new CapabilityRegistry(parseCatalog(raw));
  }

  get schemaVersion(): string {
    return this.catalog.schemaVersion;
  }

  size(): number {
    return this.byId.size;
  }

  list(): Capability[] {
    return [...this.byId.values()];
  }

  get(id: string): Capability {
    if (typeof id !== 'string' || id.trim().length === 0) {
      throw new RegistryError('E_INVALID_INPUT', 'capability id is required');
    }
    const capability = this.byId.get(id);
    if (!capability) {
      throw new RegistryError(
        'E_CAPABILITY_NOT_FOUND',
        `capability "${id}" not found`,
      );
    }
    return capability;
  }

  has(id: string): boolean {
    if (typeof id !== 'string' || id.trim().length === 0) {
      throw new RegistryError('E_INVALID_INPUT', 'capability id is required');
    }
    return this.byId.has(id);
  }

  listByRisk(risk: CapabilityRisk): Capability[] {
    if (!RISK_VALUES.includes(risk)) {
      throw new RegistryError(
        'E_INVALID_INPUT',
        `risk must be one of ${RISK_VALUES.join(', ')}`,
      );
    }
    return this.list().filter((c) => c.risk === risk);
  }

  listByTag(tag: string): Capability[] {
    if (typeof tag !== 'string' || tag.trim().length === 0) {
      throw new RegistryError('E_INVALID_INPUT', 'tag is required');
    }
    return this.list().filter((c) => c.tags.includes(tag));
  }
}

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_CATALOG_PATH = resolve(HERE, 'ac01-14.json');

let defaultRegistry: CapabilityRegistry | undefined;

export function loadRegistryFromFile(
  path: string = DEFAULT_CATALOG_PATH,
): CapabilityRegistry {
  if (typeof path !== 'string' || path.trim().length === 0) {
    throw new RegistryError('E_INVALID_INPUT', 'catalog path is required');
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8')) as unknown;
  } catch (err) {
    throw new RegistryError(
      'E_CATALOG_INVALID',
      `failed to read catalog at ${path}: ${(err as Error).message}`,
    );
  }
  return CapabilityRegistry.fromJSON(raw);
}

export function getDefaultRegistry(): CapabilityRegistry {
  if (!defaultRegistry) {
    defaultRegistry = loadRegistryFromFile();
  }
  return defaultRegistry;
}
