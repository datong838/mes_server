import type { BackupManifest, ShardId, TenantId } from './backup.js';

/**
 * Restore flow (strict ordering):
 *   1. blocked      - all writes blocked, new restore epoch allocated
 *   2. reconcile    - reconcile control plane + shard restore points
 *   3. rebuild      - rebuild projections from restored data
 *   4. newEpoch     - assign a fresh restore epoch (never reuse old epoch)
 *   5. openWrites   - open writes per tenant, one tenant at a time
 *
 * Safety rules:
 *  - flipping tenant_route to active alone MUST NOT open writes.
 *  - if control plane and shard restore points differ, direct open is refused.
 */

export type RestorePhase = 'blocked' | 'reconcile' | 'rebuild' | 'newEpoch' | 'openWrites' | 'done';

export interface TenantRoute {
  tenantId: TenantId;
  shardId: ShardId;
  status: 'active' | 'blocked';
}

export interface RestoreState {
  backupId: string;
  phase: RestorePhase;
  /** epoch in effect before restore */
  previousEpoch: number;
  /** new epoch allocated for this restore; null until newEpoch phase */
  restoreEpoch: number | null;
  /** tenants whose writes are open */
  openTenants: TenantId[];
  /** tenants still blocked */
  blockedTenants: TenantId[];
  /** whether control plane and shard restore points agree */
  restorePointsAligned: boolean;
}

export interface RestoreDeps {
  now?: () => number;
  /** allocates a fresh epoch strictly greater than the given previous epoch */
  allocateEpoch: (previousEpoch: number) => Promise<number>;
  /** blocks all writes globally (fence) */
  blockAllWrites: (backupId: string) => Promise<void>;
  /** reconciles control plane and shard restore points; returns alignment */
  reconcile: (manifest: BackupManifest) => Promise<{ aligned: boolean }>;
  /** rebuilds projections from restored data */
  rebuildProjections: (manifest: BackupManifest) => Promise<void>;
  /** applies the new restore epoch to control plane */
  applyEpoch: (epoch: number) => Promise<void>;
  /** updates tenant_route status; does NOT open writes by itself */
  setTenantRouteStatus: (tenantId: TenantId, status: 'active' | 'blocked') => Promise<void>;
  /** opens writes for a single tenant under the given epoch */
  openTenantWrites: (tenantId: TenantId, epoch: number) => Promise<void>;
  /** persists restore state */
  saveState: (state: RestoreState) => Promise<void>;
}

export type RestoreErrorCode =
  | 'INVALID_ARGUMENT'
  | 'RESTORE_POINTS_MISALIGNED'
  | 'INVALID_PHASE'
  | 'EPOCH_NOT_ADVANCED';

export class RestoreError extends Error {
  readonly code: RestoreErrorCode;
  constructor(code: RestoreErrorCode, message: string) {
    super(message);
    this.name = 'RestoreError';
    this.code = code;
  }
}

function assertManifest(manifest: BackupManifest): void {
  if (manifest == null || typeof manifest !== 'object') {
    throw new RestoreError('INVALID_ARGUMENT', 'manifest must be an object');
  }
  if (typeof manifest.backupId !== 'string' || manifest.backupId === '') {
    throw new RestoreError('INVALID_ARGUMENT', 'manifest.backupId is required');
  }
  if (manifest.controlPlane == null || typeof manifest.controlPlane !== 'object') {
    throw new RestoreError('INVALID_ARGUMENT', 'manifest.controlPlane is required');
  }
  if (!Array.isArray(manifest.shards)) {
    throw new RestoreError('INVALID_ARGUMENT', 'manifest.shards must be an array');
  }
}

function collectTenants(manifest: BackupManifest): TenantId[] {
  const tenants = new Set<TenantId>();
  for (const tenantId of Object.keys(manifest.controlPlane.tenantRoute)) {
    tenants.add(tenantId);
  }
  return Array.from(tenants);
}

/**
 * Runs the full restore sequence. Returns the final state.
 * Refuses to open writes when restore points are misaligned.
 */
export async function restoreBackup(deps: RestoreDeps, manifest: BackupManifest): Promise<RestoreState> {
  assertManifest(manifest);

  const tenants = collectTenants(manifest);
  const previousEpoch = manifest.controlPlane.epoch;

  // Phase 1: blocked
  await deps.blockAllWrites(manifest.backupId);
  let state: RestoreState = {
    backupId: manifest.backupId,
    phase: 'blocked',
    previousEpoch,
    restoreEpoch: null,
    openTenants: [],
    blockedTenants: [...tenants],
    restorePointsAligned: false,
  };
  await deps.saveState(state);

  // Phase 2: reconcile
  const { aligned } = await deps.reconcile(manifest);
  state = { ...state, phase: 'reconcile', restorePointsAligned: aligned };
  await deps.saveState(state);

  if (!aligned) {
    throw new RestoreError(
      'RESTORE_POINTS_MISALIGNED',
      'control plane and shard restore points differ; refusing to open writes',
    );
  }

  // Phase 3: rebuild projections
  await deps.rebuildProjections(manifest);
  state = { ...state, phase: 'rebuild' };
  await deps.saveState(state);

  // Phase 4: new restore epoch (must strictly advance)
  const restoreEpoch = await deps.allocateEpoch(previousEpoch);
  if (!Number.isFinite(restoreEpoch) || restoreEpoch <= previousEpoch) {
    throw new RestoreError(
      'EPOCH_NOT_ADVANCED',
      `restore epoch ${restoreEpoch} must be greater than previous epoch ${previousEpoch}`,
    );
  }
  await deps.applyEpoch(restoreEpoch);
  state = { ...state, phase: 'newEpoch', restoreEpoch };
  await deps.saveState(state);

  // Phase 5: open writes per tenant, one at a time.
  // Flipping tenant_route to active alone does not open writes; openTenantWrites is required.
  const openTenants: TenantId[] = [];
  const blockedTenants: TenantId[] = [];
  for (const tenantId of tenants) {
    await deps.setTenantRouteStatus(tenantId, 'active');
    await deps.openTenantWrites(tenantId, restoreEpoch);
    openTenants.push(tenantId);
  }

  state = {
    ...state,
    phase: 'done',
    openTenants,
    blockedTenants,
  };
  await deps.saveState(state);

  return state;
}

/**
 * Attempts to open writes for a tenant. Refuses unless the restore has reached
 * the newEpoch phase and restore points are aligned. Merely setting tenant_route
 * to active is not sufficient.
 */
export async function openTenantWritesAfterRestore(
  deps: RestoreDeps,
  state: RestoreState,
  tenantId: TenantId,
): Promise<RestoreState> {
  if (state.phase !== 'newEpoch' && state.phase !== 'openWrites' && state.phase !== 'done') {
    throw new RestoreError('INVALID_PHASE', `cannot open writes in phase ${state.phase}`);
  }
  if (!state.restorePointsAligned) {
    throw new RestoreError('RESTORE_POINTS_MISALIGNED', 'restore points are not aligned');
  }
  if (state.restoreEpoch === null) {
    throw new RestoreError('INVALID_PHASE', 'restore epoch has not been allocated');
  }
  if (state.openTenants.includes(tenantId)) {
    return state;
  }

  await deps.setTenantRouteStatus(tenantId, 'active');
  await deps.openTenantWrites(tenantId, state.restoreEpoch);

  const openTenants = [...state.openTenants, tenantId];
  const blockedTenants = state.blockedTenants.filter((t) => t !== tenantId);
  const next: RestoreState = { ...state, openTenants, blockedTenants };
  await deps.saveState(next);
  return next;
}
