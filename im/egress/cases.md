# T-Q3-egress-check 用例说明

模块：I-STAFF / 域：im
入口：`checkEgress(msg, deps?)`（`cloud/im/egress/guard.ts`）

## 依赖约定

- **T-Z2-visibility**：`project(reply, members)` 按最窄权限成员裁剪，隐藏正文/标题/数量/片段，超范围降级为定向。守卫通过 `EgressDeps.project` 注入；未注入时使用内置 `fallbackProject`。
- **T-Q1-staff-identity**：员工微信 unionid / 企微 userid → MES 工号 → IM UserID（`m_` 前缀）三级绑定；角色直接取 MES IAM 岗位角色；群内不设访客角色；绑定须在已登录端确认工号，不接受群内自证。守卫据此校验 `m_` 前缀与访客角色。

## 错误码

| 码 | 含义 |
| --- | --- |
| `INVALID_INPUT` | 入参结构非法（缺字段/类型错） |
| `EMPTY_MEMBERS` | 群成员为空 |
| `GUEST_ROLE_FORBIDDEN` | 出现访客成员（群内不设访客角色） |
| `INVALID_USER_ID` | IM UserID 非 `m_` 前缀 |
| `DUPLICATE_SUBMIT` | 幂等键重复提交 |

## 用例

### C1 正常路径：全员同角色，原样出站
- 输入：`conversationId='c1'`，reply 完整，members 均为 `role='admin'`、`userId='m_a'`。
- 期望：`allowed=true`，`code=null`，`projected.body` 与原文一致，`targeted=false`。

### C2 正常路径：多角色，降级为定向
- 输入：members 含 `admin` 与 `staff` 两种角色。
- 期望：`allowed=true`，`projected.targeted=true`，`projected.body=''`、`title=''`、`count=null`、`snippets=[]`，`targetUserIds` 仅含 admin 的 `m_` ID。

### C3 参数非法：缺 conversationId
- 输入：`conversationId=''`。
- 期望：`allowed=false`，`code='INVALID_INPUT'`，`projected=null`。

### C4 参数非法：空成员
- 输入：`members=[]`。
- 期望：`allowed=false`，`code='EMPTY_MEMBERS'`。

### C5 参数非法：访客角色
- 输入：某成员 `guest=true`。
- 期望：`allowed=false`，`code='GUEST_ROLE_FORBIDDEN'`。

### C6 参数非法：非 m_ 前缀 UserID
- 输入：某成员 `userId='u_123'`。
- 期望：`allowed=false`，`code='INVALID_USER_ID'`。

### C7 重复提交（幂等）
- 输入：同一 `conversationId + title + body` 连续调用两次（共享 `seen`）。
- 期望：第一次 `allowed=true`；第二次 `allowed=false`，`code='DUPLICATE_SUBMIT'`，`projected=null`。

### C8 注入自定义 project
- 输入：`deps.project` 返回固定投影。
- 期望：`projected` 与注入实现一致，证明守卫与 T-Z2-visibility 解耦。

### C9 traceId 生成
- 输入：注入 `deps.newId = () => 'trace-fixed'`。
- 期望：结果 `traceId='trace-fixed'`（验证 `newId ?? randomUUID` 分支类型一致）。
