# Z1-anticonv 拒绝策略（deny.md）

本文件是 `cloud/kernel/anticonv/adapter.ts` 的拒绝策略权威说明。
代码中的 `DENIED_FIELDS` / `isDeniedField` / `ALLOWED_KINDS` / `ALLOWED_OUTCOMES`
必须与本文件保持一致；修改策略时两处同步。

## 1. 一律拒绝的字段名（大小写不敏感）

| 字段名 | 原因 |
| --- | --- |
| `__proto__` | 原型污染 |
| `prototype` | 原型污染 |
| `constructor` | 原型污染 |
| `password` | 凭据泄露 |
| `secret` | 凭据泄露 |
| `token` | 凭据泄露 |
| `apiKey` | 凭据泄露 |
| `privateKey` | 凭据泄露 |

命中规则：

- 顶层输入对象的任意键命中 → 返回 `ANTICONV_DENIED_FIELD`，`field` 为该键名。
- `attributes` 内的任意键命中 → 返回 `ANTICONV_DENIED_FIELD`，`field` 为 `attributes.<键名>`。
- 匹配前统一 `toLowerCase()`，因此 `Password`、`APIKEY` 同样被拒绝。

## 2. 白名单

### 2.1 对象 kind

仅允许：`object`、`version`、`relation`、`decision`、`ledger`。
其余值返回 `ANTICONV_UNKNOWN_KIND`。

### 2.2 决定 outcome

仅允许：`approve`、`reject`、`defer`。
其余值返回 `ANTICONV_FIELD_TYPE_MISMATCH`（字段 `outcome`）。

## 3. 字段类型约束

| 字段 | 约束 | 违反时错误码 |
| --- | --- | --- |
| `id` | 非空字符串（缺省时自动生成） | `ANTICONV_FIELD_TYPE_MISMATCH` |
| `kind` | 必填，白名单内 | `ANTICONV_MISSING_FIELD` / `ANTICONV_UNKNOWN_KIND` |
| `name` | 必填，非空字符串 | `ANTICONV_MISSING_FIELD` |
| `version` | 正整数，缺省为 `1` | `ANTICONV_FIELD_TYPE_MISMATCH` |
| `attributes` | 纯对象，值仅 `string\|number\|boolean` | `ANTICONV_FIELD_TYPE_MISMATCH` |
| `createdAt` | 可解析的 ISO 日期字符串，缺省为当前时间 | `ANTICONV_FIELD_TYPE_MISMATCH` |
| `fromId` / `toId` / `type` | 必填非空字符串；`fromId !== toId` | `ANTICONV_MISSING_FIELD` / `ANTICONV_INVALID_INPUT` |
| `subjectId` | 必填非空字符串 | `ANTICONV_MISSING_FIELD` |
| `reason` | 字符串，缺省为空串 | `ANTICONV_FIELD_TYPE_MISMATCH` |

## 4. 幂等与重复提交

- 调用方通过 `deps.existingIds` 传入已存在 id 集合；命中即返回 `ANTICONV_DUPLICATE_ID`。
- `convertBatch` 在单次批内维护 `seen` 集合，同一批内重复 id 同样被拒绝，
  且已成功转换的实体 id 会加入 `seen`，保证批内幂等。
- 未提供 `id` 时由 `deps.newId`（默认 `randomUUID`）生成，天然不重复。

## 5. 错误码总表

| 错误码 | 含义 |
| --- | --- |
| `ANTICONV_INVALID_INPUT` | 入参不是对象，或语义非法（如自环关系） |
| `ANTICONV_UNKNOWN_KIND` | `kind` 不在白名单 |
| `ANTICONV_MISSING_FIELD` | 必填字段缺失 |
| `ANTICONV_FIELD_TYPE_MISMATCH` | 字段类型/取值不合法 |
| `ANTICONV_DENIED_FIELD` | 命中拒绝字段 |
| `ANTICONV_DUPLICATE_ID` | id 已存在（重复提交） |
| `ANTICONV_VERSION_CONFLICT` | 预留：版本冲突（由上游 object-model 使用） |

## 6. 不做的事

- 不落库：持久化由上游 `T-Z1-object-model` 的 repo 负责。
- 不做字段重命名/别名映射：别名在进入本适配器之前由调用方归一化。
- 不吞错：批量转换中单条失败会进入 `errors`，不中断其余条目。
