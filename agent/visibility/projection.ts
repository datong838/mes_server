import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

export type PermAction = 'read' | 'write' | 'delete' | 'share' | 'export' | 'admin' | 'audit';

export interface PermActor {
  id: string;
  roles: string[];
  tenantId: string;
}

export interface PermObject {
  id: string;
  type: string;
  tenantId: string;
  ownerId?: string;
  [key: string]: unknown;
}

export interface PermDecision {
  allow: boolean;
  reason: string;
}

export type PermCheck = (
  action: PermAction,
  actor: PermActor,
  object: PermObject,
) => PermDecision;

export const VisibilityErrorCode = {
  INVALID_INPUT: 'INVALID_INPUT',
  UNKNOWN_CASE: 'UNKNOWN_CASE',
  CHECK_FAILED: 'CHECK_FAILED',
} as const;

export type VisibilityErrorCode =
  (typeof VisibilityErrorCode)[keyof typeof VisibilityErrorCode];

export class VisibilityError extends Error {
  readonly code: VisibilityErrorCode;

  constructor(code: VisibilityErrorCode, message: string) {
    super(message);
    this.name = 'VisibilityError';
    this.code = code;
  }
}

export interface FieldRule {
  /** 字段名 */
  field: string;
  /** 需要的最小动作；不满足则字段被裁剪 */
  requires: PermAction;
}

export interface VisibilityCase {
  /** 用例 id */
  id: string;
  /** 对象类型 */
  objectType: string;
  /** 投影时保留的字段（白名单） */
  visibleFields: string[];
  /** 字段级权限规则 */
  fieldRules: FieldRule[];
}

export interface CasesSnapshot {
  version: string;
  cases: VisibilityCase[];
}

const PERM_ACTIONS: readonly PermAction[] = [
  'read',
  'write',
  'delete',
  'share',
  'export',
  'admin',
  'audit',
];

function isPermAction(value: unknown): value is PermAction {
  return typeof value === 'string' && (PERM_ACTIONS as readonly string[]).includes(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseFieldRule(raw: unknown, index: number): FieldRule {
  if (!isRecord(raw)) {
    throw new VisibilityError(
      VisibilityErrorCode.INVALID_INPUT,
      `cases.json: fieldRules[${index}] must be an object`,
    );
  }
  const field = raw['field'];
  const requires = raw['requires'];
  if (typeof field !== 'string' || field.length === 0) {
    throw new VisibilityError(
      VisibilityErrorCode.INVALID_INPUT,
      `cases.json: fieldRules[${index}].field must be a non-empty string`,
    );
  }
  if (!isPermAction(requires)) {
    throw new VisibilityError(
      VisibilityErrorCode.INVALID_INPUT,
      `cases.json: fieldRules[${index}].requires must be a valid PermAction`,
    );
  }
  return { field, requires };
}

function parseVisibilityCase(raw: unknown, index: number): VisibilityCase {
  if (!isRecord(raw)) {
    throw new VisibilityError(
      VisibilityErrorCode.INVALID_INPUT,
      `cases.json: cases[${index}] must be an object`,
    );
  }
  const id = raw['id'];
  const objectType = raw['objectType'];
  const visibleFields = raw['visibleFields'];
  const fieldRules = raw['fieldRules'];
  if (typeof id !== 'string' || id.length === 0) {
    throw new VisibilityError(
      VisibilityErrorCode.INVALID_INPUT,
      `cases.json: cases[${index}].id must be a non-empty string`,
    );
  }
  if (typeof objectType !== 'string' || objectType.length === 0) {
    throw new VisibilityError(
      VisibilityErrorCode.INVALID_INPUT,
      `cases.json: cases[${index}].objectType must be a non-empty string`,
    );
  }
  if (!Array.isArray(visibleFields) || visibleFields.some((f) => typeof f !== 'string')) {
    throw new VisibilityError(
      VisibilityErrorCode.INVALID_INPUT,
      `cases.json: cases[${index}].visibleFields must be a string array`,
    );
  }
  if (!Array.isArray(fieldRules)) {
    throw new VisibilityError(
      VisibilityErrorCode.INVALID_INPUT,
      `cases.json: cases[${index}].fieldRules must be an array`,
    );
  }
  return {
    id,
    objectType,
    visibleFields: visibleFields as string[],
    fieldRules: fieldRules.map((rule, ruleIndex) => parseFieldRule(rule, ruleIndex)),
  };
}

function parseSnapshot(raw: unknown): CasesSnapshot {
  if (!isRecord(raw)) {
    throw new VisibilityError(
      VisibilityErrorCode.INVALID_INPUT,
      'cases.json: root must be an object',
    );
  }
  const version = raw['version'];
  const cases = raw['cases'];
  if (typeof version !== 'string' || version.length === 0) {
    throw new VisibilityError(
      VisibilityErrorCode.INVALID_INPUT,
      'cases.json: version must be a non-empty string',
    );
  }
  if (!Array.isArray(cases)) {
    throw new VisibilityError(
      VisibilityErrorCode.INVALID_INPUT,
      'cases.json: cases must be an array',
    );
  }
  return {
    version,
    cases: cases.map((item, index) => parseVisibilityCase(item, index)),
  };
}

let cachedSnapshot: CasesSnapshot | null = null;

export function loadCasesSnapshot(): CasesSnapshot {
  if (cachedSnapshot !== null) {
    return cachedSnapshot;
  }
  const here = dirname(fileURLToPath(import.meta.url));
  const filePath = join(here, 'cases.json');
  const text = readFileSync(filePath, 'utf8');
  const parsed: unknown = JSON.parse(text);
  const snapshot = parseSnapshot(parsed);
  cachedSnapshot = snapshot;
  return snapshot;
}

export interface ProjectInput {
  caseId: string;
  actor: PermActor;
  objects: PermObject[];
}

export interface ProjectedObject {
  id: string;
  type: string;
  fields: Record<string, unknown>;
  /** 被裁剪的字段名（便于审计/调试，不泄露值） */
  redactedFields: string[];
}

export interface ProjectResult {
  caseId: string;
  snapshotVersion: string;
  visible: ProjectedObject[];
  /** 因权限被整体隐藏的对象 id */
  hiddenObjectIds: string[];
}

function findCase(snapshot: CasesSnapshot, caseId: string): VisibilityCase {
  const found = snapshot.cases.find((c) => c.id === caseId);
  if (found === undefined) {
    throw new VisibilityError(
      VisibilityErrorCode.UNKNOWN_CASE,
      `unknown visibility case: ${caseId}`,
    );
  }
  return found;
}

function safeCheck(
  check: PermCheck,
  action: PermAction,
  actor: PermActor,
  object: PermObject,
): PermDecision {
  let decision: PermDecision;
  try {
    decision = check(action, actor, object);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new VisibilityError(
      VisibilityErrorCode.CHECK_FAILED,
      `permission check threw for action ${action}: ${message}`,
    );
  }
  if (typeof decision !== 'object' || decision === null) {
    throw new VisibilityError(
      VisibilityErrorCode.CHECK_FAILED,
      `permission check returned invalid decision for action ${action}`,
    );
  }
  return decision;
}

export function projectVisibility(input: ProjectInput, check: PermCheck): ProjectResult {
  const snapshot = loadCasesSnapshot();
  const visibilityCase = findCase(snapshot, input.caseId);

  const visible: ProjectedObject[] = [];
  const hiddenObjectIds: string[] = [];

  for (const object of input.objects) {
    const readDecision = safeCheck(check, 'read', input.actor, object);
    if (!readDecision.allow) {
      hiddenObjectIds.push(object.id);
      continue;
    }

    const fields: Record<string, unknown> = {};
    const redactedFields: string[] = [];

    for (const fieldName of visibilityCase.visibleFields) {
      const rule = visibilityCase.fieldRules.find((r) => r.field === fieldName);
      if (rule !== undefined) {
        const fieldDecision = safeCheck(check, rule.requires, input.actor, object);
        if (!fieldDecision.allow) {
          redactedFields.push(fieldName);
          continue;
        }
      }
      if (Object.prototype.hasOwnProperty.call(object, fieldName)) {
        fields[fieldName] = object[fieldName];
      }
    }

    visible.push({
      id: object.id,
      type: object.type,
      fields,
      redactedFields,
    });
  }

  return {
    caseId: visibilityCase.id,
    snapshotVersion: snapshot.version,
    visible,
    hiddenObjectIds,
  };
}

export interface VisibilityHandlerDeps {
  check: PermCheck;
}

export interface VisibilityRequest {
  caseId: unknown;
  actor: unknown;
  objects: unknown;
}

export type VisibilityResponse =
  | { ok: true; data: ProjectResult }
  | { ok: false; error: { code: VisibilityErrorCode; message: string } };

function isPermActor(value: unknown): value is PermActor {
  if (!isRecord(value)) {
    return false;
  }
  const id = value['id'];
  const roles = value['roles'];
  const tenantId = value['tenantId'];
  return (
    typeof id === 'string' &&
    id.length > 0 &&
    Array.isArray(roles) &&
    roles.every((r) => typeof r === 'string') &&
    typeof tenantId === 'string' &&
    tenantId.length > 0
  );
}

function isPermObject(value: unknown): value is PermObject {
  if (!isRecord(value)) {
    return false;
  }
  const id = value['id'];
  const type = value['type'];
  const tenantId = value['tenantId'];
  return (
    typeof id === 'string' &&
    id.length > 0 &&
    typeof type === 'string' &&
    type.length > 0 &&
    typeof tenantId === 'string' &&
    tenantId.length > 0
  );
}

function fail(code: VisibilityErrorCode, message: string): VisibilityResponse {
  return { ok: false, error: { code, message } };
}

export function handleProjectVisibility(
  req: VisibilityRequest,
  deps: VisibilityHandlerDeps,
): VisibilityResponse {
  if (req === null || typeof req !== 'object') {
    return fail(VisibilityErrorCode.INVALID_INPUT, 'request must be an object');
  }
  const { caseId, actor, objects } = req;
  if (typeof caseId !== 'string' || caseId.length === 0) {
    return fail(VisibilityErrorCode.INVALID_INPUT, 'caseId must be a non-empty string');
  }
  if (!isPermActor(actor)) {
    return fail(
      VisibilityErrorCode.INVALID_INPUT,
      'actor must be { id: string, roles: string[], tenantId: string }',
    );
  }
  if (!Array.isArray(objects)) {
    return fail(VisibilityErrorCode.INVALID_INPUT, 'objects must be an array');
  }
  const parsedObjects: PermObject[] = [];
  for (let i = 0; i < objects.length; i += 1) {
    const item: unknown = objects[i];
    if (!isPermObject(item)) {
      return fail(
        VisibilityErrorCode.INVALID_INPUT,
        `objects[${i}] must be { id, type, tenantId } with non-empty strings`,
      );
    }
    parsedObjects.push(item);
  }
  if (deps === null || typeof deps !== 'object' || typeof deps.check !== 'function') {
    return fail(VisibilityErrorCode.INVALID_INPUT, 'deps.check must be a function');
  }

  try {
    const result = projectVisibility(
      { caseId, actor, objects: parsedObjects },
      deps.check,
    );
    return { ok: true, data: result };
  } catch (err) {
    if (err instanceof VisibilityError) {
      return fail(err.code, err.message);
    }
    const message = err instanceof Error ? err.message : String(err);
    return fail(VisibilityErrorCode.CHECK_FAILED, message);
  }
}
