# 分区归档保留政策（partition.archive / M-infra）

本文件定义分区归档的保留义务判定、摘除（DETACH）执行流程与历史可读性保证。
实现见 `detach.ts`，单测见 `detach.test.ts`。

## 1. 最高原则：不得按“年限到”直接 DROP

分区到达范围上界（rangeTo 过期）只代表“可以进入摘除评审”，不代表可以删除。
任何分区在 DETACH / DROP 之前必须通过以下三道闸门，任何一道不通过即拒绝（抛出带错误码的 ArchiveError）：

| 闸门 | 判定 | 拒绝错误码 |
| --- | --- | --- |
| 保留义务 retention | 存在 retainUntil > now 的保留政策 | RETENTION_NOT_MET |
| 未完成业务 open business | 存在 blocking = true 的在途事实（未结清账本、未对账、未完成重算） | OPEN_BUSINESS_PRESENT |
| 入向 FK inbound fk | 存在 detachable = false 的外键指向父表 | INBOUND_FK_PRESENT |

只有三道闸门全部通过，才生成 DETACH CONCURRENTLY 步骤。

## 2. DETACH 执行约束

- 不得在事务块内执行 DETACH CONCURRENTLY：`inTransaction = true` 时直接拒绝，错误码 INSIDE_TRANSACTION_BLOCK。
- 父表存在 DEFAULT 分区时不得摘除：错误码 DEFAULT_PARTITION_PRESENT（否则 PG 在 attach/detach 时需要扫描 DEFAULT 分区做约束校验，代价与锁风险不可接受）。DEFAULT 分区必须先由人工评审移除后再走本流程。
- 摘除使用 CONCURRENTLY，避免长时间 ACCESS EXCLUSIVE 锁；执行器失败统一包装为 EXECUTION_FAILED。
- 分区已归档（archived = true）或账本中已存在摘除记录时，流程降级为幂等空操作（ALREADY_ARCHIVED），不重复调用执行器。

## 3. 跨表同期归档：按依赖图评审，串行摘除

同一归档批次涉及多张表时（例如 ledger 与 ledger_line）：

1. 依赖边必须显式标注 `reviewed = true`；存在未评审边 → UNREVIEWED_DEPENDENCY，整批拒绝。
2. 依赖图必须无环；有环 → DEPENDENCY_CYCLE，整批拒绝（不猜测顺序）。
3. 通过评审后按拓扑序串行执行（`concurrent: false`），被依赖表先摘除，依赖表后摘除。禁止自动并发摘除。
4. 每张表仍分别独立走第 1、2 节的闸门判定；任一张表失败则整批停止。

## 4. 摘除后的可读性：历史查询与账本重建

- DETACH 后父表查询不再返回该分区历史（父表只剩未摘除分区的事实）。
- 归档账本（ArchiveLedgerEntry）记录 tenantId / parentTable / partition / detachedAt / requestId，键为 tenant::parent::partition。
- 历史查询必须带 tenant + 锚（anchor）：缺失 tenant → MISSING_TENANT_KEY；缺失 anchor → MISSING_ANCHOR。
- 历史查询按 tenant + anchor 定位候选分区列表（partitionCandidates），做分区裁剪（partition-pruned-by-tenant-anchor），并包含已归档分区（includesDetached = true）。
- 禁止无键全分区扫描：partitionCandidates = ALL 或空列表 → FULL_SCAN_FORBIDDEN。
- 因此“父表可见事实 + 归档分区事实”可完整重建账本，事实不丢失。

## 5. 验收对照

- G0：保留政策（本文件）+ 摘除执行器（detach.ts）+ 单测（detach.test.ts）。
- G1：三道闸门、跨表依赖图评审串行、事务块内 DETACH 拦截、DEFAULT 分区拦截、tenant+锚 历史可读与全扫描拦截，均在 detach.test.ts 覆盖。
