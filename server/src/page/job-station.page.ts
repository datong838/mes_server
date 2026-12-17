/**
 * job-station.page.ts —— 岗位目录（老库 pubJobStation 39 + employeeStation 1,276，2026-12-10）
 *
 * 为什么建：`reviewRoleBrowse` 页面讲「岗位目录」，但它挂的端点返回的是账号权限位（语义不符，已登记跳过）。
 * 真正的岗位档案一直在老库，此前无任何端点读。
 *
 * 数据事实（实测）：
 *   · pubJobStation 39 行 = 39 个岗位，12 个部门；字段含 stationName（岗位名）/ bmdm（部门）/
 *     workHours（工时，多数 12）/ startWorkHour~endWorkMin（班次）/ fixSalary（固定工资）/ fixSalaryType /
 *     produceRatio（生产提成比例）/ testRatio / stationLevel（级别）/ promotionStation（晋升岗位）/
 *     allowRestDays（可休天数）/ leaveMinusAmount + leaveMinusType（请假扣款）
 *   · employeeStation 1,276 行，仅覆盖 11 个岗位、约 1,200 名员工（不是全员 3,460）
 *     `dataType` 两值：1 → 1,019 条 / 1,007 人；0 → 257 条 / 257 人。**老库未标含义，不推断**
 *   · 在岗人数最多：操作工 969 人、巡检/出货检/驻厂检 11、技术工程师 5、仓库管理员/叉车工 5
 *
 * 端点：GET page/job-station?keyword=&page=&pageSize=
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput, num, str } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';

export interface JobStationRouteDef {
  path: string;
  method: 'GET';
  kind: 'query';
}

export const JOB_STATION_PAGES: JobStationRouteDef[] = [
  { path: 'page/job-station', method: 'GET', kind: 'query' },
];

export function createJobStationHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  routes.set('GET page/job-station', async (input) => {
    const { query } = asPageInput(input);
    const page = Math.max(1, num(query?.page, 1));
    const pageSize = Math.min(200, num(query?.pageSize, 50));
    const keyword = (str(query?.keyword) ?? '').trim();
    const tenantId = currentTenantId();

    const args: unknown[] = [tenantId];
    let kw = '';
    if (keyword) {
      args.push(`%${keyword}%`);
      kw = `and (coalesce(s.doc->>'stationName','') ilike $2 or coalesce(d.name,'') ilike $2)`;
    }

    // 在岗人数按 stationId 聚合。employeeStation 覆盖不全（11/39 岗位、约 1,200/3,460 人），
    // 所以 0 人的岗位照常列出，不隐藏——「没有在岗记录」和「没有这个岗位」是两件事。
    const HC = `
      select doc->>'stationId' sid, count(distinct doc->>'ygdm')::text n
        from records_data
       where tenant_id=$1 and kind='legacy.full.employeeStation'
         and coalesce(doc->>'stationId','') <> ''
       group by doc->>'stationId'`;

    const rows = await pool.query<{
      sid: string; name: string; dept_code: string; dept_name: string;
      hours: string; start_h: string; end_h: string; salary: string; salary_type: string;
      prod_ratio: string; test_ratio: string; level: string; promote: string;
      rest_days: string; headcount: string;
    }>(
      `select coalesce(s.doc->>'stationId','') sid,
              coalesce(s.doc->>'stationName','') name,
              coalesce(s.doc->>'bmdm','') dept_code,
              coalesce(d.name,'') dept_name,
              coalesce(s.doc->>'workHours','') hours,
              coalesce(s.doc->>'startWorkHour','') start_h,
              coalesce(s.doc->>'endWorkHour','') end_h,
              coalesce(s.doc->>'fixSalary','') salary,
              coalesce(s.doc->>'fixSalaryType','') salary_type,
              coalesce(s.doc->>'produceRatio','') prod_ratio,
              coalesce(s.doc->>'testRatio','') test_ratio,
              coalesce(s.doc->>'stationLevel','') level,
              coalesce(s.doc->>'promotionStation','') promote,
              coalesce(s.doc->>'allowRestDays','') rest_days,
              coalesce(hc.n,'0') headcount
         from records_data s
         left join department d on d.tenant_id=s.tenant_id and d.code=btrim(s.doc->>'bmdm')
         left join (${HC}) hc on hc.sid = s.doc->>'stationId'
        where s.tenant_id=$1 and s.kind='legacy.full.pubJobStation' ${kw}
        order by coalesce(hc.n,'0')::int desc, s.doc->>'stationId'
        offset $${args.length + 1} limit $${args.length + 2}`,
      [...args, (page - 1) * pageSize, pageSize]);

    const agg = await pool.query<{ stations: string; depts: string }>(
      `select count(*)::text stations, count(distinct s.doc->>'bmdm')::text depts
         from records_data s
         left join department d on d.tenant_id=s.tenant_id and d.code=btrim(s.doc->>'bmdm')
        where s.tenant_id=$1 and s.kind='legacy.full.pubJobStation' ${kw}`, args);

    const empAgg = await pool.query<{ recs: string; emps: string; covered: string; total: string }>(
      `select (select count(*) from records_data
                where tenant_id=$1 and kind='legacy.full.employeeStation')::text recs,
              (select count(distinct doc->>'ygdm') from records_data
                where tenant_id=$1 and kind='legacy.full.employeeStation')::text emps,
              (select count(distinct doc->>'stationId') from records_data
                where tenant_id=$1 and kind='legacy.full.employeeStation')::text covered,
              (select count(*) from employee where tenant_id=$1)::text total`, [tenantId]);

    return {
      items: rows.rows.map((r) => ({
        stationId: r.sid,
        stationName: r.name,
        deptCode: r.dept_code,
        deptName: r.dept_name,
        workHours: r.hours === '' ? null : Number(r.hours),
        shiftStartHour: r.start_h === '' ? null : Number(r.start_h),
        shiftEndHour: r.end_h === '' ? null : Number(r.end_h),
        // fixSalary 在 39 个岗位里**全部为 0**（老库从未填过薪资），0 不等于「工资 0 元」，
        // 按「没数据就不展示」返回 null，页面显示「未设置」。
        fixedSalary: r.salary === '' || Number(r.salary) === 0 ? null : Number(r.salary),
        salaryType: r.salary_type,
        produceRatio: r.prod_ratio === '' ? null : Number(r.prod_ratio),
        testRatio: r.test_ratio === '' ? null : Number(r.test_ratio),
        stationLevel: r.level,
        promotionStationId: r.promote,
        allowRestDays: r.rest_days === '' ? null : Number(r.rest_days),
        headcount: Number(r.headcount),
      })),
      total: Number(agg.rows[0]?.stations ?? 0),
      summary: {
        stations: Number(agg.rows[0]?.stations ?? 0),
        departments: Number(agg.rows[0]?.depts ?? 0),
        assignmentRecords: Number(empAgg.rows[0]?.recs ?? 0),
        coveredEmployees: Number(empAgg.rows[0]?.emps ?? 0),
        coveredStations: Number(empAgg.rows[0]?.covered ?? 0),
        employeeTotal: Number(empAgg.rows[0]?.total ?? 0),
      },
      page, pageSize,
      note: '岗位目录来自现有数据 pubJobStation（39 个岗位，含工时/班次/提成比例/级别/晋升岗位/可休天数）。'
        + '**fixedSalary 在 39 个岗位里全部为 0 —— 现有数据从未填过薪资，故返回 null 而不是 0**（0 元工资是假信息）。'
        + 'produceRatio（生产提成比例）有 19 个岗位 > 0，是真值。'
        + 'headcount 来自 employeeStation 的在岗记录，**只覆盖 11/39 个岗位、1,007/4,030 人**，'
        + '0 人的岗位照常列出（没有在岗记录 ≠ 没有这个岗位）。'
        + 'employeeStation.dataType 现有数据未标含义（1: 1,019 条 / 0: 257 条），本端点不推断、不用于过滤。',
    };
  });

  return routes;
}
