import { createHash, randomUUID } from "node:crypto";

export const SCHEMA_VERSION = "u22-bill-reception441.design.1" as const;
export const COMMAND_CODE = "bill.reception.createDraft" as const;
export const PROFILE_CODE = "producer441/bill.reception.createDraft" as const;

export const BillReceptionErrorCode = {
  InvalidRequest: "ERR_BILL_RECEPTION_CREATE_DRAFT_INVALID_REQUEST",
  IdempotencyConflict: "ERR_BILL_RECEPTION_CREATE_DRAFT_IDEMPOTENCY_CONFLICT",
  CreateKeyConflict: "ERR_BILL_RECEPTION_CREATE_DRAFT_CREATE_KEY_CONFLICT",
  StoreFailure: "ERR_BILL_RECEPTION_CREATE_DRAFT_STORE_FAILURE",
} as const;

export type BillReceptionErrorCodeValue =
  (typeof BillReceptionErrorCode)[keyof typeof BillReceptionErrorCode];

export interface ApprovalBinding {
  id: string;
  contentSchemaRevisionId: string;
  contentDigest: string;
}

export interface BillReceptionCreateDraftCommand {
  schemaVersion: typeof SCHEMA_VERSION;
  commandCode: typeof COMMAND_CODE;
  profileCode: typeof PROFILE_CODE;
  idempotencyKey: string;
  business: {
    businessDate: string;
    reason: string;
    payload: {
      createKey: string;
      body: unknown;
    };
  };
  businessIntent: Record<string, unknown>;
  currentSource: Record<string, unknown>;
  preparedGuard: Record<string, unknown>;
  approvalBinding: ApprovalBinding | null;
}

export interface BillReceptionCreateDraftResult {
  kind: "reception_draft_created";
  draftId: string;
  draftVersion: string;
  draftRevisionId: string;
  draftSubjectId: string;
  formalBillCreated: false;
}

export interface BillReceptionCreateDraftResponse {
  schemaVersion: typeof SCHEMA_VERSION;
  commandCode: typeof COMMAND_CODE;
  profileCode: typeof PROFILE_CODE;
  status: "completed";
  actualReceiptId: string;
  idempotencyKey: string;
  requestDigest: string;
  completedAt: string;
  result: BillReceptionCreateDraftResult;
  sourceUsed: Record<string, unknown>;
}

export interface BillReceptionErrorBody {
  code: BillReceptionErrorCodeValue;
  message: string;
  issues: string[];
}

export type BillReceptionCreateDraftOutcome =
  | { ok: true; status: 200; value: BillReceptionCreateDraftResponse }
  | { ok: false; status: 400 | 409 | 500; error: BillReceptionErrorBody };

export interface BillReceptionCreateDraftDeps {
  now?: () => Date;
  newId?: () => string;
}

/* -------------------------------------------------------------------------- */
/*                                  repo 层                                    */
/* -------------------------------------------------------------------------- */

export interface BillReceptionDraftRow {
  draftId: string;
  draftVersion: string;
  draftRevisionId: string;
  draftSubjectId: string;
  actualReceiptId: string;
  idempotencyKey: string;
  requestDigest: string;
  createKey: string;
  businessDate: string;
  reason: string;
  createdAt: string;
}

interface IdempotencyRow {
  requestDigest: string;
  response: BillReceptionCreateDraftResponse;
}

const draftTable = new Map<string, BillReceptionDraftRow>();
const idempotencyTable = new Map<string, IdempotencyRow>();
const createKeyTable = new Map<string, string>();

function findDraftById(draftId: string): BillReceptionDraftRow | undefined {
  return draftTable.get(draftId);
}

function insertDraft(row: BillReceptionDraftRow): void {
  draftTable.set(row.draftId, row);
}

function findIdempotency(idempotencyKey: string): IdempotencyRow | undefined {
  return idempotencyTable.get(idempotencyKey);
}

function saveIdempotency(idempotencyKey: string, row: IdempotencyRow): void {
  idempotencyTable.set(idempotencyKey, row);
}

function findDraftIdByCreateKey(createKey: string): string | undefined {
  return createKeyTable.get(createKey);
}

function linkCreateKey(createKey: string, draftId: string): void {
  createKeyTable.set(createKey, draftId);
}

export function resetBillReceptionCreateDraftStore(): void {
  draftTable.clear();
  idempotencyTable.clear();
  createKeyTable.clear();
}

export function getBillReceptionDraftCount(): number {
  return draftTable.size;
}

export function getBillReceptionDraftById(draftId: string): BillReceptionDraftRow | undefined {
  const row = findDraftById(draftId);
  return row === undefined ? undefined : { ...row };
}

/* -------------------------------------------------------------------------- */
/*                                  工具函数                                   */
/* -------------------------------------------------------------------------- */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX64_RE = /^[0-9a-f]{64}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const TOP_LEVEL_KEYS = new Set<string>([
  "schemaVersion",
  "commandCode",
  "profileCode",
  "idempotencyKey",
  "business",
  "businessIntent",
  "currentSource",
  "preparedGuard",
  "approvalBinding",
]);
const BUSINESS_KEYS = new Set<string>(["businessDate", "reason", "payload"]);
const PAYLOAD_KEYS = new Set<string>(["createKey", "body"]);
const APPROVAL_KEYS = new Set<string>(["id", "contentSchemaRevisionId", "contentDigest"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function collectUnexpectedKeys(
  obj: Record<string, unknown>,
  allowed: Set<string>,
  path: string,
  issues: string[],
): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      issues.push(path === "" ? `unexpected field: ${key}` : `unexpected field: ${path}.${key}`);
    }
  }
}

function readString(
  value: unknown,
  path: string,
  min: number,
  max: number,
  issues: string[],
): string {
  if (typeof value !== "string") {
    issues.push(`${path} must be a string`);
    return "";
  }
  if (value.length < min || value.length > max) {
    issues.push(`${path} length must be between ${min} and ${max}`);
  }
  return value;
}

function isValidCalendarDate(value: string): boolean {
  if (!DATE_RE.test(value)) {
    return false;
  }
  const parts = value.split("-");
  const year = Number(parts[0]);
  const month = Number(parts[1]);
  const day = Number(parts[2]);
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) {
    return false;
  }
  const probe = new Date(Date.UTC(year, month - 1, day));
  return (
    probe.getUTCFullYear() === year &&
    probe.getUTCMonth() === month - 1 &&
    probe.getUTCDate() === day
  );
}

function readDocumentRef(
  value: unknown,
  path: string,
  issues: string[],
): Record<string, unknown> {
  if (!isPlainObject(value)) {
    issues.push(`${path} must be an object (document.ref)`);
    return {};
  }
  return value;
}

function readApprovalBinding(value: unknown, issues: string[]): ApprovalBinding | null {
  if (value === null) {
    return null;
  }
  if (!isPlainObject(value)) {
    issues.push("approvalBinding must be an object or null");
    return null;
  }
  collectUnexpectedKeys(value, APPROVAL_KEYS, "approvalBinding", issues);

  const id = readString(value["id"], "approvalBinding.id", 36, 36, issues);
  if (id !== "" && !UUID_RE.test(id)) {
    issues.push("approvalBinding.id must be a uuid");
  }
  const contentSchemaRevisionId = readString(
    value["contentSchemaRevisionId"],
    "approvalBinding.contentSchemaRevisionId",
    36,
    36,
    issues,
  );
  if (contentSchemaRevisionId !== "" && !UUID_RE.test(contentSchemaRevisionId)) {
    issues.push("approvalBinding.contentSchemaRevisionId must be a uuid");
  }
  const contentDigest = readString(value["contentDigest"], "approvalBinding.contentDigest", 64, 64, issues);
  if (contentDigest !== "" && !HEX64_RE.test(contentDigest)) {
    issues.push("approvalBinding.contentDigest must be a 64 char lowercase hex digest");
  }
  return { id, contentSchemaRevisionId, contentDigest };
}

type ValidationResult =
  | { ok: true; value: BillReceptionCreateDraftCommand }
  | { ok: false; issues: string[] };

function validateRequest(raw: unknown): ValidationResult {
  if (!isPlainObject(raw)) {
    return { ok: false, issues: ["request must be a JSON object"] };
  }
  const issues: string[] = [];
  collectUnexpectedKeys(raw, TOP_LEVEL_KEYS, "", issues);

  if (raw["schemaVersion"] !== SCHEMA_VERSION) {
    issues.push(`schemaVersion must equal "${SCHEMA_VERSION}"`);
  }
  if (raw["commandCode"] !== COMMAND_CODE) {
    issues.push(`commandCode must equal "${COMMAND_CODE}"`);
  }
  if (raw["profileCode"] !== PROFILE_CODE) {
    issues.push(`profileCode must equal "${PROFILE_CODE}"`);
  }

  const idempotencyKey = readString(raw["idempotencyKey"], "idempotencyKey", 1, 128, issues);

  let businessDate = "";
  let reason = "";
  let createKey = "";
  let body: unknown = null;

  const businessRaw = raw["business"];
  if (!isPlainObject(businessRaw)) {
    issues.push("business must be an object");
  } else {
    collectUnexpectedKeys(businessRaw, BUSINESS_KEYS, "business", issues);
    businessDate = readString(businessRaw["businessDate"], "business.businessDate", 1, 10, issues);
    if (businessDate !== "" && !isValidCalendarDate(businessDate)) {
      issues.push("business.businessDate must be a valid calendar date formatted as YYYY-MM-DD");
    }
    reason = readString(businessRaw["reason"], "business.reason", 1, 2000, issues);

    const payloadRaw = businessRaw["payload"];
    if (!isPlainObject(payloadRaw)) {
      issues.push("business.payload must be an object");
    } else {
      collectUnexpectedKeys(payloadRaw, PAYLOAD_KEYS, "business.payload", issues);
      createKey = readString(payloadRaw["createKey"], "business.payload.createKey", 1, 128, issues);
      if (!Object.prototype.hasOwnProperty.call(payloadRaw, "body") || payloadRaw["body"] === undefined) {
        issues.push("business.payload.body is required");
      } else {
        body = payloadRaw["body"];
      }
    }
  }

  const businessIntent = readDocumentRef(raw["businessIntent"], "businessIntent", issues);
  const currentSource = readDocumentRef(raw["currentSource"], "currentSource", issues);
  const preparedGuard = readDocumentRef(raw["preparedGuard"], "preparedGuard", issues);
  const approvalBinding = readApprovalBinding(raw["approvalBinding"], issues);

  if (issues.length > 0) {
    return { ok: false, issues };
  }

  const value: BillReceptionCreateDraftCommand = {
    schemaVersion: SCHEMA_VERSION,
    commandCode: COMMAND_CODE,
    profileCode: PROFILE_CODE,
    idempotencyKey,
    business: {
      businessDate,
      reason,
      payload: { createKey, body },
    },
    businessIntent,
    currentSource,
    preparedGuard,
    approvalBinding,
  };
  return { ok: true, value };
}

function canonicalize(value: unknown): string {
  if (value === null) {
    return "null";
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalize(item)).join(",")}]`;
  }
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).sort();
    const parts = keys.map((key) => `${JSON.stringify(key)}:${canonicalize(obj[key])}`);
    return `{${parts.join(",")}}`;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      return JSON.stringify(String(value));
    }
    return JSON.stringify(value);
  }
  if (typeof value === "string" || typeof value === "boolean") {
    return JSON.stringify(value);
  }
  return "null";
}

function sha256Hex(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

function cloneResponse(response: BillReceptionCreateDraftResponse): BillReceptionCreateDraftResponse {
  return JSON.parse(JSON.stringify(response)) as BillReceptionCreateDraftResponse;
}

/* -------------------------------------------------------------------------- */
/*                              handler / service 层                           */
/* -------------------------------------------------------------------------- */

export function handleBillReceptionCreateDraft(
  raw: unknown,
  deps: BillReceptionCreateDraftDeps = {},
): BillReceptionCreateDraftOutcome {
  const now = deps.now ?? (() => new Date());
  const newId = deps.newId ?? (() => randomUUID());

  const validation = validateRequest(raw);
  if (!validation.ok) {
    return {
      ok: false,
      status: 400,
      error: {
        code: BillReceptionErrorCode.InvalidRequest,
        message: "request payload failed schema validation",
        issues: validation.issues,
      },
    };
  }

  const command = validation.value;
  const requestDigest = sha256Hex(canonicalize(raw));

  const replay = findIdempotency(command.idempotencyKey);
  if (replay !== undefined) {
    if (replay.requestDigest === requestDigest) {
      return { ok: true, status: 200, value: cloneResponse(replay.response) };
    }
    return {
      ok: false,
      status: 409,
      error: {
        code: BillReceptionErrorCode.IdempotencyConflict,
        message: "idempotencyKey already used with a different request digest",
        issues: [
          `idempotencyKey=${command.idempotencyKey} is bound to requestDigest=${replay.requestDigest}, received=${requestDigest}`,
        ],
      },
    };
  }

  const existingDraftId = findDraftIdByCreateKey(command.business.payload.createKey);
  if (existingDraftId !== undefined) {
    return {
      ok: false,
      status: 409,
      error: {
        code: BillReceptionErrorCode.CreateKeyConflict,
        message: "createKey already used by another reception draft",
        issues: [`createKey=${command.business.payload.createKey} already bound to draftId=${existingDraftId}`],
      },
    };
  }

  const draftId = newId();
  const draftRevisionId = newId();
  const draftSubjectId = newId();
  const actualReceiptId = newId();
  const completedAt = now().toISOString();

  if (
    !UUID_RE.test(draftId) ||
    !UUID_RE.test(draftRevisionId) ||
    !UUID_RE.test(draftSubjectId) ||
    !UUID_RE.test(actualReceiptId)
  ) {
    return {
      ok: false,
      status: 500,
      error: {
        code: BillReceptionErrorCode.StoreFailure,
        message: "failed to allocate identifiers for reception draft",
        issues: ["identifier generator returned a non-uuid value"],
      },
    };
  }

  const row: BillReceptionDraftRow = {
    draftId,
    draftVersion: "1",
    draftRevisionId,
    draftSubjectId,
    actualReceiptId,
    idempotencyKey: command.idempotencyKey,
    requestDigest,
    createKey: command.business.payload.createKey,
    businessDate: command.business.businessDate,
    reason: command.business.reason,
    createdAt: completedAt,
  };

  try {
    insertDraft(row);
    linkCreateKey(row.createKey, row.draftId);
  } catch {
    return {
      ok: false,
      status: 500,
      error: {
        code: BillReceptionErrorCode.StoreFailure,
        message: "failed to persist reception draft",
        issues: ["draft store rejected the insert"],
      },
    };
  }

  const response: BillReceptionCreateDraftResponse = {
    schemaVersion: SCHEMA_VERSION,
    commandCode: COMMAND_CODE,
    profileCode: PROFILE_CODE,
    status: "completed",
    actualReceiptId,
    idempotencyKey: command.idempotencyKey,
    requestDigest,
    completedAt,
    result: {
      kind: "reception_draft_created",
      draftId,
      draftVersion: "1",
      draftRevisionId,
      draftSubjectId,
      formalBillCreated: false,
    },
    sourceUsed: {
      kind: "current_source",
      currentSource: command.currentSource,
      preparedGuard: command.preparedGuard,
      businessIntent: command.businessIntent,
      approvalBinding: command.approvalBinding,
    },
  };

  saveIdempotency(command.idempotencyKey, { requestDigest, response: cloneResponse(response) });

  return { ok: true, status: 200, value: response };
}
