/**
 * engineering-route-source.page.ts —— 工程路线编制页的真实来源（2026-12-12，F24）
 *
 * 为什么要这个端点：`/page/engineering-bundle` 的路线编制工作区此前**一个端点都不调**，
 * 工序来自写死的 `DEMO-OP-EXTRUSION/AGING`、工时/良率/温度全是编的。W2 把
 * `route_revision` 修成「1,386 条路线 × N 道工序」之后，这里终于有真数可读。
 *
 * 端点：GET page/engineering-route-source
 *   参数：code（路线编码，可选；不给则取工序数最多的一条）、routeLimit（≤200，默认 50）
 *
 * 返回：
 *   operationTypes  [{ id, code, name }]                         —— operation_type 87 行（工序类型字典）
 *   routes          [{ code, stepCount }]                        —— 真实路线（默认按工序数 desc）
 *   route           { code, steps[] } | null                     —— 选定路线的工序链
 *   params          { definitions, profileRevisions, values }     —— 参数实体行数（本库实测 0）
 *
 * 口径铁律：
 *   1) 只读，不造任何 id；参数实体 0 行就如实报 0，不拿工序属性冒充参数定义；
 *   2) `route_step.standard_minutes` 本库全空（无真源）→ 原样返回 null（页面显示「待业务提供」，不猜）；
 *   3) `yield_ratio` 是源值（老库 yieldRate=100 的百分比口径），原样返回，不做 0-1 归一。
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput, num, str } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';

export interface EngineeringRouteSourceRouteDef {
  path: string;
  method: 'GET';
  kind: 'query';
}

export const ENGINEERING_ROUTE_SOURCE_PAGES: EngineeringRouteSourceRouteDef[] = [
  { path: 'page/engineering-route-source', method: 'GET', kind: 'query' },
];

export function createEngineeringRouteSourceHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  routes.set('GET page/engineering-route-source', async (input) => {
    const { query } = asPageInput(input);
    const tenantId = currentTenantId();
    const routeLimit = Math.min(200, Math.max(1, num(query?.routeLimit, 50)));
    const wanted = (str(query?.code) ?? '').trim();

    const ops = await pool.query<{ id: string; code: string; name: string }>(
      `select id::text id, coalesce(code,'') code, coalesce(name,'') name
         from operation_type where tenant_id = $1 and code not like 'LEGACY%'
        order by code`,
      [tenantId],
    );

    const list = await pool.query<{ code: string; steps: number }>(
      `select r.code, count(s.id)::int steps
         from route_revision r
         left join route_step s on s.route_revision_id = r.id and s.tenant_id = r.tenant_id
        where r.tenant_id = $1 and r.code ~ '^[^#]+#[^#]+$'
        group by r.code
        order by steps desc, r.code
        limit $2`,
      [tenantId, routeLimit],
    );

    const code = wanted || list.rows[0]?.code || '';
    let steps: Array<Record<string, unknown>> = [];
    if (code) {
      const r = await pool.query<{
        step_no: number; op_id: string | null; op_code: string | null; op_name: string | null;
        minutes: string | null; yield_ratio: string | null; subcontract: boolean;
        params: unknown; route_id: string;
      }>(
        `select s.step_no,
                ot.id::text op_id, ot.code op_code, ot.name op_name,
                s.standard_minutes::text minutes,
                s.yield_ratio::text yield_ratio,
                s.allow_subcontract subcontract,
                s.parameters params,
                r.id::text route_id
           from route_revision r
           join route_step s on s.route_revision_id = r.id and s.tenant_id = r.tenant_id
           left join operation_type ot on ot.id = s.operation_type_id
          where r.tenant_id = $1 and r.code = $2
          order by s.step_no`,
        [tenantId, code],
      );
      steps = r.rows.map((x) => ({
        stepNo: x.step_no,
        operationId: x.op_id,
        operationCode: x.op_code,
        operationName: x.op_name,
        standardMinutes: x.minutes === null ? null : Number(x.minutes),
        yieldRatio: x.yield_ratio === null ? null : Number(x.yield_ratio),
        allowSubcontract: x.subcontract,
        parameters: x.params,
        routeRevisionId: x.route_id,
      }));
    }

    const counts = await pool.query<{ defs: string; profiles: string; values: string }>(
      `select (select count(*)::text from engineering_parameter_definition where tenant_id=$1) defs,
              (select count(*)::text from route_parameter_profile_revision where tenant_id=$1) profiles,
              (select count(*)::text from route_step_parameter_value where tenant_id=$1) vals`,
      [tenantId],
    );

    return {
      operationTypes: ops.rows,
      routes: list.rows.map((x) => ({ code: x.code, stepCount: x.steps })),
      route: code ? { code, steps } : null,
      params: {
        definitions: Number(counts.rows[0]?.defs ?? 0),
        profileRevisions: Number(counts.rows[0]?.profiles ?? 0),
        values: Number(counts.rows[0]?.values ?? 0),
      },
      note:
        '工序类型与路线来自 route_revision/route_step（W2 后 1,386 条路线）；'
        + '标准工时本库全空（无真源）→ 页面显示「待业务提供」，不预置假值；'
        + 'yield_ratio 为源值，100（老路线默认占位）与锚点 1.0 页面标注为默认/未维护，工序级良率由工艺岗维护；参数定义与参数清单实体 0 行。',
    };
  });

  return routes;
}
