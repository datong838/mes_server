import { randomUUID } from 'node:crypto';

export type ConditionOperator =
  | 'eq'
  | 'neq'
  | 'gt'
  | 'gte'
  | 'lt'
  | 'lte'
  | 'in'
  | 'not_in'
  | 'contains'
  | 'exists';

export interface ConditionRule {
  field: string;
  operator: ConditionOperator;
  value?: unknown;
}

export interface EvaluateConditionRequest {
  rules: ConditionRule[];
  context: Record<string, unknown>;
  matchMode?: 'all' | 'any';
  requestId?: string;
}

export interface RuleEvaluationResult {
  field: string;
  operator: ConditionOperator;
  matched: boolean;
  reason?: string;
}

export interface EvaluateConditionResponse {
  evaluationId: string;
  matched: boolean;
  matchMode: 'all' | 'any';
  results: RuleEvaluationResult[];
}

export type HandlerErrorCode =
  | 'INVALID_ARGUMENT'
  | 'MISSING_FIELD'
  | 'UNSUPPORTED_OPERATOR'
  | 'DUPLICATE_REQUEST';

export interface HandlerError {
  code: HandlerErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: HandlerError };

export interface EvaluateConditionDeps {
  newId?: () => string;
  now?: () => number;
}

export interface EvaluateConditionRepo {
  findEvaluationById(id: string): Promise<EvaluateConditionResponse | undefined>;
  saveEvaluation(id: string, response: EvaluateConditionResponse): Promise<void>;
}

export function isHandlerError<T>(v: T | HandlerError): v is HandlerError {
  if (v == null || typeof v !== 'object') {
    return false;
  }
  const candidate = v as { code?: unknown; message?: unknown };
  return typeof candidate.code === 'string' && typeof candidate.message === 'string';
}

const SUPPORTED_OPERATORS: ReadonlySet<ConditionOperator> = new Set<ConditionOperator>([
  'eq',
  'neq',
  'gt',
  'gte',
  'lt',
  'lte',
  'in',
  'not_in',
  'contains',
  'exists',
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

function isConditionOperator(value: unknown): value is ConditionOperator {
  return typeof value === 'string' && SUPPORTED_OPERATORS.has(value as ConditionOperator);
}

function compareValues(left: unknown, right: unknown): number | undefined {
  if (typeof left === 'number' && typeof right === 'number') {
    return left - right;
  }
  if (typeof left === 'string' && typeof right === 'string') {
    return left < right ? -1 : left > right ? 1 : 0;
  }
  return undefined;
}

function evaluateRule(rule: ConditionRule, context: Record<string, unknown>): RuleEvaluationResult {
  const actual = context[rule.field];
  const operator = rule.operator;

  if (operator === 'exists') {
    const matched = actual !== undefined && actual !== null;
    return { field: rule.field, operator, matched };
  }

  if (actual === undefined || actual === null) {
    return { field: rule.field, operator, matched: false, reason: 'FIELD_MISSING' };
  }

  switch (operator) {
    case 'eq':
      return { field: rule.field, operator, matched: actual === rule.value };
    case 'neq':
      return { field: rule.field, operator, matched: actual !== rule.value };
    case 'gt':
    case 'gte':
    case 'lt':
    case 'lte': {
      const cmp = compareValues(actual, rule.value);
      if (cmp === undefined) {
        return { field: rule.field, operator, matched: false, reason: 'INCOMPARABLE' };
      }
      const matched =
        operator === 'gt'
          ? cmp > 0
          : operator === 'gte'
            ? cmp >= 0
            : operator === 'lt'
              ? cmp < 0
              : cmp <= 0;
      return { field: rule.field, operator, matched };
    }
    case 'in':
    case 'not_in': {
      if (!Array.isArray(rule.value)) {
        return { field: rule.field, operator, matched: false, reason: 'VALUE_NOT_ARRAY' };
      }
      const contained = rule.value.some((item) => item === actual);
      return { field: rule.field, operator, matched: operator === 'in' ? contained : !contained };
    }
    case 'contains': {
      if (typeof actual === 'string' && typeof rule.value === 'string') {
        return { field: rule.field, operator, matched: actual.includes(rule.value) };
      }
      if (Array.isArray(actual)) {
        return { field: rule.field, operator, matched: actual.some((item) => item === rule.value) };
      }
      return { field: rule.field, operator, matched: false, reason: 'NOT_CONTAINER' };
    }
    default:
      return { field: rule.field, operator, matched: false, reason: 'UNSUPPORTED_OPERATOR' };
  }
}

function validateRequest(input: unknown): HandlerResult<EvaluateConditionRequest> {
  if (!isPlainObject(input)) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'request body must be an object' } };
  }
  const rawRules = input.rules;
  if (!Array.isArray(rawRules) || rawRules.length === 0) {
    return { ok: false, error: { code: 'MISSING_FIELD', message: 'rules must be a non-empty array' } };
  }
  const rules: ConditionRule[] = [];
  for (let i = 0; i < rawRules.length; i += 1) {
    const raw = rawRules[i];
    if (!isPlainObject(raw)) {
      return {
        ok: false,
        error: { code: 'INVALID_ARGUMENT', message: `rules[${i}] must be an object` },
      };
    }
    const field = raw.field;
    if (typeof field !== 'string' || field.length === 0) {
      return {
        ok: false,
        error: { code: 'MISSING_FIELD', message: `rules[${i}].field is required` },
      };
    }
    const operator = raw.operator;
    if (!isConditionOperator(operator)) {
      return {
        ok: false,
        error: {
          code: 'UNSUPPORTED_OPERATOR',
          message: `rules[${i}].operator is not supported`,
          details: { operator: typeof operator === 'string' ? operator : String(operator) },
        },
      };
    }
    rules.push({ field, operator, value: raw.value });
  }

  const rawContext = input.context;
  if (!isPlainObject(rawContext)) {
    return { ok: false, error: { code: 'MISSING_FIELD', message: 'context must be an object' } };
  }

  const rawMatchMode = input.matchMode;
  let matchMode: 'all' | 'any' = 'all';
  if (rawMatchMode !== undefined) {
    if (rawMatchMode !== 'all' && rawMatchMode !== 'any') {
      return {
        ok: false,
        error: { code: 'INVALID_ARGUMENT', message: "matchMode must be 'all' or 'any'" },
      };
    }
    matchMode = rawMatchMode;
  }

  const rawRequestId = input.requestId;
  if (rawRequestId !== undefined && typeof rawRequestId !== 'string') {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'requestId must be a string' } };
  }

  const request: EvaluateConditionRequest = {
    rules,
    context: rawContext,
    matchMode,
  };
  if (typeof rawRequestId === 'string') {
    request.requestId = rawRequestId;
  }
  return { ok: true, data: request };
}

export function createInMemoryEvaluateConditionRepo(): EvaluateConditionRepo {
  const store = new Map<string, EvaluateConditionResponse>();
  return {
    async findEvaluationById(id: string): Promise<EvaluateConditionResponse | undefined> {
      return store.get(id);
    },
    async saveEvaluation(id: string, response: EvaluateConditionResponse): Promise<void> {
      store.set(id, response);
    },
  };
}

export interface EvaluateConditionHandler {
  handle(input: unknown): Promise<HandlerResult<EvaluateConditionResponse>>;
}

export function createEvaluateConditionHandler(
  repo: EvaluateConditionRepo,
  deps: EvaluateConditionDeps = {},
): EvaluateConditionHandler {
  const newId: () => string = deps.newId ?? randomUUID;

  return {
    async handle(input: unknown): Promise<HandlerResult<EvaluateConditionResponse>> {
      const validated = validateRequest(input);
      if (!validated.ok) {
        return validated;
      }
      const request = validated.data;
      const matchMode: 'all' | 'any' = request.matchMode ?? 'all';

      if (request.requestId !== undefined) {
        const existing = await repo.findEvaluationById(request.requestId);
        if (existing !== undefined) {
          return { ok: false, error: { code: 'DUPLICATE_REQUEST', message: 'requestId already processed', details: { requestId: request.requestId } } };
        }
      }

      const results: RuleEvaluationResult[] = request.rules.map((rule) =>
        evaluateRule(rule, request.context),
      );
      const matched =
        matchMode === 'all'
          ? results.every((r) => r.matched)
          : results.some((r) => r.matched);

      const evaluationId = request.requestId ?? newId();
      const response: EvaluateConditionResponse = {
        evaluationId,
        matched,
        matchMode,
        results,
      };

      await repo.saveEvaluation(evaluationId, response);
      return { ok: true, data: response };
    },
  };
}

export const evaluateConditionHandler = createEvaluateConditionHandler(
  createInMemoryEvaluateConditionRepo(),
);

export async function evaluateCondition(
  input: unknown,
  repo: EvaluateConditionRepo = createInMemoryEvaluateConditionRepo(),
  deps: EvaluateConditionDeps = {},
): Promise<HandlerResult<EvaluateConditionResponse>> {
  const handler = createEvaluateConditionHandler(repo, deps);
  return handler.handle(input);
}
