# T-Q3-lifecycle 用例说明

模块：I-STAFF / 域 im
文件：`cloud/im/staff/lifecycle.ts`

## 状态机

| 当前状态 | onboard | transfer | suspend | resume | offboard |
| --- | --- | --- | --- | --- | --- |
| pending | ✅ → active | ❌ | ❌ | ❌ | ✅ → revoked |
| active | ❌ | ✅ → active | ✅ → suspended | ❌ | ✅ → revoked |
| suspended | ❌ | ✅ → active | ❌ | ✅ → active | ✅ → revoked |
| revoked | ✅ → active（复职） | ❌ | ❌ | ❌ | ❌ |

## 错误码

- `INVALID_ARGUMENT`：入参缺失/类型非法（staffNo、operatorStaffNo、idempotencyKey、eventId、occurredAt、action、transfer.roles）。
- `NOT_FOUND`：非 onboard 动作但员工记录不存在。
- `ILLEGAL_TRANSITION`：状态机不允许的迁移。
- `DUPLICATE_EVENT`：幂等键已处理但记录缺失（异常兜底）。
- `OPERATOR_NOT_AUTHORIZED`：操作人未通过已登录端工号确认（不接受群内自证）。
- `BINDING_UNCONFIRMED`：pending 记录缺少 IM UserID，绑定未确认。

## 用例

### 1. 正常路径：入职开通
- 输入：`action=onboard`，员工无记录，操作人已授权。
- 期望：生成 `m_` 前缀 IM UserID，state=active，version=1，触发 member-sync 通知。

### 2. 正常路径：转岗
- 前置：员工 active，roles=["op"]。
- 输入：`action=transfer`，roles=["qa"]。
- 期望：state 仍为 active，roles 更新为 ["qa"]，version+1。

### 3. 正常路径：离职回收
- 前置：员工 active。
- 输入：`action=offboard`。
- 期望：state=revoked，`canJoinGroup` 返回 false，触发 member-sync 移除。

### 4. 参数非法
- 输入：`staffNo=""` 或 `transfer` 未提供 roles。
- 期望：返回 `INVALID_ARGUMENT`，不写库、不通知。

### 5. 重复提交（幂等）
- 输入：同一 `idempotencyKey` 第二次提交。
- 期望：返回 `idempotent=true` 与当前记录，不重复写库、不重复通知。

### 6. 非法迁移
- 前置：员工 revoked。
- 输入：`action=suspend`。
- 期望：返回 `ILLEGAL_TRANSITION`。

### 7. 操作人未授权
- 输入：`operatorStaffNo` 未通过已登录端确认。
- 期望：返回 `OPERATOR_NOT_AUTHORIZED`，不接受群内自证。

## 验收命令

```bash
set -e; test -s "./cloud/im/staff/lifecycle.ts" && test -s "./cloud/im/staff/cases.md" && echo "VERIFY-PASS: all deliverables present"
```
