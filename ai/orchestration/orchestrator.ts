import { randomUUID } from 'node:crypto';

/**
 * T-I3-orchestration
 *
 * Orchestrates the knowledge-QA chain:
 *   request -> validate -> retrieve (T-I2) -> compose answer -> response
 *
 * The retriever is injected (see T-I2-retrieval: retrieve(query, scope) -> Citation[]).
 * The tool whitelist is the single source of truth (tool_whitelist.json).
 */

export interface Citation {
  readonly docId: string;
  readonly title: string;
  readonly snippet: string;
  readonly score: number;
}

export type RetrieveScope = 'knowledge' | 'master' | 'all';

export interface RetrieveFn {
  (query: string, scope: RetrieveScope): Promise<Citation[]>;
}

export interface OrchestrationRequest {
  readonly schemaVersion: string;
  readonly idempotencyKey: string;
  readonly query: string;
  readonly scope?: RetrieveScope;
  readonly topK?: number;
  readonly tool?: string;
}

export interface OrchestrationResponse {
  readonly receiptId: string;
  readonly schemaVersion: string;
  readonly answer: string;
  readonly citations: Citation[];
  readonly idempotentReplay: boolean;
}

export type OrchestrationErrorCode =
  | 'INVALID_ARGUMENT'
  | 'UNSUPPORTED_SCHEMA_VERSION'
  | 'TOOL_NOT_ALLOWED'
  | 'RETRIEVAL_FAILED';

export class OrchestrationError extends Error {
  readonly code: OrchestrationErrorCode;
  readonly status: number;

  constructor(code: OrchestrationErrorCode, message: string, status = 400) {
    super(message);
    this.name = 'OrchestrationError';
    this.code = code;
    this.status = status;
  }
}

export interface OrchestratorDeps {
  readonly retrieve: RetrieveFn;
  readonly toolWhitelist: readonly string[];
  readonly supportedSchemaVersions?: readonly string[];
  readonly newId?: () => string;
}

export interface Orchestrator {
  handle(request: OrchestrationRequest): Promise<OrchestrationResponse>;
}

const DEFAULT_SCHEMA_VERSION = '1.0.0';
const DEFAULT_TOP_K = 5;
const MAX_TOP_K = 20;
const MAX_QUERY_LENGTH = 2000;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function validateRequest(
  request: OrchestrationRequest,
  supportedVersions: readonly string[],
  whitelist: readonly string[],
): { query: string; scope: RetrieveScope; topK: number } {
  if (request == null || typeof request !== 'object') {
    throw new OrchestrationError('INVALID_ARGUMENT', 'request body must be an object');
  }
  if (!isNonEmptyString(request.schemaVersion)) {
    throw new OrchestrationError('INVALID_ARGUMENT', 'schemaVersion is required');
  }
  if (!supportedVersions.includes(request.schemaVersion)) {
    throw new OrchestrationError(
      'UNSUPPORTED_SCHEMA_VERSION',
      `unsupported schemaVersion: ${request.schemaVersion}`,
    );
  }
  if (!isNonEmptyString(request.idempotencyKey)) {
    throw new OrchestrationError('INVALID_ARGUMENT', 'idempotencyKey is required');
  }
  if (!isNonEmptyString(request.query)) {
    throw new OrchestrationError('INVALID_ARGUMENT', 'query is required');
  }
  const query = request.query.trim();
  if (query.length > MAX_QUERY_LENGTH) {
    throw new OrchestrationError(
      'INVALID_ARGUMENT',
      `query exceeds max length ${MAX_QUERY_LENGTH}`,
    );
  }

  const scope: RetrieveScope = request.scope ?? 'knowledge';
  if (scope !== 'knowledge' && scope !== 'master' && scope !== 'all') {
    throw new OrchestrationError('INVALID_ARGUMENT', `invalid scope: ${String(scope)}`);
  }

  const topK = request.topK ?? DEFAULT_TOP_K;
  if (typeof topK !== 'number' || !Number.isInteger(topK) || topK < 1 || topK > MAX_TOP_K) {
    throw new OrchestrationError(
      'INVALID_ARGUMENT',
      `topK must be an integer in [1, ${MAX_TOP_K}]`,
    );
  }

  if (request.tool != null) {
    if (!isNonEmptyString(request.tool)) {
      throw new OrchestrationError('INVALID_ARGUMENT', 'tool must be a non-empty string');
    }
    if (!whitelist.includes(request.tool)) {
      throw new OrchestrationError('TOOL_NOT_ALLOWED', `tool not allowed: ${request.tool}`);
    }
  }

  return { query, scope, topK };
}

function composeAnswer(query: string, citations: readonly Citation[]): string {
  if (citations.length === 0) {
    return `No knowledge found for: ${query}`;
  }
  const top = citations[0];
  const rest = citations.length - 1;
  const suffix = rest > 0 ? ` (plus ${rest} more source${rest > 1 ? 's' : ''})` : '';
  return `Based on "${top.title}": ${top.snippet}${suffix}`;
}

export function createOrchestrator(deps: OrchestratorDeps): Orchestrator {
  if (deps == null || typeof deps !== 'object') {
    throw new OrchestrationError('INVALID_ARGUMENT', 'deps are required');
  }
  if (typeof deps.retrieve !== 'function') {
    throw new OrchestrationError('INVALID_ARGUMENT', 'deps.retrieve must be a function');
  }
  if (!Array.isArray(deps.toolWhitelist)) {
    throw new OrchestrationError('INVALID_ARGUMENT', 'deps.toolWhitelist must be an array');
  }

  const supportedVersions: readonly string[] =
    deps.supportedSchemaVersions ?? [DEFAULT_SCHEMA_VERSION];
  const whitelist: readonly string[] = deps.toolWhitelist;
  const newId: () => string = deps.newId ?? randomUUID;

  // Idempotency store: idempotencyKey -> completed response.
  const receipts = new Map<string, OrchestrationResponse>();

  return {
    async handle(request: OrchestrationRequest): Promise<OrchestrationResponse> {
      const { query, scope, topK } = validateRequest(request, supportedVersions, whitelist);

      const existing = receipts.get(request.idempotencyKey);
      if (existing !== undefined) {
        return { ...existing, idempotentReplay: true };
      }

      let retrieved: Citation[];
      try {
        retrieved = await deps.retrieve(query, scope);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        throw new OrchestrationError('RETRIEVAL_FAILED', `retrieval failed: ${message}`, 502);
      }
      if (!Array.isArray(retrieved)) {
        throw new OrchestrationError('RETRIEVAL_FAILED', 'retriever returned non-array', 502);
      }

      const citations = retrieved.slice(0, topK);
      const response: OrchestrationResponse = {
        receiptId: newId(),
        schemaVersion: request.schemaVersion,
        answer: composeAnswer(query, citations),
        citations,
        idempotentReplay: false,
      };

      receipts.set(request.idempotencyKey, response);
      return response;
    },
  };
}
