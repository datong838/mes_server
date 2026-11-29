/**
 * quality.reverseExemptQuantity.pg-repo.ts —— 冲销豁免数量（commitReversal）。
 *
 * kind（见 `src/db/entity-kinds.json`）：
 *   · idempotency → `idempotency:quality.reverseExemptQuantity`（K1，整条 replace）
 *   · 冲销事务写 4 张通用表：records_data / outbox_data / receipts_data / idempotency_data
 *     —— 不新建专用表。
 *
 * commitReversal 在单事务内：
 *   ① 对 control / approvalBinding 做业务版本 CAS（K2 共享实体，禁止整条覆盖）
 *   ② 写负数冲销记录（useReversal / releaseReversal / resolution）
 *   ③ 关联原单（inventoryBalance / dimensionBalance / availabilityState）并推进版本
 *   ④ 写 outbox 事件
 * 业务结果用返回值（版本号），只有基础设施/契约破坏才 throw repoErrors.*。
 */
import { createJsonStore } from '../../db/json-store.js';
import {
  definePgRepo,
  withTx,
  repoErrors,
  type PgRepoDeps,
} from '../../db/pg-repo.contract.js';
import type {
  CommitReversalInput,
  CommitReversalOutput,
  IdempotencyRecord,
  ReverseExemptQuantityRepo,
} from './quality.reverseExemptQuantity.handler.js';

const KIND = {
  idempotency: 'idempotency:quality.reverseExemptQuantity',
  control: 'qualityExemptionBasisControl',
  approvalBinding: 'approvalCommandBinding',
  useReversal: 'qualityExemptionUseReversal',
  releaseReversal: 'qualityExemptionReleaseReversal',
  resolution: 'qualityExemptionResolution',
  inventoryBalance: 'inventoryBalance',
  inventoryDimensionBalance: 'inventoryDimensionBalance',
  inventoryAvailabilityState: 'inventoryDimensionAvailabilityState',
  outbox: 'outbox',
} as const;

interface VersionedDoc {
  id: string;
  version: string;
  [key: string]: unknown;
}

function toVersionString(v: bigint): string {
  return v.toString();
}

function parseVersionString(v: string): bigint {
  try {
    return BigInt(v);
  } catch {
    return 0n;
  }
}

export const createQualityReverseExemptQuantityPgRepo = definePgRepo<ReverseExemptQuantityRepo>(
  (deps: PgRepoDeps) => {
    const store = createJsonStore({ db: deps.pool, tenantId: deps.tenantId, now: deps.now });

    return {
      async findIdempotencyRecord(key: string): Promise<IdempotencyRecord | undefined> {
        const row = await store.get<IdempotencyRecord>(KIND.idempotency, key);
        return row?.doc;
      },

      async saveIdempotencyRecord(record: IdempotencyRecord): Promise<void> {
        await store.put(KIND.idempotency, record.key, record);
      },

      async commitReversal(input: CommitReversalInput): Promise<CommitReversalOutput> {
        return withTx(deps.pool, async (client) => {
          const txStore = createJsonStore({
            db: client,
            tenantId: deps.tenantId,
            now: deps.now,
          });

          // ① control 业务版本 CAS
          const controlRow = await txStore.get<VersionedDoc>(KIND.control, input.controlId);
          if (controlRow === undefined) {
            throw repoErrors.notFound('qualityExemptionBasisControl', input.controlId);
          }
          const controlExpected = toVersionString(input.expectedControlVersion);
          if (controlRow.doc.version !== controlExpected) {
            throw repoErrors.versionConflict(
              'qualityExemptionBasisControl',
              input.controlId,
              controlExpected,
              controlRow.doc.version,
            );
          }
          const nextControlVersion = toVersionString(input.expectedControlVersion + 1n);
          const patchedControl = await txStore.patch<VersionedDoc>(
            KIND.control,
            input.controlId,
            controlExpected,
            (current) => ({ ...current, version: nextControlVersion }),
          );
          if (patchedControl === undefined) {
            throw repoErrors.versionConflict(
              'qualityExemptionBasisControl',
              input.controlId,
              controlExpected,
              controlRow.doc.version,
            );
          }

          // ② approvalBinding 业务版本 CAS
          const bindingRow = await txStore.get<VersionedDoc>(
            KIND.approvalBinding,
            input.approvalBindingId,
          );
          if (bindingRow === undefined) {
            throw repoErrors.notFound('approvalCommandBinding', input.approvalBindingId);
          }
          const bindingExpected = toVersionString(input.expectedApprovalBindingVersion);
          if (bindingRow.doc.version !== bindingExpected) {
            throw repoErrors.versionConflict(
              'approvalCommandBinding',
              input.approvalBindingId,
              bindingExpected,
              bindingRow.doc.version,
            );
          }
          const nextBindingVersion = toVersionString(input.expectedApprovalBindingVersion + 1n);
          const patchedBinding = await txStore.patch<VersionedDoc>(
            KIND.approvalBinding,
            input.approvalBindingId,
            bindingExpected,
            (current) => ({ ...current, version: nextBindingVersion }),
          );
          if (patchedBinding === undefined) {
            throw repoErrors.versionConflict(
              'approvalCommandBinding',
              input.approvalBindingId,
              bindingExpected,
              bindingRow.doc.version,
            );
          }

          // ③ 写负数冲销记录（关联原单）
          const quantityMicro = input.quantityMicro;
          const negativeQuantityMicro = quantityMicro > 0n ? -quantityMicro : quantityMicro;

          await txStore.insert<VersionedDoc>(KIND.useReversal, input.artifacts.useReversalId, {
            id: input.artifacts.useReversalId,
            version: '1',
            controlId: input.controlId,
            approvalBindingId: input.approvalBindingId,
            quantityMicro: negativeQuantityMicro.toString(),
            reversal: true,
          });

          if (input.artifacts.releaseReversalId !== null) {
            await txStore.insert<VersionedDoc>(
              KIND.releaseReversal,
              input.artifacts.releaseReversalId,
              {
                id: input.artifacts.releaseReversalId,
                version: '1',
                controlId: input.controlId,
                approvalBindingId: input.approvalBindingId,
                quantityMicro: negativeQuantityMicro.toString(),
                reversal: true,
              },
            );
          }

          await txStore.insert<VersionedDoc>(KIND.resolution, input.artifacts.resolutionId, {
            id: input.artifacts.resolutionId,
            version: '1',
            controlId: input.controlId,
            useReversalId: input.artifacts.useReversalId,
            releaseReversalId: input.artifacts.releaseReversalId,
            quantityMicro: negativeQuantityMicro.toString(),
          });

          // ④ 关联原单：inventoryBalance / dimensionBalance / availabilityState 版本推进
          const balanceRow = await txStore.get<VersionedDoc>(
            KIND.inventoryBalance,
            input.artifacts.inventoryBalanceId,
          );
          if (balanceRow === undefined) {
            throw repoErrors.notFound('inventoryBalance', input.artifacts.inventoryBalanceId);
          }
          const balanceExpected = balanceRow.doc.version;
          const nextBalanceVersion = toVersionString(parseVersionString(balanceExpected) + 1n);
          const patchedBalance = await txStore.patch<VersionedDoc>(
            KIND.inventoryBalance,
            input.artifacts.inventoryBalanceId,
            balanceExpected,
            (current) => ({ ...current, version: nextBalanceVersion }),
          );
          if (patchedBalance === undefined) {
            throw repoErrors.versionConflict(
              'inventoryBalance',
              input.artifacts.inventoryBalanceId,
              balanceExpected,
              balanceRow.doc.version,
            );
          }

          const dimRow = await txStore.get<VersionedDoc>(
            KIND.inventoryDimensionBalance,
            input.artifacts.inventoryDimensionBalanceId,
          );
          if (dimRow === undefined) {
            throw repoErrors.notFound(
              'inventoryDimensionBalance',
              input.artifacts.inventoryDimensionBalanceId,
            );
          }
          const dimExpected = dimRow.doc.version;
          const nextDimVersion = toVersionString(parseVersionString(dimExpected) + 1n);
          const patchedDim = await txStore.patch<VersionedDoc>(
            KIND.inventoryDimensionBalance,
            input.artifacts.inventoryDimensionBalanceId,
            dimExpected,
            (current) => ({ ...current, version: nextDimVersion }),
          );
          if (patchedDim === undefined) {
            throw repoErrors.versionConflict(
              'inventoryDimensionBalance',
              input.artifacts.inventoryDimensionBalanceId,
              dimExpected,
              dimRow.doc.version,
            );
          }

          const stateRow = await txStore.get<VersionedDoc>(
            KIND.inventoryAvailabilityState,
            input.artifacts.inventoryAvailabilityStateId,
          );
          if (stateRow === undefined) {
            throw repoErrors.notFound(
              'inventoryDimensionAvailabilityState',
              input.artifacts.inventoryAvailabilityStateId,
            );
          }
          const stateExpected = stateRow.doc.version;
          const nextStateVersion = toVersionString(parseVersionString(stateExpected) + 1n);
          const patchedState = await txStore.patch<VersionedDoc>(
            KIND.inventoryAvailabilityState,
            input.artifacts.inventoryAvailabilityStateId,
            stateExpected,
            (current) => ({ ...current, version: nextStateVersion }),
          );
          if (patchedState === undefined) {
            throw repoErrors.versionConflict(
              'inventoryDimensionAvailabilityState',
              input.artifacts.inventoryAvailabilityStateId,
              stateExpected,
              stateRow.doc.version,
            );
          }

          // ⑤ outbox 事件
          await txStore.insert<VersionedDoc>(KIND.outbox, input.artifacts.resolutionId, {
            id: input.artifacts.resolutionId,
            version: '1',
            eventType: 'quality.exemption.quantity.reversed',
            controlId: input.controlId,
            approvalBindingId: input.approvalBindingId,
            quantityMicro: negativeQuantityMicro.toString(),
          });

          return {
            controlVersion: input.expectedControlVersion + 1n,
            approvalBindingVersion: input.expectedApprovalBindingVersion + 1n,
            inventoryBalanceVersion: parseVersionString(nextBalanceVersion),
            inventoryDimensionBalanceVersion: parseVersionString(nextDimVersion),
            inventoryAvailabilityStateVersion: parseVersionString(nextStateVersion),
          };
        });
      },
    };
  },
);
