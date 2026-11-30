# T-Q4-quota-guard 验收用例

## 约束
- 每群成员上限：`MAX_MEMBERS_PER_GROUP = 20`
- 累计 IM 账号上限：`MAX_TOTAL_ACCOUNTS = 100`
- 入群 / 建群前必须校验，超限抛 `QuotaError` 并带错误码。

## 错误码
| code | 场景 |
| --- | --- |
| INVALID_INPUT | 入参非对象 / 字段缺失或空串 / memberUserIds 非字符串数组 |
| GROUP_NOT_FOUND | joinGroup 目标群不存在 |
| GROUP_ALREADY_EXISTS | createGroup 群 ID 已存在 |
| MEMBER_LIMIT_EXCEEDED | 群成员将超过 20 |
| ACCOUNT_LIMIT_EXCEEDED | 累计账号将超过 100 |

## 用例

### 1. 正常路径：建群 + 入群
- 建群 `g1`，owner `u1`，成员 `u2` → 成功，`state.groups[0].members = [u1, u2]`，`accounts = [u1, u2]`。
- `u3` 入群 `g1` → 成功，成员 3 人，`accounts` 增加 `u3`。
- `countAccounts()` 返回 3。

### 2. 参数非法
- `joinGroup(null)` → `INVALID_INPUT`。
- `joinGroup({ groupId: '', userId: 'u1' })` → `INVALID_INPUT`。
- `createGroup({ groupId: 'g1', ownerUserId: 'u1', memberUserIds: [1] })` → `INVALID_INPUT`。

### 3. 重复提交（幂等）
- `u1` 重复入群 `g1` → 返回 `ok: true`，成员数不变，`accounts` 不重复。
- 重复 `createGroup` 同 `groupId` → `GROUP_ALREADY_EXISTS`（建群非幂等，明确拒绝）。

### 4. 每群 20 人上限
- 建群含 owner + 19 成员（共 20）→ 成功。
- 第 21 个用户入群 → `MEMBER_LIMIT_EXCEEDED`。
- 建群时 owner + 20 成员（共 21）→ `MEMBER_LIMIT_EXCEEDED`。

### 5. 累计 100 账号上限
- 预置 `accounts` 100 个，建群引入新用户 → `ACCOUNT_LIMIT_EXCEEDED`。
- 预置 `accounts` 100 个，已有账号入已有群 → 成功（不新增账号）。
- 预置 `accounts` 99 个，新用户入群 → 成功，`countAccounts() = 100`。

### 6. 持久化
- `FileQuotaRepo` 保存后重新 `load()` 状态一致；文件不存在时返回空状态。
