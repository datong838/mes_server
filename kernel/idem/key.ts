/**
 * Idempotency key derivation for the kernel object model.
 *
 * Keys are deterministic, stable strings derived from a namespace plus the
 * identifying parts of an operation. They are used by the reconcile layer to
 * detect duplicate submissions and to correlate ledger entries.
 */

export interface IdempotencyKeyParts {
  /** Logical namespace, e.g. "object.create" or "ledger.append". */
  readonly namespace: string;
  /** Stable identifier of the actor / tenant issuing the operation. */
  readonly scope: string;
  /** Operation-specific identifying components, order matters. */
  readonly parts: ReadonlyArray<string | number>;
}

export class IdempotencyKeyError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'IdempotencyKeyError';
    this.code = code;
  }
}

export function isIdempotencyKeyError<T>(v: T | IdempotencyKeyError): v is IdempotencyKeyError {
  return v instanceof IdempotencyKeyError;
}

function assertNonEmpty(value: unknown, field: string): string {
  if (typeof value !== 'string') {
    throw new IdempotencyKeyError('IDEM_KEY_INVALID', `field "${field}" must be a string`);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new IdempotencyKeyError('IDEM_KEY_INVALID', `field "${field}" must not be empty`);
  }
  return trimmed;
}

function normalizePart(part: string | number): string {
  if (typeof part === 'number') {
    if (!Number.isFinite(part)) {
      throw new IdempotencyKeyError('IDEM_KEY_INVALID', 'numeric key part must be finite');
    }
    return String(part);
  }
  const trimmed = part.trim();
  if (trimmed.length === 0) {
    throw new IdempotencyKeyError('IDEM_KEY_INVALID', 'key part must not be empty');
  }
  return trimmed;
}

/**
 * Build a canonical idempotency key.
 *
 * Format: `<namespace>:<scope>:<part0>|<part1>|...`
 * Parts are escaped so that the separator characters cannot collide.
 */
export function buildIdempotencyKey(parts: IdempotencyKeyParts): string {
  if (parts == null || typeof parts !== 'object') {
    throw new IdempotencyKeyError('IDEM_KEY_INVALID', 'key parts must be an object');
  }
  const namespace = assertNonEmpty(parts.namespace, 'namespace');
  const scope = assertNonEmpty(parts.scope, 'scope');
  if (!Array.isArray(parts.parts)) {
    throw new IdempotencyKeyError('IDEM_KEY_INVALID', 'parts must be an array');
  }
  const encoded = parts.parts.map((p) => escapePart(normalizePart(p)));
  return `${escapePart(namespace)}:${escapePart(scope)}:${encoded.join('|')}`;
}

function escapePart(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/:/g, '\\:').replace(/\|/g, '\\|');
}

/**
 * Parse a key produced by {@link buildIdempotencyKey} back into its parts.
 * Throws {@link IdempotencyKeyError} when the key is malformed.
 */
export function parseIdempotencyKey(key: string): IdempotencyKeyParts {
  if (typeof key !== 'string' || key.length === 0) {
    throw new IdempotencyKeyError('IDEM_KEY_INVALID', 'key must be a non-empty string');
  }
  const segments = splitUnescaped(key, ':');
  if (segments.length < 3) {
    throw new IdempotencyKeyError('IDEM_KEY_INVALID', 'key must have namespace, scope and parts');
  }
  const namespace = unescapePart(segments[0] ?? '');
  const scope = unescapePart(segments[1] ?? '');
  const rawParts = segments.slice(2).join(':');
  const parts = rawParts.length === 0 ? [] : splitUnescaped(rawParts, '|').map(unescapePart);
  return { namespace, scope, parts };
}

function splitUnescaped(input: string, sep: string): string[] {
  const out: string[] = [];
  let current = '';
  let escaped = false;
  for (const ch of input) {
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      current += ch;
      escaped = true;
      continue;
    }
    if (ch === sep) {
      out.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  out.push(current);
  return out;
}

function unescapePart(value: string): string {
  let out = '';
  let escaped = false;
  for (const ch of value) {
    if (escaped) {
      out += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      continue;
    }
    out += ch;
  }
  if (escaped) {
    throw new IdempotencyKeyError('IDEM_KEY_INVALID', 'dangling escape in key');
  }
  return out;
}
