import { randomUUID } from 'node:crypto';

export type FileRequestReadGrantRequest = {
  fileId: string;
  requesterId: string;
  reason?: string;
  requestedTtlSeconds?: number;
};

export type FileRequestReadGrantResponse = {
  grantId: string;
  fileId: string;
  requesterId: string;
  status: 'pending';
  requestedTtlSeconds: number;
  createdAt: string;
};

export type FileRequestReadGrantErrorCode =
  | 'INVALID_ARGUMENT'
  | 'FILE_NOT_FOUND'
  | 'DUPLICATE_REQUEST';

export type FileRequestReadGrantResult =
  | { ok: true; value: FileRequestReadGrantResponse }
  | { ok: false; code: FileRequestReadGrantErrorCode; message: string };

export type FileRecord = {
  fileId: string;
  ownerId: string;
  deleted: boolean;
};

export type ReadGrantRecord = {
  grantId: string;
  fileId: string;
  requesterId: string;
  status: 'pending' | 'approved' | 'rejected' | 'revoked';
  requestedTtlSeconds: number;
  createdAt: string;
};

export interface FileRepo {
  findFile(fileId: string): Promise<FileRecord | null>;
}

export interface ReadGrantRepo {
  findPendingByFileAndRequester(
    fileId: string,
    requesterId: string,
  ): Promise<ReadGrantRecord | null>;
  insert(record: ReadGrantRecord): Promise<ReadGrantRecord>;
}

export type Clock = () => Date;

export type IdGenerator = () => string;

export type FileRequestReadGrantDeps = {
  fileRepo: FileRepo;
  readGrantRepo: ReadGrantRepo;
  clock?: Clock;
  idGenerator?: IdGenerator;
};

const DEFAULT_TTL_SECONDS = 3600;
const MAX_TTL_SECONDS = 86400;
const MAX_REASON_LENGTH = 1024;
const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isValidId(value: unknown): value is string {
  return typeof value === 'string' && ID_PATTERN.test(value);
}

export function validateFileRequestReadGrantRequest(
  input: unknown,
): { ok: true; value: FileRequestReadGrantRequest } | { ok: false; message: string } {
  if (typeof input !== 'object' || input === null) {
    return { ok: false, message: 'request body must be an object' };
  }
  const raw = input as Record<string, unknown>;

  if (!isValidId(raw.fileId)) {
    return { ok: false, message: 'fileId is required and must match [A-Za-z0-9_-]{1,128}' };
  }
  if (!isValidId(raw.requesterId)) {
    return { ok: false, message: 'requesterId is required and must match [A-Za-z0-9_-]{1,128}' };
  }

  let reason: string | undefined;
  if (raw.reason !== undefined && raw.reason !== null) {
    if (typeof raw.reason !== 'string') {
      return { ok: false, message: 'reason must be a string' };
    }
    if (raw.reason.length > MAX_REASON_LENGTH) {
      return { ok: false, message: `reason must be at most ${MAX_REASON_LENGTH} characters` };
    }
    reason = raw.reason;
  }

  let requestedTtlSeconds = DEFAULT_TTL_SECONDS;
  if (raw.requestedTtlSeconds !== undefined && raw.requestedTtlSeconds !== null) {
    const ttl = raw.requestedTtlSeconds;
    if (typeof ttl !== 'number' || !Number.isInteger(ttl)) {
      return { ok: false, message: 'requestedTtlSeconds must be an integer' };
    }
    if (ttl <= 0 || ttl > MAX_TTL_SECONDS) {
      return { ok: false, message: `requestedTtlSeconds must be in (0, ${MAX_TTL_SECONDS}]` };
    }
    requestedTtlSeconds = ttl;
  }

  const value: FileRequestReadGrantRequest = {
    fileId: raw.fileId,
    requesterId: raw.requesterId,
    requestedTtlSeconds,
  };
  if (reason !== undefined) {
    value.reason = reason;
  }
  return { ok: true, value };
}

export async function handleFileRequestReadGrant(
  input: unknown,
  deps: FileRequestReadGrantDeps,
): Promise<FileRequestReadGrantResult> {
  const validated = validateFileRequestReadGrantRequest(input);
  if (!validated.ok) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: validated.message };
  }
  const req = validated.value;

  const file = await deps.fileRepo.findFile(req.fileId);
  if (file === null || file.deleted) {
    return { ok: false, code: 'FILE_NOT_FOUND', message: `file ${req.fileId} not found` };
  }

  const existing = await deps.readGrantRepo.findPendingByFileAndRequester(
    req.fileId,
    req.requesterId,
  );
  if (existing !== null) {
    return {
      ok: false,
      code: 'DUPLICATE_REQUEST',
      message: `pending read grant ${existing.grantId} already exists for this file and requester`,
    };
  }

  const clock = deps.clock ?? (() => new Date());
  const idGenerator = deps.idGenerator ?? (() => randomUUID());
  const createdAt = clock().toISOString();

  const record: ReadGrantRecord = {
    grantId: idGenerator(),
    fileId: req.fileId,
    requesterId: req.requesterId,
    status: 'pending',
    requestedTtlSeconds: req.requestedTtlSeconds ?? DEFAULT_TTL_SECONDS,
    createdAt,
  };

  const inserted = await deps.readGrantRepo.insert(record);

  return {
    ok: true,
    value: {
      grantId: inserted.grantId,
      fileId: inserted.fileId,
      requesterId: inserted.requesterId,
      status: 'pending',
      requestedTtlSeconds: inserted.requestedTtlSeconds,
      createdAt: inserted.createdAt,
    },
  };
}

export function createInMemoryFileRepo(files: FileRecord[]): FileRepo {
  const store = new Map<string, FileRecord>();
  for (const f of files) {
    store.set(f.fileId, f);
  }
  return {
    async findFile(fileId: string): Promise<FileRecord | null> {
      return store.get(fileId) ?? null;
    },
  };
}

export function createInMemoryReadGrantRepo(): ReadGrantRepo {
  const records: ReadGrantRecord[] = [];
  return {
    async findPendingByFileAndRequester(
      fileId: string,
      requesterId: string,
    ): Promise<ReadGrantRecord | null> {
      const found = records.find(
        (r) =>
          r.fileId === fileId &&
          r.requesterId === requesterId &&
          r.status === 'pending',
      );
      return found ?? null;
    },
    async insert(record: ReadGrantRecord): Promise<ReadGrantRecord> {
      records.push(record);
      return record;
    },
  };
}
