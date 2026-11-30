import { randomUUID } from 'node:crypto';

export type ImprovementCategory = 'quality' | 'safety' | 'efficiency' | 'cost' | 'other';

export interface ImprovementRegisterRequest {
  title: string;
  description: string;
  category: ImprovementCategory;
  proposerId: string;
  departmentId: string;
  expectedBenefit?: string;
  idempotencyKey: string;
}

export interface ImprovementRegisterResponse {
  improvementId: string;
  status: 'registered';
  createdAt: string;
  idempotentReplay: boolean;
}

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'MISSING_FIELD'
  | 'FIELD_TOO_LONG'
  | 'INVALID_CATEGORY'
  | 'DUPLICATE_SUBMISSION'
  | 'INTERNAL_ERROR';

export interface HandlerError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type HandlerResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: HandlerError };

export interface ImprovementRecord {
  improvementId: string;
  title: string;
  description: string;
  category: ImprovementCategory;
  proposerId: string;
  departmentId: string;
  expectedBenefit: string | null;
  status: 'registered';
  createdAt: string;
  idempotencyKey: string;
}

export interface ImprovementRepo {
  findByIdempotencyKey(key: string): Promise<ImprovementRecord | null>;
  insert(record: ImprovementRecord): Promise<void>;
}

export class InMemoryImprovementRepo implements ImprovementRepo {
  private readonly byIdempotencyKey = new Map<string, ImprovementRecord>();

  async findByIdempotencyKey(key: string): Promise<ImprovementRecord | null> {
    return this.byIdempotencyKey.get(key) ?? null;
  }

  async insert(record: ImprovementRecord): Promise<void> {
    if (this.byIdempotencyKey.has(record.idempotencyKey)) {
      throw new Error('DUPLICATE_KEY');
    }
    this.byIdempotencyKey.set(record.idempotencyKey, record);
  }
}

const CATEGORIES: readonly ImprovementCategory[] = [
  'quality',
  'safety',
  'efficiency',
  'cost',
  'other',
];

const MAX_TITLE = 200;
const MAX_DESCRIPTION = 5000;
const MAX_BENEFIT = 1000;
const MAX_ID = 128;
const MAX_IDEMPOTENCY_KEY = 128;

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function fail(code: ErrorCode, message: string, details?: Record<string, unknown>): HandlerResult<never> {
  return { ok: false, error: details ? { code, message, details } : { code, message } };
}

function validate(input: unknown): HandlerResult<ImprovementRegisterRequest> {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return fail('INVALID_ARGUMENT', 'request body must be an object');
  }
  const raw = input as Record<string, unknown>;

  const required: Array<keyof ImprovementRegisterRequest> = [
    'title',
    'description',
    'category',
    'proposerId',
    'departmentId',
    'idempotencyKey',
  ];
  for (const field of required) {
    if (!isNonEmptyString(raw[field])) {
      return fail('MISSING_FIELD', `field '${field}' is required and must be a non-empty string`, {
        field,
      });
    }
  }

  const title = (raw['title'] as string).trim();
  const description = (raw['description'] as string).trim();
  const category = raw['category'] as string;
  const proposerId = (raw['proposerId'] as string).trim();
  const departmentId = (raw['departmentId'] as string).trim();
  const idempotencyKey = (raw['idempotencyKey'] as string).trim();

  if (title.length > MAX_TITLE) {
    return fail('FIELD_TOO_LONG', `field 'title' exceeds ${MAX_TITLE} chars`, { field: 'title' });
  }
  if (description.length > MAX_DESCRIPTION) {
    return fail('FIELD_TOO_LONG', `field 'description' exceeds ${MAX_DESCRIPTION} chars`, {
      field: 'description',
    });
  }
  if (proposerId.length > MAX_ID) {
    return fail('FIELD_TOO_LONG', `field 'proposerId' exceeds ${MAX_ID} chars`, {
      field: 'proposerId',
    });
  }
  if (departmentId.length > MAX_ID) {
    return fail('FIELD_TOO_LONG', `field 'departmentId' exceeds ${MAX_ID} chars`, {
      field: 'departmentId',
    });
  }
  if (idempotencyKey.length > MAX_IDEMPOTENCY_KEY) {
    return fail('FIELD_TOO_LONG', `field 'idempotencyKey' exceeds ${MAX_IDEMPOTENCY_KEY} chars`, {
      field: 'idempotencyKey',
    });
  }

  if (!CATEGORIES.includes(category as ImprovementCategory)) {
    return fail('INVALID_CATEGORY', `field 'category' must be one of ${CATEGORIES.join(', ')}`, {
      field: 'category',
      allowed: CATEGORIES,
    });
  }

  let expectedBenefit: string | undefined;
  if (raw['expectedBenefit'] !== undefined && raw['expectedBenefit'] !== null) {
    if (typeof raw['expectedBenefit'] !== 'string') {
      return fail('INVALID_ARGUMENT', "field 'expectedBenefit' must be a string", {
        field: 'expectedBenefit',
      });
    }
    const trimmed = raw['expectedBenefit'].trim();
    if (trimmed.length > MAX_BENEFIT) {
      return fail('FIELD_TOO_LONG', `field 'expectedBenefit' exceeds ${MAX_BENEFIT} chars`, {
        field: 'expectedBenefit',
      });
    }
    if (trimmed.length > 0) {
      expectedBenefit = trimmed;
    }
  }

  const result: ImprovementRegisterRequest = {
    title,
    description,
    category: category as ImprovementCategory,
    proposerId,
    departmentId,
    idempotencyKey,
  };
  if (expectedBenefit !== undefined) {
    result.expectedBenefit = expectedBenefit;
  }
  return { ok: true, value: result };
}

export interface RegisterDeps {
  repo: ImprovementRepo;
  now?: () => Date;
  newId?: () => string;
}

export async function registerImprovement(
  input: unknown,
  deps: RegisterDeps,
): Promise<HandlerResult<ImprovementRegisterResponse>> {
  const validated = validate(input);
  if (!validated.ok) {
    return validated;
  }
  const req = validated.value;
  const now = deps.now ?? (() => new Date());
  const newId = deps.newId ?? (() => randomUUID());

  try {
    const existing = await deps.repo.findByIdempotencyKey(req.idempotencyKey);
    if (existing) {
      return {
        ok: true,
        value: {
          improvementId: existing.improvementId,
          status: 'registered',
          createdAt: existing.createdAt,
          idempotentReplay: true,
        },
      };
    }

    const createdAt = now().toISOString();
    const record: ImprovementRecord = {
      improvementId: newId(),
      title: req.title,
      description: req.description,
      category: req.category,
      proposerId: req.proposerId,
      departmentId: req.departmentId,
      expectedBenefit: req.expectedBenefit ?? null,
      status: 'registered',
      createdAt,
      idempotencyKey: req.idempotencyKey,
    };

    try {
      await deps.repo.insert(record);
    } catch (err) {
      if (err instanceof Error && err.message === 'DUPLICATE_KEY') {
        const raced = await deps.repo.findByIdempotencyKey(req.idempotencyKey);
        if (raced) {
          return {
            ok: true,
            value: {
              improvementId: raced.improvementId,
              status: 'registered',
              createdAt: raced.createdAt,
              idempotentReplay: true,
            },
          };
        }
        return fail('DUPLICATE_SUBMISSION', 'duplicate submission detected', {
          idempotencyKey: req.idempotencyKey,
        });
      }
      throw err;
    }

    return {
      ok: true,
      value: {
        improvementId: record.improvementId,
        status: 'registered',
        createdAt: record.createdAt,
        idempotentReplay: false,
      },
    };
  } catch (err) {
    return fail('INTERNAL_ERROR', 'failed to register improvement', {
      reason: err instanceof Error ? err.message : String(err),
    });
  }
}

export const improvementRegisterHandler = registerImprovement;
