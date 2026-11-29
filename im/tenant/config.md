# 租户绑定与凭据配置（T-Q4-tenant-binding 产物）

> 依据：`01-腾讯云IM集成详细设计.md` §1.2；`03-接入前资源准备清单.md` §一。
> 一句话：**一租户一 SDKAppID；SecretKey 只在该租户自己的凭据文件里，跨租户共用即串数据。**

## 一、映射关系

| 层 | 单位 | 说明 |
|---|---|---|
| 公司 / 租户 / 分片 / PG 库 | 1:1:1:1 | 沿用既定隔离纪律 |
| IM 应用（SDKAppID） | 一租户一个 | SDKAppID 是 IM 的隔离单位，官方明确"不同 SDKAppID 数据不互通" |
| SecretKey | 一应用一套 | 与 SDKAppID 同源，禁止跨租户复用 |

腾讯云账号（含实名）只申请一次全局复用；**应用按租户逐个建**，数据中心统一「中国」且不可改。

## 二、凭据文件

| 阶段 | 路径 | 入库 |
|---|---|---|
| 单租户 | `cloud/im/.env` | ❌ 忽略（`.gitignore`） |
| 多租户 | `cloud/im/tenants/.env.<tenantId>` | ❌ 忽略 |
| 模板 | `cloud/im/.env.example` | ✅ 仅占位符 |

**命名纪律**：必须 `.env.<tenantId>`。写成 `<tenantId>.env` 不在忽略规则内，会**漏网入库**——
`resolveFromTenantFile` 只认前者，写反直接报 `缺少租户凭据文件`。

## 三、解析入口与失败语义

| 函数 | 场景 | 失败码 |
|---|---|---|
| `loadAppJson(path)` | 读公开映射 `app.json` | `CONFIG_INVALID`（apps 缺失 / sdkAppId 非法） |
| `resolveFromEnv(tenantId, env, app)` | 单租户期 | `TENANT_NOT_BOUND` / `APP_MISMATCH` / `CONFIG_INVALID` / `SECRET_MISSING` |
| `resolveFromTenantFile(tenantId, dir, app)` | 多租户期 | 同上 + 缺少文件 |

三条校验必做：
1. `app.json` 里存在该租户的绑定；
2. 环境/文件里的 `IM_SDKAPPID` 与 `app.json` **一致**（不一致 = 配置漂移，直接失败）；
3. `IM_SECRETKEY` 非空且不是 `replace_with_*` 占位符。

## 四、密钥边界（代码审查清单）

- ❌ 不下发：桌面端/渲染进程/小程序只拿 `SDKAppID` + 服务端签好的 `UserSig`。
- ❌ 不落库：不进 `records_data`、不进存档库、不进 outbox、不进 job payload。
- ❌ 不进日志：日志与错误统一走 `describeBinding()`（`secretKey: '***'`）。
- ✅ 只在服务端进程内存中短暂存在；签发 UserSig 后即弃用。

## 五、与验收的对应

| 卡要求 | 落地 |
|---|---|
| 按当前认证 tenant_id 解析 SDKAppID + SecretKey | `resolveFromEnv` / `resolveFromTenantFile` |
| 禁止一个 SDKAppID 多租户共用 | `app.json` 中每租户唯一；解析时校验 SDKAppID 与租户绑定一致 |
| 单测 | `cloud/im/test/binding-agents.test.ts`（含不一致、占位符、文件命名写反三类反例） |
