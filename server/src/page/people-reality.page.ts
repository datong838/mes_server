/**
 * people-reality.page.ts —— 人事（员工/任职/合同）真数底（2026-12-11 Q94）
 *
 * 背景：/page/personnel-change 与 /page/payroll-sources 显示的是编造员工与编号
 *   （ZY-2026-0098 / 张明 RY-2026-016 / 林薇 / 李明 EMP-2026-024 / GZ-2026-0132），
 *   而真库里员工、任职、合同都是真实数据。
 *
 * 真库实测（2026-12-11，mes_shard_01，租户 1111…）：
 *   employee 4,030（code=140101001 刘海峰 / 140201002 肖大柱 / 140201003 庞聚亚，status active|left）
 *   employment_assignment 1,039   employment_contract 115
 *   position 80                   department 46
 *   employment_contract_renewal 0  operator_qualification 0
 *   payroll_run 1（LEGACY_DEFAULT_payroll_run）/ payroll_line 1 —— 工资一次都没算过
 *
 * 端点：
 *   GET page/people-reality
 */
import type { Pool } from 'pg';
import type { HandlerFn } from '../http/server.js';
import { asPageInput } from './page-support.js';
import { currentTenantId } from '../http/request-context.js';

export interface PeopleRealityRouteDef {
  path: string;
  method: 'GET';
  kind: 'query';
}

export const PEOPLE_REALITY_PAGES: PeopleRealityRouteDef[] = [
  { path: 'page/people-reality', method: 'GET', kind: 'query' },
];

const num = (v: unknown, fallback = 0): number => {
  const x = Number(v);
  return Number.isFinite(x) ? x : fallback;
};

const day = (v: unknown): string => (v ? new Date(v as string).toISOString().slice(0, 10) : '');

export function createPeopleRealityHandlers(pool: Pool): Map<string, HandlerFn> {
  const routes = new Map<string, HandlerFn>();

  routes.set('GET page/people-reality', async (input) => {
    asPageInput(input);
    const tenantId = currentTenantId();

    const counts = await pool.query(
      `select
         (select count(*)::int from employee where tenant_id=$1) employees,
         (select count(*)::int from employee where tenant_id=$1 and status='active') employees_active,
         (select count(*)::int from employee where tenant_id=$1 and status<>'active') employees_inactive,
         (select count(*)::int from employment_assignment where tenant_id=$1) assignments,
         (select count(*)::int from employment_contract where tenant_id=$1) contracts,
         (select count(*)::int from employment_contract_renewal where tenant_id=$1) contract_renewals,
         (select count(*)::int from operator_qualification where tenant_id=$1) operator_qualifications,
         (select count(*)::int from position where tenant_id=$1) positions,
         (select count(*)::int from department where tenant_id=$1) departments,
         (select count(*)::int from payroll_run where tenant_id=$1) payroll_runs,
         (select count(*)::int from payroll_line where tenant_id=$1) payroll_lines,
         (select count(*)::int from labor_entry where tenant_id=$1) labor_entries`,
      [tenantId],
    );
    const c = counts.rows[0] ?? {};

    const assignments = await pool.query(
      `select e.code as employee_code, e.name as employee_name,
              d.name as department_name, a.valid_from, a.valid_to, a.assignment_kind
         from employment_assignment a
         join employee e on e.id = a.employee_id and e.tenant_id = a.tenant_id
         left join department d on d.id = a.department_id and d.tenant_id = a.tenant_id
        where a.tenant_id = $1
        order by a.valid_from desc nulls last
        limit 10`,
      [tenantId],
    );

    const contracts = await pool.query(
      `select k.contract_no, k.starts_on, k.ends_on, k.status,
              e.code as employee_code, e.name as employee_name
         from employment_contract k
         join employee e on e.id = k.employee_id and e.tenant_id = k.tenant_id
        where k.tenant_id = $1
        order by k.starts_on desc nulls last
        limit 10`,
      [tenantId],
    );

    const employees = await pool.query(
      `select code, name, status
         from employee
        where tenant_id = $1
        order by code
        limit 20`,
      [tenantId],
    );

    const totals = {
      employees: num(c.employees),
      employeesActive: num(c.employees_active),
      employeesInactive: num(c.employees_inactive),
      assignments: num(c.assignments),
      contracts: num(c.contracts),
      contractRenewals: num(c.contract_renewals),
      operatorQualifications: num(c.operator_qualifications),
      positions: num(c.positions),
      departments: num(c.departments),
      payrollRuns: num(c.payroll_runs),
      payrollLines: num(c.payroll_lines),
      laborEntries: num(c.labor_entries),
    };

    return {
      summary: totals,
      assignments: assignments.rows.map((r) => ({
        employeeCode: r.employee_code ?? '',
        employeeName: r.employee_name ?? '',
        departmentName: r.department_name ?? '',
        validFrom: day(r.valid_from),
        validTo: day(r.valid_to),
        kind: r.assignment_kind ?? '',
      })),
      contracts: contracts.rows.map((r) => ({
        contractNo: r.contract_no ?? '',
        employeeCode: r.employee_code ?? '',
        employeeName: r.employee_name ?? '',
        startsOn: day(r.starts_on),
        endsOn: day(r.ends_on),
        status: r.status ?? '',
      })),
      employees: employees.rows.map((r) => ({
        code: r.code ?? '',
        name: r.name ?? '',
        status: r.status ?? '',
      })),
      available: totals.assignments > 0 || totals.contracts > 0,
      reason: totals.assignments > 0 || totals.contracts > 0
        ? `现有数据有 ${totals.employees} 名员工、${totals.assignments} 条任职、${totals.contracts} 份合同，可按原件核对。`
        : '现有数据没有任职与合同原件。',
      note: `员工 ${totals.employees}（在册 ${totals.employeesActive} / 非在册 ${totals.employeesInactive}）、`
        + `岗位 ${totals.positions}、部门 ${totals.departments}；`
        + `合同续签 ${totals.contractRenewals}、作业资格 ${totals.operatorQualifications}；`
        + `工资草算 ${totals.payrollRuns}（历史迁移记录）、工资行 ${totals.payrollLines}、工时记录 ${totals.laborEntries} —— `
        + '工资尚未真实计算过，本页不显示任何金额。',
    };
  });

  return routes;
}
