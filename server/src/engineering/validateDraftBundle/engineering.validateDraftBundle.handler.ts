import { createHash } from 'node:crypto';

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'BUNDLE_NOT_FOUND'
  | 'SCHEMA_MISMATCH'
  | 'DUPLICATE_SUBMISSION'
  | 'INTERNAL_ERROR';

export interface DraftBundleFile {
  path: string;
  content: string;
  sha256?: string;
}

export interface ValidateDraftBundleRequest {
  bundleId: string;
  projectId: string;
  files: DraftBundleFile[];
  expectedSchemaVersion?: string;
  idempotencyKey?: string;
}

export interface ValidationIssue {
  path: string;
  code: string;
  message: string;
}

export interface ValidateDraftBundleResponse {
  bundleId: string;
  valid: boolean;
  fileCount: number;
  issues: ValidationIssue[];
  digest: string;
  idempotentReplay: boolean;
}

export interface HandlerResult<T> {
  ok: boolean;
  code?: ErrorCode;
  message?: string;
  data?: T;
}

const SUPPORTED_SCHEMA_VERSION = '1.0.0';
const MAX_FILES = 500;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const PATH_PATTERN = /^(?!\/)(?!.*\.\.)(?!.*\\)[A-Za-z0-9._\-/]+$/;

export interface DraftBundleRepo {
  findByIdempotencyKey(key: string): ValidateDraftBundleResponse | undefined;
  saveIdempotencyKey(key: string, response: ValidateDraftBundleResponse): void;
}

export class InMemoryDraftBundleRepo implements DraftBundleRepo {
  private readonly store = new Map<string, ValidateDraftBundleResponse>();

  findByIdempotencyKey(key: string): ValidateDraftBundleResponse | undefined {
    return this.store.get(key);
  }

  saveIdempotencyKey(key: string, response: ValidateDraftBundleResponse): void {
    this.store.set(key, response);
  }
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

function validateRequest(input: unknown): HandlerResult<ValidateDraftBundleRequest> {
  if (typeof input !== 'object' || input === null) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'request body must be an object' };
  }
  const raw = input as Record<string, unknown>;
  if (!isNonEmptyString(raw.bundleId)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'bundleId is required' };
  }
  if (!isNonEmptyString(raw.projectId)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'projectId is required' };
  }
  if (!Array.isArray(raw.files)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'files must be an array' };
  }
  if (raw.files.length === 0) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'files must not be empty' };
  }
  if (raw.files.length > MAX_FILES) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: `files exceeds max ${MAX_FILES}` };
  }
  const files: DraftBundleFile[] = [];
  for (let i = 0; i < raw.files.length; i += 1) {
    const item = raw.files[i];
    if (typeof item !== 'object' || item === null) {
      return { ok: false, code: 'INVALID_ARGUMENT', message: `files[${i}] must be an object` };
    }
    const f = item as Record<string, unknown>;
    if (!isNonEmptyString(f.path)) {
      return { ok: false, code: 'INVALID_ARGUMENT', message: `files[${i}].path is required` };
    }
    if (!PATH_PATTERN.test(f.path)) {
      return { ok: false, code: 'INVALID_ARGUMENT', message: `files[${i}].path is invalid` };
    }
    if (typeof f.content !== 'string') {
      return { ok: false, code: 'INVALID_ARGUMENT', message: `files[${i}].content must be a string` };
    }
    if (Buffer.byteLength(f.content, 'utf8') > MAX_FILE_BYTES) {
      return { ok: false, code: 'INVALID_ARGUMENT', message: `files[${i}].content too large` };
    }
    if (f.sha256 !== undefined && !isNonEmptyString(f.sha256)) {
      return { ok: false, code: 'INVALID_ARGUMENT', message: `files[${i}].sha256 is invalid` };
    }
    files.push({
      path: f.path,
      content: f.content,
      sha256: typeof f.sha256 === 'string' ? f.sha256 : undefined,
    });
  }
  if (raw.expectedSchemaVersion !== undefined && !isNonEmptyString(raw.expectedSchemaVersion)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'expectedSchemaVersion is invalid' };
  }
  if (raw.idempotencyKey !== undefined && !isNonEmptyString(raw.idempotencyKey)) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'idempotencyKey is invalid' };
  }
  return {
    ok: true,
    data: {
      bundleId: raw.bundleId,
      projectId: raw.projectId,
      files,
      expectedSchemaVersion:
        typeof raw.expectedSchemaVersion === 'string' ? raw.expectedSchemaVersion : undefined,
      idempotencyKey: typeof raw.idempotencyKey === 'string' ? raw.idempotencyKey : undefined,
    },
  };
}

function validateBundle(req: ValidateDraftBundleRequest): HandlerResult<ValidateDraftBundleResponse> {
  if (
    req.expectedSchemaVersion !== undefined &&
    req.expectedSchemaVersion !== SUPPORTED_SCHEMA_VERSION
  ) {
    return {
      ok: false,
      code: 'SCHEMA_MISMATCH',
      message: `unsupported schema version: ${req.expectedSchemaVersion}`,
    };
  }

  const issues: ValidationIssue[] = [];
  const seen = new Set<string>();
  const digestParts: string[] = [];

  for (const file of req.files) {
    if (seen.has(file.path)) {
      issues.push({
        path: file.path,
        code: 'DUPLICATE_PATH',
        message: 'duplicate file path in bundle',
      });
      continue;
    }
    seen.add(file.path);

    const actual = sha256Hex(file.content);
    if (file.sha256 !== undefined && file.sha256.toLowerCase() !== actual) {
      issues.push({
        path: file.path,
        code: 'CHECKSUM_MISMATCH',
        message: 'declared sha256 does not match content',
      });
    }
    if (file.content.trim().length === 0) {
      issues.push({
        path: file.path,
        code: 'EMPTY_CONTENT',
        message: 'file content is empty',
      });
    }
    digestParts.push(`${file.path}:${actual}`);
  }

  digestParts.sort();
  const digest = sha256Hex(digestParts.join('\n'));

  const response: ValidateDraftBundleResponse = {
    bundleId: req.bundleId,
    valid: issues.length === 0,
    fileCount: req.files.length,
    issues,
    digest,
    idempotentReplay: false,
  };
  return { ok: true, data: response };
}

export function createValidateDraftBundleHandler(repo: DraftBundleRepo) {
  return function handle(input: unknown): HandlerResult<ValidateDraftBundleResponse> {
    const parsed = validateRequest(input);
    if (!parsed.ok || parsed.data === undefined) {
      // HandlerResult 是宽松接口（data?: T），直接 return parsed 会把 Request 泛型带进
      // 声明为 Response 的返回值；失败分支只需保留 code/message。
      return { ok: false, code: parsed.code, message: parsed.message };
    }
    const req = parsed.data;

    if (req.idempotencyKey !== undefined) {
      const existing = repo.findByIdempotencyKey(req.idempotencyKey);
      if (existing !== undefined) {
        return { ok: true, data: { ...existing, idempotentReplay: true } };
      }
    }

    const result = validateBundle(req);
    if (!result.ok || result.data === undefined) {
      return result;
    }

    if (req.idempotencyKey !== undefined) {
      repo.saveIdempotencyKey(req.idempotencyKey, result.data);
    }
    return result;
  };
}

export const validateDraftBundleHandler = createValidateDraftBundleHandler(
  new InMemoryDraftBundleRepo(),
);
