# Z1-state-machine — 页面/模块映射

模块：K-OBJ（域 kernel）
上游依赖：T-Z1-object-model（`cloud/kernel/objects/{schema.sql,models.ts}`）

## 产物

| 文件 | 说明 |
| --- | --- |
| `cloud/kernel/state/machine.ts` | 通用有限状态机内核 + 三类生命周期定义 |
| `cloud/kernel/state/page-map.md` | 本映射文档 |

## 状态机与实体映射

| 状态机 | 对应实体（T-Z1-object-model） | 初始态 | 状态集合 | 事件 |
| --- | --- | --- | --- | --- |
| `OBJECT_LIFECYCLE` | 对象（object） | `draft` | draft / active / suspended / archived | activate / suspend / resume / archive |
| `VERSION_LIFECYCLE` | 版本（version） | `pending` | pending / published / superseded / rejected | publish / supersede / reject |
| `DECISION_LIFECYCLE` | 决定（decision） | `proposed` | proposed / accepted / rejected / revoked | accept / reject / revoke |

关系（relation）与账本（ledger）为追加型实体，不设状态机，由账本记录状态变更历史。

## 错误码

| 错误码 | 触发条件 |
| --- | --- |
| `INVALID_MACHINE` | 状态机定义结构非法（空名、重复状态、未知状态、重复转移等） |
| `INVALID_STATE` | 传入状态不在声明集合内 |
| `INVALID_EVENT` | 事件为空或非字符串 |
| `NO_TRANSITION` | 当前状态下不存在该事件的转移 |
| `GUARD_REJECTED` | 转移守卫返回 false |

## 使用约定

- 内核为纯函数式 + 实例式两种用法：`validateMachine` 校验定义，`createMachine` 创建实例。
- 所有状态/事件均为字符串字面量联合类型，strict 模式下编译期即可发现拼写错误。
- 状态变更结果 `TransitionResult` 含 `from` / `to` / `changed`，可直接写入账本实体。
- 服务端分层：handler 负责入参校验并调用 `send`，捕获 `StateMachineError.code` 映射为 HTTP 错误码；service 持有实例；repo 持久化 `state` 字段。

## 验收

```bash
set -e; test -s "./cloud/kernel/state/machine.ts" && test -s "./cloud/kernel/state/page-map.md" && echo "VERIFY-PASS: all deliverables present"
```
