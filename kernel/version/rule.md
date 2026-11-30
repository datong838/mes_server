# Z1 · 版本规则（Version Rule）

模块 `K-OBJ` · 域 `kernel` · 卡号 `T-Z1-version-rule`

可执行实现：`cloud/kernel/version/guard.ts`（纯函数、无副作用、无外部依赖）。
本文件的每条规则 VR-x 在 `guard.ts` 中都有同名注释与对应错误码，便于审计与回归测试。

---

## 0. 术语

- **对象（Object）**：`cloud/kernel/objects` 中定义的五类实体之一，拥有稳定的 `objectId`。
- **版本（Version）**：对象的一次不可变快照，由 `(objectId, version)` 唯一确定。
- **链（Chain）**：同一个对象所有版本的线性序列，从版本 `1` 开始，连续无空洞。
- **头（Head）**：链中版本号最大的那个版本，是唯一允许被继续扩展的版本。

---

## VR-1 版本号

- 版本号是**正整数**，从 `1` 开始，连续递增，**不允许空洞**。
- 同一个 `objectId` 内版本号**唯一**；跨对象互不影响。
- 已分配的版本号**不可回收、不可复用**，即使该版本被作废（`revoked`）。
- 实现约束：`typeof version === number` 且 `Number.isInteger(version)` 且 `version >= 1`。

错误码：`VR_INVALID_VERSION`、`VR_VERSION_GAP`。

---

## VR-2 状态机

状态枚举：`draft | active | superseded | revoked`

| from / to | draft | active | superseded | revoked |
| --- | --- | --- | --- | --- |
| draft | 非法 | 允许 | 非法 | 允许 |
| active | 非法 | 非法 | 允许 | 允许 |
| superseded | 非法 | 非法 | 非法 | 非法 |
| revoked | 非法 | 非法 | 非法 | 非法 |

- `superseded` 与 `revoked` 是**终态**，不可再迁移。
- 自迁移（`from === to`）一律视为非法。

错误码：`VR_INVALID_STATUS`、`VR_ILLEGAL_TRANSITION`。

---

## VR-3 父子关系

- 版本 `1` 的 `parentVersion` 必须为 `null`。
- 版本 `n > 1` 的 `parentVersion` 必须为 `n - 1`（**线性链，不允许分叉**）。
- 不允许自引用（`parentVersion === version`）。
- 提交新版本时，父版本必须是当前链的**头**。
- 父版本处于 `revoked` 或 `superseded` 时，不可被继续扩展。

错误码：`VR_INVALID_PARENT`、`VR_PARENT_SELF_REFERENCE`、`VR_PARENT_NOT_FOUND`、`VR_PARENT_NOT_HEAD`。

---

## VR-4 提交（commit）与幂等

提交新版本时按下列顺序校验，命中即返回错误、不写入：

1. 记录结构合法（见 VR-5）；
2. 同 `objectId` 下 `version` 不得重复 → `VR_VERSION_DUPLICATE`；
3. `version` 必须等于 `head.version + 1`（空链时为 `1`）→ 否则 `VR_VERSION_GAP`；
4. `parentVersion` 必须存在且等于 head → `VR_PARENT_NOT_FOUND` / `VR_PARENT_NOT_HEAD`；
5. 父版本状态必须可扩展 → `VR_ILLEGAL_TRANSITION`。

**幂等语义**：重复提交相同的 `(objectId, version)` 不会产生新版本，
返回 `VR_VERSION_DUPLICATE`；调用方据此判定为「已提交过」，不写库、不追加账本、不改动关系。
重复提交同一内容与重复提交不同内容，结果一致（均被 `VR_VERSION_DUPLICATE` 拦住）。

---

## VR-5 字段约束

| 字段 | 约束 | 错误码 |
| --- | --- | --- |
| `objectId` | 字符串，长度 1..128，形如 `^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$` | `VR_INVALID_OBJECT_ID` |
| `version` | 正整数，从 1 起 | `VR_INVALID_VERSION` |
| `status` | `draft / active / superseded / revoked` | `VR_INVALID_STATUS` |
| `parentVersion` | `null` 或正整数 | `VR_INVALID_PARENT` |
| `createdAt` | ISO-8601 UTC，形如 `2024-05-01T08:30:00Z` 或带 1..3 位毫秒 | `VR_INVALID_TIMESTAMP` |
| `checksum` | 64 位小写十六进制 `^[a-f0-9]{64}$` | `VR_INVALID_CHECKSUM` |
| 整条记录 | 必须是对象（非 null、非数组） | `VR_INVALID_RECORD` |

---

## 错误码总表

| 错误码 | 含义 |
| --- | --- |
| `VR_INVALID_RECORD` | 记录不是对象 |
| `VR_INVALID_OBJECT_ID` | 对象标识非法，或链中混入不同 objectId |
| `VR_INVALID_VERSION` | 版本号非法 |
| `VR_INVALID_STATUS` | 状态枚举非法 |
| `VR_INVALID_PARENT` | 父版本号非法（非 null 且非 version-1） |
| `VR_PARENT_SELF_REFERENCE` | 父版本等于自身 |
| `VR_PARENT_NOT_FOUND` | 父版本在链中不存在 |
| `VR_PARENT_NOT_HEAD` | 父版本不是链头 |
| `VR_INVALID_TIMESTAMP` | createdAt 非 ISO-8601 UTC |
| `VR_INVALID_CHECKSUM` | checksum 非 64 位小写十六进制 |
| `VR_VERSION_DUPLICATE` | 版本号重复（重复提交 / 幂等命中） |
| `VR_VERSION_GAP` | 版本号跳号，不是 head+1 |
| `VR_ILLEGAL_TRANSITION` | 非法状态迁移，或父版本不可扩展 |

---

## 返回值约定

`guard.ts` 所有校验函数返回 `GuardResult<T>`：

- 成功：`{ ok: true, value: T }`
- 失败：`{ ok: false, code: VersionErrorCode, message: string }`

失败分支是 **Result 包装**，不是裸 `Error`；调用方用 `if (!result.ok) { ... }` 即可收窄。
业务层不得把 Result 再次包进 `{ ok: false, error }`（会造成双层包装）。
