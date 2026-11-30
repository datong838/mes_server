# Q3-private 降级投影用例（I-RULE / im）

本卡实现 `cloud/im/private/fallback.ts`：在 IM 私域消息对外投影时，按最窄权限成员裁剪正文/标题/数量/片段，超范围降级为定向投递，并记录审计与幂等。

## 依赖约定

- 上游 `T-Z2-visibility` 提供 `project(reply, members)`：按最窄权限成员裁剪，隐藏正文/标题/数量/片段，超范围降级为定向。
- 上游 `T-Q1-send-api` 提供 `cloud/im/send/{api.ts,templates.ts}`：以岗位账号身份发文本/自定义消息/合并/撤回，统一模板不改结构。
- 本卡只消费 `ProjectFn`，不修改上游结构。

## 分层

- handler：`createFallbackHandler(deps).handle(input)`，入参校验 + 编排，返回 `HandlerResult<FallbackOutcome>`。
- service：`createFallbackService(deps).project(input)`，业务逻辑（幂等查重、调用 project、落库）。
- repo：`createInMemoryFallbackRepo()`，内存实现 `FallbackRepo`。

## 错误码

| code | 触发条件 |
| --- | --- |
| `INVALID_INPUT` | input 非对象 / requestId 为空 |
| `INVALID_REPLY` | reply 缺 id、visibility 非法、targets 非法 |
| `INVALID_MEMBERS` | members 非数组或成员缺 id/level |
| `PROJECT_FAILED` | 上游 project 抛错 |
| `DUPLICATE_REQUEST` | 预留：显式重复提交拒绝场景 |

## 用例

### 1. 正常路径

- 输入：`requestId='req-1'`，`reply={id:'r1', title:'t', body:'b', count:3, snippet:'s', visibility:'internal'}`，`members=[{id:'m1',level:0}]`。
- 上游 project 返回 `{id:'r1', visibility:'private', redacted:['body','count','snippet']}`。
- 期望：`ok=true`，`data.idempotent=false`，`data.result.visibility==='private'`，`data.reason` 含 `redacted: body,count,snippet`，repo 中新增 1 条记录。

### 2. 参数非法

- 2a：`requestId=''` → `ok=false`，`error.code==='INVALID_INPUT'`。
- 2b：`reply.visibility='secret'`（非法枚举）→ `ok=false`，`error.code==='INVALID_REPLY'`。
- 2c：`members=[{id:'m1',level:Number.NaN}]` → `ok=false`，`error.code==='INVALID_MEMBERS'`。
- 2d：上游 project 抛错 → `ok=false`，`error.code==='PROJECT_FAILED'`。

### 3. 重复提交（幂等）

- 同一 `requestId='req-1'` 连续提交两次，第二次上游 project 不再被调用（可用计数桩验证）。
- 期望：第二次 `ok=true`，`data.idempotent===true`，`data.result` 与第一次一致，repo 中仍只有 1 条记录。

### 4. 定向降级

- `reply.visibility='targeted'`，`targets=['m1']`，成员最窄权限为 0。
- 上游 project 返回 `visibility='targeted'` 且 `targets` 保留。
- 期望：`data.result.targets` 与输入一致，`redacted` 记录被裁剪字段。

## 验收

```bash
set -e; test -s "./cloud/im/private/fallback.ts" && test -s "./cloud/im/private/cases.md" && echo "VERIFY-PASS: all deliverables present"
```
