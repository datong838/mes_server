/**
 * terminal-governance-summary.page.ts —— 终端与设备来源真实口径（2026-12-10 Q42）
 *
 * 终端治理页（终端登记 / 设备来源 / 绑定 / 撤销 / 内部通知，路由 /page/terminal-governance）只读本端点：
 * 终端身份、设备来源身份、绑定、仪表与内部通知的计数全部来自真表；办理链路仍只在本页草稿完成。
 *
 * 库里真实情况（逐表 count，不猜）：
 *   全 0：terminal_identity、terminal_instance、source_device_identity、source_device_binding、
 *         energy_meter_binding、business_notice
 *   energy_meter 1 行，且**全库只有这一行 `LEGACY_DEFAULT_energy_meter`**（迁移占位，不是真实表计）
 *     → metersReal=0 / metersAnchor=1；此前端点直接 count(*) 得 meters=1，页面把它写成「仪表 1 台在册」
 *   真：老库设备信息 legacy.full.pubsbxx **100 台**、temp_sbxx 82 台；user_account 466（可登录账号）
 *     两张老库表实测**不含 LEGACY 占位行**（`doc::text ilike '%LEGACY%'` = 0），字段键是 sbdm/sbmc/sbgg/syzt，没有 `code` 键
 *   → **没有任何终端身份/绑定记录**：设备台账有 100 台，但没有一台被登记为受控终端来源。
 *
 * 端点：GET page/terminal-governance-summary
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';

export interface TerminalGovernanceSummaryRouteDef {
  path: string;
  method: 'GET';
  kind: 'query';
}

export const TERMINAL_GOVERNANCE_SUMMARY_PAGES: TerminalGovernanceSummaryRouteDef[] = [
  { path: 'page/terminal-governance-summary', method: 'GET', kind: 'query' },
];

const num = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

export function createTerminalGovernanceSummaryHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  routes.set('GET page/terminal-governance-summary', async (input) => {
    asPageInput(input);
    const tenantId = currentTenantId();

    const r = await pool.query<Record<string, string>>(
      `select
         (select count(*) from terminal_identity where tenant_id = $1)::text        as identities,
         (select count(*) from terminal_instance where tenant_id = $1)::text        as instances,
         (select count(*) from source_device_identity where tenant_id = $1)::text   as src_dev_identities,
         (select count(*) from source_device_binding where tenant_id = $1)::text    as src_dev_bindings,
         (select count(*) from energy_meter_binding where tenant_id = $1)::text     as meter_bindings,
         (select count(*) from energy_meter where tenant_id = $1)::text             as meters,
         (select count(*) from energy_meter where tenant_id = $1
            and code not like 'LEGACY!_DEFAULT%' escape '!')::text                  as meters_real,
         (select count(*) from energy_meter where tenant_id = $1
            and code like 'LEGACY!_DEFAULT%' escape '!')::text                      as meters_anchor,
         (select count(*) from business_notice where tenant_id = $1)::text          as business_notices,
         (select count(*) from user_account where tenant_id = $1)::text             as accounts,
         (select name from site where tenant_id = $1 and status = 'active'
            order by created_at limit 1)                                             as site_name,
         (select count(*) from records_data where tenant_id = $1
            and kind = 'legacy.full.pubsbxx')::text                                 as legacy_devices,
         (select count(*) from records_data where tenant_id = $1
            and kind = 'legacy.full.temp_sbxx')::text                               as legacy_devices_temp`,
      [tenantId],
    );
    const x = r.rows[0] ?? {};
    const s = {
      terminalIdentities: num(x.identities),
      terminalInstances: num(x.instances),
      sourceDeviceIdentities: num(x.src_dev_identities),
      sourceDeviceBindings: num(x.src_dev_bindings),
      meterBindings: num(x.meter_bindings),
      meters: num(x.meters),
      metersReal: num(x.meters_real),
      metersAnchor: num(x.meters_anchor),
      businessNotices: num(x.business_notices),
      accounts: num(x.accounts),
      legacyDevices: num(x.legacy_devices),
      legacyDevicesTemp: num(x.legacy_devices_temp),
      siteName: String(x.site_name ?? ''),
    };
    const fmt = (v: number): string => v.toLocaleString('zh-CN');

    return {
      summary: s,
      note: `终端身份 ${fmt(s.terminalIdentities)} 个、终端实例 ${fmt(s.terminalInstances)} 个、`
        + `设备来源身份 ${fmt(s.sourceDeviceIdentities)} 个、设备绑定 ${fmt(s.sourceDeviceBindings)} 条、`
        + `仪表绑定 ${fmt(s.meterBindings)} 条、内部通知 ${fmt(s.businessNotices)} 条 —— 这六张真表都没有记录；`
        + `能源表计真表 ${fmt(s.metersReal)} 台（energy_meter 全库另有 ${fmt(s.metersAnchor)} 行 LEGACY_DEFAULT 迁移占位，不是表计），`
        + `所以既没有真实表计，也没有任何绑定。`
        + `现有设备台账是真的（设备信息 ${fmt(s.legacyDevices)} 台、临时设备 ${fmt(s.legacyDevicesTemp)} 台）、`
        + `可登录账号 ${fmt(s.accounts)} 个 —— 设备与账号都在，但没有一台被登记为受控终端来源、也没有一条设备绑定。`
        + '本页的登记、绑定、撤销与通知只在本页草稿完成，不签发令牌证书、不改设备状态、不落库。',
    };
  });

  return routes;
}
