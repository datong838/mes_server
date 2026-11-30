import { randomUUID } from 'node:crypto';

/**
 * Shard backup module.
 *
 * A backup captures:
 *  - control plane snapshot (routing table, epochs, fences)
 *  - per-shard snapshots (each with its own restore point)
 *  - object files (blobs referenced by shards)
 *  - an idempotent receipt keyed by an idempotency key
 */

export type ShardId = string;
export type TenantId = string;

export interface ControlPlaneSnapshot {
  /** monotonically increasing epoch of the control plane */
  epoch: number;
  /** restore point (ms since epoch) of the control plane snapshot */
  restorePoint: number;
  /** routing table: tenant -> shard */
  tenantRoute: Record<TenantId, ShardId>;
  /** fence tokens per shard, used to reject stale writers */
  fences: Record<ShardId, number>;
}

export interface ShardSnapshot {
  shardId: ShardId;
  /** restore point (ms since epoch) of this shard snapshot */
  restorePoint: number;
  /** fence token captured with the snapshot */
  fence: number;
  /** object file ids referenced by this shard */
  objectFileIds: string[];
}

export interface ObjectFileRecord {
  id: string;
  size: number;
  checksum: string;
}

export interface BackupManifest {
  backupId: string;
  createdAt: number;
  controlPlane: ControlPlaneSnapshot;
  shards: ShardSnapshot[];
  objectFiles: ObjectFileRecord[];
}

export interface BackupReceipt {
  backupId: string;
  idempotencyKey: string;
  createdAt: number;
  /** true when this call reused an existing receipt */
  replayed: boolean;
}

export interface BackupRequest {
  idempotencyKey: string;
  /** optional explicit restore point; defaults to now */
  restorePoint?: number;
}

export interface BackupDeps {
  now?: () => number;
  newId?: () => string;
  /** reads the current control plane snapshot */
  readControlPlane: (restorePoint: number) => Promise<ControlPlaneSnapshot>;
  /** lists shard ids known to the control plane */
  listShards: () => Promise<ShardId[]>;
  /** reads a single shard snapshot at the given restore point */
  readShard: (shardId: ShardId, restorePoint: number) => Promise<ShardSnapshot>;
  /** reads object file metadata by id */
  readObjectFile: (id: string) => Promise<ObjectFileRecord | null>;
  /** persists the manifest */
  saveManifest: (manifest: BackupManifest) => Promise<void>;
  /** looks up an existing receipt by idempotency key */
  findReceipt: (idempotencyKey: string) => Promise<BackupReceipt | null>;
  /** persists a receipt */
  saveReceipt: (receipt: BackupReceipt) => Promise<void>;
}

export type BackupErrorCode =
  | 'INVALID_ARGUMENT'
  | 'CONTROL_PLANE_UNAVAILABLE'
  | 'SHARD_UNAVAILABLE'
  | 'OBJECT_FILE_MISSING';

export class BackupError extends Error {
  readonly code: BackupErrorCode;
  constructor(code: BackupErrorCode, message: string) {
    super(message);
    this.name = 'BackupError';
    this.code = code;
  }
}

function assertBackupRequest(req: BackupRequest): void {
  if (req == null || typeof req !== 'object') {
    throw new BackupError('INVALID_ARGUMENT', 'request must be an object');
  }
  if (typeof req.idempotencyKey !== 'string' || req.idempotencyKey.trim() === '') {
    throw new BackupError('INVALID_ARGUMENT', 'idempotencyKey is required');
  }
  if (req.restorePoint !== undefined) {
    if (typeof req.restorePoint !== 'number' || !Number.isFinite(req.restorePoint) || req.restorePoint < 0) {
      throw new BackupError('INVALID_ARGUMENT', 'restorePoint must be a non-negative finite number');
    }
  }
}

/**
 * Creates a backup covering control plane, all shards and object files.
 * Idempotent: repeated calls with the same idempotencyKey return the stored receipt.
 */
export async function createBackup(deps: BackupDeps, req: BackupRequest): Promise<BackupReceipt> {
  assertBackupRequest(req);

  const now = deps.now ?? Date.now;
  const newId = deps.newId ?? randomUUID;

  const existing = await deps.findReceipt(req.idempotencyKey);
  if (existing !== null) {
    return { ...existing, replayed: true };
  }

  const restorePoint = req.restorePoint ?? now();

  let controlPlane: ControlPlaneSnapshot;
  try {
    controlPlane = await deps.readControlPlane(restorePoint);
  } catch (err) {
    throw new BackupError(
      'CONTROL_PLANE_UNAVAILABLE',
      `failed to read control plane: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const shardIds = await deps.listShards();
  const shards: ShardSnapshot[] = [];
  const objectFileIds = new Set<string>();

  for (const shardId of shardIds) {
    let snapshot: ShardSnapshot;
    try {
      snapshot = await deps.readShard(shardId, restorePoint);
    } catch (err) {
      throw new BackupError(
        'SHARD_UNAVAILABLE',
        `failed to read shard ${shardId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    shards.push(snapshot);
    for (const id of snapshot.objectFileIds) {
      objectFileIds.add(id);
    }
  }

  const objectFiles: ObjectFileRecord[] = [];
  for (const id of objectFileIds) {
    const record = await deps.readObjectFile(id);
    if (record === null) {
      throw new BackupError('OBJECT_FILE_MISSING', `object file ${id} not found`);
    }
    objectFiles.push(record);
  }

  const createdAt = now();
  const manifest: BackupManifest = {
    backupId: newId(),
    createdAt,
    controlPlane,
    shards,
    objectFiles,
  };

  await deps.saveManifest(manifest);

  const receipt: BackupReceipt = {
    backupId: manifest.backupId,
    idempotencyKey: req.idempotencyKey,
    createdAt,
    replayed: false,
  };
  await deps.saveReceipt(receipt);

  return receipt;
}
