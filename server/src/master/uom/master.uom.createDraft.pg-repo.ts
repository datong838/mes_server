import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { definePgRepo, type PgRepoDeps } from '../../db/pg-repo.contract.js';

export interface UomRecord {
  id: string;
  code: string;
  name: string;
  precision: number;
  status: 'draft' | 'active' | 'archived';
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface EvidenceRecord {
  id: string;
  refType: string;
  refId: string;
  payload: Record<string, unknown>;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface PolicyRecord {
  id: string;
  code: string;
  rules: Record<string, unknown>;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface IdempotencyRecord {
  key: string;
  api: string;
  requestHash: string;
  response: Record<string, unknown>;
  createdAt: string;
}

export interface ReceiptRecord {
  id: string;
  api: string;
  refId: string;
  status: string;
  payload: Record<string, unknown>;
  createdAt: string;
}

export interface OutboxRecord {
  id: string;
  api: string;
  topic: string;
  payload: Record<string, unknown>;
  createdAt: string;
}

export interface MasterUomCreateDraftRepo {
  isAccessibleRevision(revisionId: string): Promise<boolean>;
  uomRepository: {
    get(id: string): Promise<UomRecord | null>;
    insert(record: UomRecord): Promise<UomRecord>;
    updateWithVersion(record: UomRecord, expectedVersion: number): Promise<boolean>;
  };
  evidenceRepository: {
    get(id: string): Promise<EvidenceRecord | null>;
    insert(record: EvidenceRecord): Promise<EvidenceRecord>;
    updateWithVersion(record: EvidenceRecord, expectedVersion: number): Promise<boolean>;
  };
  policyRepository: {
    get(id: string): Promise<PolicyRecord | null>;
    insert(record: PolicyRecord): Promise<PolicyRecord>;
    updateWithVersion(record: PolicyRecord, expectedVersion: number): Promise<boolean>;
  };
  idempotencyStore: {
    get(api: string, key: string): Promise<IdempotencyRecord | null>;
    put(record: IdempotencyRecord): Promise<IdempotencyRecord>;
  };
  receipts: {
    get(id: string): Promise<ReceiptRecord | null>;
    insert(record: ReceiptRecord): Promise<ReceiptRecord>;
  };
  outbox: {
    insert(record: OutboxRecord): Promise<OutboxRecord>;
  };
}

interface RecordsDataRow {
  id: string;
  kind: string;
  data: Record<string, unknown>;
  version: number;
  created_at: string;
  updated_at: string;
}

interface IdempotencyDataRow {
  api: string;
  key: string;
  request_hash: string;
  response: Record<string, unknown>;
  created_at: string;
}

interface ReceiptsDataRow {
  id: string;
  api: string;
  ref_id: string;
  status: string;
  payload: Record<string, unknown>;
  created_at: string;
}

interface OutboxDataRow {
  id: string;
  api: string;
  topic: string;
  payload: Record<string, unknown>;
  created_at: string;
}

const KIND_UOM = 'master.uom';
const KIND_EVIDENCE = 'master.evidence';
const KIND_POLICY = 'master.policy';
const KIND_RECEIPT = 'master.receipt';
const KIND_OUTBOX = 'master.outbox';

function toIso(value: string | Date): string {
  return typeof value === 'string' ? value : value.toISOString();
}

function asRecord(value: unknown): Record<string, unknown> {
  if (value == null || typeof value !== 'object' || Array.isArray(value)) {
    return {};
  }
  return value as Record<string, unknown>;
}

function readString(source: Record<string, unknown>, key: string): string {
  const v = source[key];
  return typeof v === 'string' ? v : '';
}

function readNumber(source: Record<string, unknown>, key: string): number {
  const v = source[key];
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

function rowToUom(row: RecordsDataRow): UomRecord {
  const data = asRecord(row.data);
  const statusRaw = readString(data, 'status');
  const status: UomRecord['status'] =
    statusRaw === 'active' || statusRaw === 'archived' ? statusRaw : 'draft';
  return {
    id: row.id,
    code: readString(data, 'code'),
    name: readString(data, 'name'),
    precision: readNumber(data, 'precision'),
    status,
    version: row.version,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

function uomToData(record: UomRecord): Record<string, unknown> {
  return {
    code: record.code,
    name: record.name,
    precision: record.precision,
    status: record.status,
  };
}

function rowToEvidence(row: RecordsDataRow): EvidenceRecord {
  const data = asRecord(row.data);
  return {
    id: row.id,
    refType: readString(data, 'refType'),
    refId: readString(data, 'refId'),
    payload: asRecord(data['payload']),
    version: row.version,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

function evidenceToData(record: EvidenceRecord): Record<string, unknown> {
  return {
    refType: record.refType,
    refId: record.refId,
    payload: record.payload,
  };
}

function rowToPolicy(row: RecordsDataRow): PolicyRecord {
  const data = asRecord(row.data);
  return {
    id: row.id,
    code: readString(data, 'code'),
    rules: asRecord(data['rules']),
    version: row.version,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

function policyToData(record: PolicyRecord): Record<string, unknown> {
  return {
    code: record.code,
    rules: record.rules,
  };
}

function rowToIdempotency(row: IdempotencyDataRow): IdempotencyRecord {
  return {
    key: row.key,
    api: row.api,
    requestHash: row.request_hash,
    response: asRecord(row.response),
    createdAt: toIso(row.created_at),
  };
}

function rowToReceipt(row: ReceiptsDataRow): ReceiptRecord {
  return {
    id: row.id,
    api: row.api,
    refId: row.ref_id,
    status: row.status,
    payload: asRecord(row.payload),
    createdAt: toIso(row.created_at),
  };
}

function rowToOutbox(row: OutboxDataRow): OutboxRecord {
  return {
    id: row.id,
    api: row.api,
    topic: row.topic,
    payload: asRecord(row.payload),
    createdAt: toIso(row.created_at),
  };
}

async function loadRecord(
  client: PoolClient,
  kind: string,
  id: string,
): Promise<RecordsDataRow | null> {
  const res = await client.query<RecordsDataRow>(
    'SELECT id, kind, data, version, created_at, updated_at FROM records_data WHERE kind = $1 AND id = $2',
    [kind, id],
  );
  return res.rows.length > 0 ? res.rows[0] : null;
}

async function insertRecord(
  client: PoolClient,
  kind: string,
  id: string,
  data: Record<string, unknown>,
  now: string,
): Promise<RecordsDataRow> {
  const res = await client.query<RecordsDataRow>(
    'INSERT INTO records_data (id, kind, data, version, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id, kind, data, version, created_at, updated_at',
    [id, kind, data, 1, now, now],
  );
  return res.rows[0];
}

async function casUpdateRecord(
  client: PoolClient,
  kind: string,
  id: string,
  data: Record<string, unknown>,
  expectedVersion: number,
  now: string,
): Promise<boolean> {
  const res = await client.query(
    'UPDATE records_data SET data = $1, version = version + 1, updated_at = $2 WHERE kind = $3 AND id = $4 AND version = $5',
    [data, now, kind, id, expectedVersion],
  );
  return (res.rowCount ?? 0) > 0;
}

export const createMasterUomCreateDraftPgRepo = definePgRepo<MasterUomCreateDraftRepo>(
  (deps: PgRepoDeps): MasterUomCreateDraftRepo => {
    const pool: Pool = deps.pool;
    const now = (): string => deps.now().toISOString();

    const uomRepository: MasterUomCreateDraftRepo['uomRepository'] = {
      async get(id: string): Promise<UomRecord | null> {
        const client = await pool.connect();
        try {
          const row = await loadRecord(client, KIND_UOM, id);
          return row ? rowToUom(row) : null;
        } finally {
          client.release();
        }
      },
      async insert(record: UomRecord): Promise<UomRecord> {
        const client = await pool.connect();
        try {
          const ts = now();
          const row = await insertRecord(client, KIND_UOM, record.id, uomToData(record), ts);
          return rowToUom(row);
        } finally {
          client.release();
        }
      },
      async updateWithVersion(record: UomRecord, expectedVersion: number): Promise<boolean> {
        const client = await pool.connect();
        try {
          return await casUpdateRecord(
            client,
            KIND_UOM,
            record.id,
            uomToData(record),
            expectedVersion,
            now(),
          );
        } finally {
          client.release();
        }
      },
    };

    const evidenceRepository: MasterUomCreateDraftRepo['evidenceRepository'] = {
      async get(id: string): Promise<EvidenceRecord | null> {
        const client = await pool.connect();
        try {
          const row = await loadRecord(client, KIND_EVIDENCE, id);
          return row ? rowToEvidence(row) : null;
        } finally {
          client.release();
        }
      },
      async insert(record: EvidenceRecord): Promise<EvidenceRecord> {
        const client = await pool.connect();
        try {
          const ts = now();
          const row = await insertRecord(client, KIND_EVIDENCE, record.id, evidenceToData(record), ts);
          return rowToEvidence(row);
        } finally {
          client.release();
        }
      },
      async updateWithVersion(record: EvidenceRecord, expectedVersion: number): Promise<boolean> {
        const client = await pool.connect();
        try {
          return await casUpdateRecord(
            client,
            KIND_EVIDENCE,
            record.id,
            evidenceToData(record),
            expectedVersion,
            now(),
          );
        } finally {
          client.release();
        }
      },
    };

    const policyRepository: MasterUomCreateDraftRepo['policyRepository'] = {
      async get(id: string): Promise<PolicyRecord | null> {
        const client = await pool.connect();
        try {
          const row = await loadRecord(client, KIND_POLICY, id);
          return row ? rowToPolicy(row) : null;
        } finally {
          client.release();
        }
      },
      async insert(record: PolicyRecord): Promise<PolicyRecord> {
        const client = await pool.connect();
        try {
          const ts = now();
          const row = await insertRecord(client, KIND_POLICY, record.id, policyToData(record), ts);
          return rowToPolicy(row);
        } finally {
          client.release();
        }
      },
      async updateWithVersion(record: PolicyRecord, expectedVersion: number): Promise<boolean> {
        const client = await pool.connect();
        try {
          return await casUpdateRecord(
            client,
            KIND_POLICY,
            record.id,
            policyToData(record),
            expectedVersion,
            now(),
          );
        } finally {
          client.release();
        }
      },
    };

    const idempotencyStore: MasterUomCreateDraftRepo['idempotencyStore'] = {
      async get(api: string, key: string): Promise<IdempotencyRecord | null> {
        const client = await pool.connect();
        try {
          const res = await client.query<IdempotencyDataRow>(
            'SELECT api, key, request_hash, response, created_at FROM idempotency_data WHERE api = $1 AND key = $2',
            [api, key],
          );
          return res.rows.length > 0 ? rowToIdempotency(res.rows[0]) : null;
        } finally {
          client.release();
        }
      },
      async put(record: IdempotencyRecord): Promise<IdempotencyRecord> {
        const client = await pool.connect();
        try {
          const ts = now();
          const res = await client.query<IdempotencyDataRow>(
            'INSERT INTO idempotency_data (api, key, request_hash, response, created_at) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (api, key) DO UPDATE SET request_hash = EXCLUDED.request_hash, response = EXCLUDED.response RETURNING api, key, request_hash, response, created_at',
            [record.api, record.key, record.requestHash, record.response, ts],
          );
          return rowToIdempotency(res.rows[0]);
        } finally {
          client.release();
        }
      },
    };

    const receipts: MasterUomCreateDraftRepo['receipts'] = {
      async get(id: string): Promise<ReceiptRecord | null> {
        const client = await pool.connect();
        try {
          const res = await client.query<ReceiptsDataRow>(
            'SELECT id, api, ref_id, status, payload, created_at FROM receipts_data WHERE id = $1',
            [id],
          );
          return res.rows.length > 0 ? rowToReceipt(res.rows[0]) : null;
        } finally {
          client.release();
        }
      },
      async insert(record: ReceiptRecord): Promise<ReceiptRecord> {
        const client = await pool.connect();
        try {
          const ts = now();
          const res = await client.query<ReceiptsDataRow>(
            'INSERT INTO receipts_data (id, api, ref_id, status, payload, created_at) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id, api, ref_id, status, payload, created_at',
            [record.id, record.api, record.refId, record.status, record.payload, ts],
          );
          return rowToReceipt(res.rows[0]);
        } finally {
          client.release();
        }
      },
    };

    const outbox: MasterUomCreateDraftRepo['outbox'] = {
      async insert(record: OutboxRecord): Promise<OutboxRecord> {
        const client = await pool.connect();
        try {
          const ts = now();
          const res = await client.query<OutboxDataRow>(
            'INSERT INTO outbox_data (id, api, topic, payload, created_at) VALUES ($1, $2, $3, $4, $5) RETURNING id, api, topic, payload, created_at',
            [record.id, record.api, record.topic, record.payload, ts],
          );
          return rowToOutbox(res.rows[0]);
        } finally {
          client.release();
        }
      },
    };

    return {
      async isAccessibleRevision(revisionId: string): Promise<boolean> {
        if (typeof revisionId !== 'string' || revisionId.length === 0) {
          return false;
        }
        const client = await pool.connect();
        try {
          const res = await client.query<{ id: string }>(
            'SELECT id FROM records_data WHERE kind = $1 AND id = $2',
            [KIND_UOM, revisionId],
          );
          return res.rows.length > 0;
        } finally {
          client.release();
        }
      },
      uomRepository,
      evidenceRepository,
      policyRepository,
      idempotencyStore,
      receipts,
      outbox,
    };
  },
);

export function newDraftId(): string {
  return randomUUID();
}
