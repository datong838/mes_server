# IM 环境变量与密钥纪律（T-Q1-im-app 产物）

> 依据：`docs/system/智能体群协作-MES适配/01-腾讯云IM集成详细设计.md` §1.2、§2.2、§5.3；
> `03-接入前资源准备清单.md` §一。
> 一句话：**SDKAppID 可以下发，SecretKey 一步都不许出服务端。**

## 一、变量清单

| 变量 | 是否机密 | 用途 | 允许出现的位置 |
|---|---|---|---|
| `TENANT_ID` | 否 | 当前租户标识（`xude`） | 服务端 `.env`、日志 |
| `IM_SDKAPPID` | 否（公开标识） | SDK 初始化；由后端下发给桌面端 | 服务端 `.env`、`app.json`、前端运行时注入 |
| `IM_SECRETKEY` | **是** | 签发 UserSig、REST 管理员签名 | **仅** `cloud/im/.env` → 服务端进程内存 |
| `IM_ADMIN_IDENTIFIER` | 否 | REST 建群/拉历史的 App 管理员账号 | 服务端 `.env` |

## 二、四条硬纪律（写进代码审查清单）

1. **SecretKey 不下发**：桌面端/渲染进程/小程序一律拿不到；SDK 初始化只传 `SDKAppID`。
2. **SecretKey 不落库**：不进 `records_data`、不进存档库、不进 job payload、不进 outbox。
3. **SecretKey 不进日志**：错误路径打印配置时统一打 `***`；`console.error` 前过滤。
4. **一租户一应用**：`tenant_id → SDKAppID + SecretKey` 一一对应；禁止一个 SDKAppID 承载多租户。

## 三、文件命名纪律（多租户扩展）

- 单租户期：`cloud/im/.env`（已被 `.gitignore` 忽略）
- 多租户期：`cloud/im/tenants/.env.<tenant_id>`
  - 必须写成 `.env.<tenant>`；**不能**写成 `<tenant>.env` —— 后者不在忽略规则内，会漏网入库。
- 模板：同目录 `.env.example`（只有占位符，可入库）。

## 四、启动自检（缺一项就拒绝启动）

| 检查 | 失败时行为 |
|---|---|
| `.env` 存在且 `IM_SDKAPPID` 为纯数字 | 启动失败并打印缺失项名（不打印值） |
| `IM_SECRETKEY` 非占位符（`replace_with_*`） | 启动失败：`IM config invalid: secretkey placeholder` |
| `app.json.apps[]` 中存在当前 `TENANT_ID` 的映射 | 启动失败：`tenant xude has no IM app binding` |
| `IM_SDKAPPID` 与 `app.json` 中该租户的值一致 | 启动失败：`sdkAppId mismatch between .env and app.json` |

## 五、体验版边界（0 元，拍板不纠结）

- 单群 ≤ **20** 人；累计注册用户 ≤ **100**；漫游 **7** 天。
- 超限处理：按部门分群；离职删号释放名额；确需大群则升专业版（1499 元/月），不擅自扩群。
