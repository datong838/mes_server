# T-I2-retrieval 拒绝矩阵（Deny Matrix）

<!-- version: 1.0.0 -->

本文件定义检索器在进入白名单判定之前必须拒绝的工具/调用方组合。
规则按行匹配，`tool` 支持 `*` 与 `前缀.*` 通配，`caller` 支持 `*`。

| id | tool | caller | reason |
| --- | --- | --- | --- |
| R1 | admin.* | * | 管理类工具禁止通过检索器调用 |
| R2 | * | anonymous | 匿名调用方禁止访问任何检索工具 |
| R3 | mes.quality.trace | assistant | 质量追溯仅限网关调用 |
| R4 | kb.semantic | * | 语义检索工具已下线，统一走 kb.search |

## 说明

- 拒绝优先于白名单：命中任一规则即返回 `TOOL_DENIED`。
- 未命中拒绝规则但不在白名单中的组合返回 `TOOL_NOT_ALLOWED`。
- 规则变更需同步更新 `version` 注释与白名单版本。
