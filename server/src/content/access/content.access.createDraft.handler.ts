import { createHash } from "node:crypto";

/* ------------------------------------------------------------------------- */
/* Frozen contract constants (cloud/contracts/schemas/content.access.createDraft) */
/* ------------------------------------------------------------------------- */

export const SCHEMA_VERSION = "u21-content-lifecycle.design.1" as const;
export const STAGE = "acl_draft" as const;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const COMMITTED_VERSION_RE = /^[1-9][0-9]{0,18}$/;

export const ACCESS_LEVELS = ["read", "comment", "write", "manage"] as const;
export type AccessLevel = (typeof ACCESS_LEVELS)[number];
const ACCESS_LEVEL_SET = new Set<string>(ACCESS_LEVELS);

const REQUEST_KEYS = ["schemaVersion", "currentSource", "iamVector", "target", "fullBody"] as const;
const REQUEST_KEY_SET = new Set<string>(REQUEST_KEYS);
const DOCUMENT_REF_KEYS = ["documentId", "revisionId", "version"] as const;
const DOCUMENT_REF_KEY_SET = new Set<string>(DOCUMENT_REF_KEYS);
const TARGET_KEYS = ["subjectId", "resourceId", "accessLevel"] as const;
const TARGET_KEY_SET = new Set<string>(TARGET_KEYS);

/* ------------------------------------------------------------------------- */
/* Contract types                                                            */
/* ------------------------------------------------------------------------- */

/** Locally materialised shape of urn:mrpmes:content420:document.ref. */
export interface DocumentRef {
  documentId: string;
  revisionId: string | null;
  version: string;
}

/** Locally materialised shape of urn:mrpmes:content420:access.target. */
export interface AccessTarget {
  subjectId: string;
  resourceId: string;
  accessLevel: AccessLevel;
}

export interface CreateDraftRequest {
  schemaVersion: typeof SCHEMA_VERSION;
  currentSource: DocumentRef;
  iamVector: DocumentRef;
  target: AccessTarget;
  fullBody: DocumentRef;
}

export type CreatedKind = "draft" | "draft_revision" | "access_control";

export type ChangedKind =
  | "document"
  | "file_transfer"
  | "document_revision"
  | "release_control"
  | "publication"
  | "access_control"
  | "access_revision"
  | "article"
  | "article_revision"
  | "membership"
  | "ingest_job"
  | "index_task"
  | "index_generation"
  | "generation_chunk"
  | "invalidation_task"
  | "read_context"
  | "audit_event"
  | "scan_result"
  | "draft"
  | "draft_revision";

export interface CreatedEntry {
  kind: CreatedKind;
  id: string;
  auditCreatedAt: string | null;
}

export interface ChangedEntry {
  kind: ChangedKind;
  id: string;
  committedVersion: string;
}

export interface CreateDraftResult {
  created: CreatedEntry[];
  changed: ChangedEntry[];
  stage: typeof STAGE;
  permittedExplanation: string;
  businessDomainCommandsExecuted: false;
  networkDeliveryClaimed: false;
  executionAuthorizationGranted: false;
}

export interface CreateDraftResponse {
  schemaVersion: typeof SCHEMA_VERSION;
  receiptId: string;
  completedAt: string;
  result: CreateDraftResult;
}

export type ErrorCode = "E_INVALID_INPUT" | "E_SCHEMA_VERSION_UNSUPPORTED";

export interface ValidationIssue {
  path: string;
  message: string;
}

export interface ErrorBody {
  error: {
    code: ErrorCode;
    message: string;
    issues: ValidationIssue[];
  };
}

export interface HandlerResult {
  status: number;
  body: CreateDraftResponse | ErrorBody;
  replayed: boolean;
}

/* ------------------------------------------------------------------------- */
/* Input validation (handler layer)                                          */
/* ------------------------------------------------------------------------- */

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function pushUnknownKeys(
  value: Record<string, unknown>,
  allowed: Set<string>,
  path: string,
  issues: ValidationIssue[],
): void {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      issues.push({ path: `${path}/${key}`, message: "additional property is not allowed" });
    }
  }
}

function validateDocumentRef(value: unknown, path: string, issues: ValidationIssue[]): void {
  if (!isPlainObject(value)) {
    issues.push({ path, message: "must be an object matching urn:mrpmes:content420:document.ref" });
    return;
  }
  pushUnknownKeys(value, DOCUMENT_REF_KEY_SET, path, issues);

  const documentId = value["documentId"];
  const revisionId = value["revisionId"];
  const version = value["version"];

  if (typeof documentId !== "string" || !UUID_RE.test(documentId)) {
    issues.push({ path: `${path}/documentId`, message: "must be a uuid string" });
  }
  if (!(revisionId === null || (typeof revisionId === "string" && UUID_RE.test(revisionId)))) {
    issues.push({ path: `${path}/revisionId`, message: "must be a uuid string or null" });
  }
  if (typeof version !== "string" || !COMMITTED_VERSION_RE.test(version)) {
    issues.push({
      path: `${path}/version`,
      message: "must be a positive integer string matching ^[1-9][0-9]{0,18}$",
    });
  }
}

function validateAccessTarget(value: unknown, path: string, issues: ValidationIssue[]): void {
  if (!isPlainObject(value)) {
    issues.push({ path, message: "must be an object matching urn:mrpmes:content420:access.target" });
    return;
  }
  pushUnknownKeys(value, TARGET_KEY_SET, path, issues);

  const subjectId = value["subjectId"];
  const resourceId = value["resourceId"];
  const accessLevel = value["accessLevel"];

  if (typeof subjectId !== "string" || !UUID_RE.test(subjectId)) {
    issues.push({ path: `${path}/subjectId`, message: "must be a uuid string" });
  }
  if (typeof resourceId !== "string" || !UUID_RE.test(resourceId)) {
    issues.push({ path: `${path}/resourceId`, message: "must be a uuid string" });
  }
  if (typeof accessLevel !== "string" || !ACCESS_LEVEL_SET.has(accessLevel)) {
    issues.push({
      path: `${path}/accessLevel`,
      message: `must be one of ${ACCESS_LEVELS.join("|")}`,
    });
  }
}

export type ValidationOutcome =
  | { ok: true; value: CreateDraftRequest }
  | { ok: false; code: ErrorCode; issues: ValidationIssue[] };

export function validateCreateDraftRequest(raw: unknown): ValidationOutcome {
  if (!isPlainObject(raw)) {
    return {
      ok: false,
      code: "E_INVALID_INPUT",
      issues: [{ path: "/", message: "request body must be a JSON object" }],
    };
  }

  const issues: ValidationIssue[] = [];
  pushUnknownKeys(raw, REQUEST_KEY_SET, "", issues);

  const declaredSchemaVersion = raw["schemaVersion"];
  const schemaVersionMismatch =
    declaredSchemaVersion !== undefined && declaredSchemaVersion !== SCHEMA_VERSION;
  if (declaredSchemaVersion !== SCHEMA_VERSION) {
    issues.push({
      path: "/schemaVersion",
      message: `must be the const "${SCHEMA_VERSION}"`,
    });
  }

  validateDocumentRef(raw["currentSource"], "/currentSource", issues);
  validateDocumentRef(raw["iamVector"], "/iamVector", issues);
  validateDocumentRef(raw["fullBody"], "/fullBody", issues);
  validateAccessTarget(raw["target"], "/target", issues);

  if (issues.length > 0) {
    return {
      ok: false,
      code: schemaVersionMismatch ? "E_SCHEMA_VERSION_UNSUPPORTED" : "E_INVALID_INPUT",
      issues,
    };
  }

  return { ok: true, value: toCreateDraftRequest(raw) };
}

function toCreateDraftRequest(raw: Record<string, unknown>): CreateDraftRequest {
  return {
    schemaVersion: SCHEMA_VERSION,
    currentSource: toDocumentRef(raw["currentSource"]),
    iamVector: toDocumentRef(raw["iamVector"]),
    fullBody: toDocumentRef(raw["fullBody"]),
    target: toAccessTarget(raw["target"]),
  };
}

function toDocumentRef(value: unknown): DocumentRef {
  const source = value as Record<string, unknown>;
  const revisionId = source["revisionId"];
  return {
    documentId: source["documentId"] as string,
    revisionId: typeof revisionId === "string" ? revisionId : null,
    version: source["version"] as string,
  };
}

function toAccessTarget(value: unknown): AccessTarget {
  const source = value as Record<string, unknown>;
  return {
    subjectId: source["subjectId"] as string,
    resourceId: source["resourceId"] as string,
    accessLevel: source["accessLevel"] as AccessLevel,
  };
}

/* ------------------------------------------------------------------------- */
/* Deterministic identifiers / idempotency key                               */
/* ------------------------------------------------------------------------- */

function canonicalize(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalize(item)).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys
    .map((key) => `${JSON.stringify(key)}:${canonicalize(record[key])}`)
    .join(",")}}`;
}

function sha256Hex(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

/** Stable, request-derived idempotency key (no clock, no randomness). */
export function idempotencyKey(request: CreateDraftRequest): string {
  return `content.access.createDraft|${request.schemaVersion}|${sha256Hex(canonicalize(request))}`;
}

/** Name-based (uuid-v5 style) identifier so replays resolve to the same rows. */
function deterministicUuid(seed: string): string {
  const digest = createHash("sha256").update(seed, "utf8").digest();
  const bytes = new Uint8Array(16);
  for (let i = 0; i < 16; i += 1) {
    bytes[i] = digest[i] ?? 0;
  }
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x50;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;

  let hex = "";
  for (let i = 0; i < 16; i += 1) {
    hex += (bytes[i] ?? 0).toString(16).padStart(2, "0");
  }
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/* ------------------------------------------------------------------------- */
/* Repo layer (idempotent receipt store)                                     */
/* ------------------------------------------------------------------------- */

export interface DraftReceiptRepo {
  findByIdempotencyKey(key: string): CreateDraftResponse | undefined;
  save(key: string, response: CreateDraftResponse): void;
}

function cloneResponse(response: CreateDraftResponse): CreateDraftResponse {
  return JSON.parse(JSON.stringify(response)) as CreateDraftResponse;
}

export class InMemoryDraftReceiptRepo implements DraftReceiptRepo {
  private readonly store = new Map<string, CreateDraftResponse>();

  findByIdempotencyKey(key: string): CreateDraftResponse | undefined {
    const stored = this.store.get(key);
    return stored === undefined ? undefined : cloneResponse(stored);
  }

  save(key: string, response: CreateDraftResponse): void {
    this.store.set(key, cloneResponse(response));
  }

  get size(): number {
    return this.store.size;
  }
}

/* ------------------------------------------------------------------------- */
/* Service layer                                                            */
/* ------------------------------------------------------------------------- */

export interface CreateDraftServiceDeps {
  repo: DraftReceiptRepo;
  now: () => Date;
}

export interface CreateDraftServiceOutcome {
  response: CreateDraftResponse;
  replayed: boolean;
}

export function executeCreateDraft(
  request: CreateDraftRequest,
  deps: CreateDraftServiceDeps,
): CreateDraftServiceOutcome {
  const key = idempotencyKey(request);

  const existing = deps.repo.findByIdempotencyKey(key);
  if (existing !== undefined) {
    return { response: existing, replayed: true };
  }

  const completedAt = deps.now().toISOString();
  const draftId = deterministicUuid(`${key}|draft`);
  const draftRevisionId = deterministicUuid(`${key}|draft_revision`);
  const accessControlId = deterministicUuid(`${key}|access_control`);
  const receiptId = deterministicUuid(`${key}|receipt`);

  const created: CreatedEntry[] = [
    { kind: "draft", id: draftId, auditCreatedAt: completedAt },
    { kind: "draft_revision", id: draftRevisionId, auditCreatedAt: completedAt },
    { kind: "access_control", id: accessControlId, auditCreatedAt: completedAt },
  ];

  const changed: ChangedEntry[] = [
    { kind: "draft", id: draftId, committedVersion: "1" },
    { kind: "access_control", id: accessControlId, committedVersion: "1" },
  ];

  const permittedExplanation =
    `Access draft created at stage acl_draft for subject ${request.target.subjectId} on resource ` +
    `${request.target.resourceId} with access level ${request.target.accessLevel}; draft ${draftId}, ` +
    `draft revision ${draftRevisionId}, access control ${accessControlId}. Only ACL draft preparation ` +
    "was performed: no business domain command was executed, no network delivery is claimed and no " +
    "execution authorization is granted.";

  const response: CreateDraftResponse = {
    schemaVersion: SCHEMA_VERSION,
    receiptId,
    completedAt,
    result: {
      created,
      changed,
      stage: STAGE,
      permittedExplanation,
      businessDomainCommandsExecuted: false,
      networkDeliveryClaimed: false,
      executionAuthorizationGranted: false,
    },
  };

  deps.repo.save(key, response);
  return { response, replayed: false };
}

/* ------------------------------------------------------------------------- */
/* Handler layer (validation + orchestration)                               */
/* ------------------------------------------------------------------------- */

export const defaultDraftReceiptRepo = new InMemoryDraftReceiptRepo();
const defaultClock = (): Date => new Date();

export function createDraftHandler(
  rawInput: unknown,
  deps: Partial<CreateDraftServiceDeps> = {},
): HandlerResult {
  const validation = validateCreateDraftRequest(rawInput);

  if (!validation.ok) {
    const message =
      validation.code === "E_SCHEMA_VERSION_UNSUPPORTED"
        ? `unsupported schemaVersion, expected const "${SCHEMA_VERSION}"`
        : `request body violates content.access.createDraft.request (${validation.issues.length} issue(s))`;

    return {
      status: 400,
      replayed: false,
      body: { error: { code: validation.code, message, issues: validation.issues } },
    };
  }

  const repo = deps.repo ?? defaultDraftReceiptRepo;
  const now = deps.now ?? defaultClock;
  const outcome = executeCreateDraft(validation.value, { repo, now });

  return { status: 200, replayed: outcome.replayed, body: outcome.response };
}
