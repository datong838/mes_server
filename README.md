# mes_server（云端）

MES 云端服务：契约装载、命令管线、数据库迁移、AI 编排入口。

- 独立仓库原因：云端未来会很大（605 契约、AI、计费、观测），与端上节奏不同
- 与端上的唯一耦合：**契约**（`contracts/schemas` 冻结物）。端不引用本仓库代码
- 任务卡写域：`cloud/**`，由 mrpmes 的任务网派发

```bash
pnpm install
pnpm -C server dev
```
