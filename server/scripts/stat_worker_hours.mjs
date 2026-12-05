/**
 * stat_worker_hours.mjs —— 工人工时统计（A1 决策落地，2026-12-05）
 *
 * 用法（三命令，均幂等可重跑）：
 *   node scripts/stat_worker_hours.mjs backfill            # 全量回填：2024-08-10 ~ 昨天
 *   node scripts/stat_worker_hours.mjs daily               # 增量：昨天
 *   node scripts/stat_worker_hours.mjs monthly [YYYY-MM]   # 月汇总（缺省=上月）
 *
 * 存储设计（见 tasknet/A1工时统计方案-20261205.md）：
 *   statWorkerDaily   key={workerCode}-{date}   日明细：工时/笔数/工单数/分工序
 *   statWorkerMonthly key={workerCode}-{month}  月汇总：均值/主工序/熟练度刻度
 *
 * 统计口径：
 *   · 批量 GROUP BY（一条 SQL 出全部工人，不逐人查——457,230 行实测 <3s）；
 *   · startTime 为空的 2,630 行不参与（老库没填开工时间，不编日期）；
 *   · 工号 100% 命中 pubygxx（已核实），但脚本仍做防御：未命中记 unknown 名。
 *
 * 幂等：upsert on conflict (tenant_id, kind, key) do update——重跑覆盖、版本自增。
 */
import { Pool } from 'pg';

const DB = process.env.MES_DATABASE_URL
  ?? 'postgres://mrpmes@127.0.0.1:5432/mes_shard_01'; // 2026-12-06 起默认正式库
const TENANT = process.env.TENANT_ID ?? '11111111-1111-4111-8111-111111111111';

const pool = new Pool({ connectionString: DB, max: 4 });

const ymd = (d) => d.toISOString().slice(0, 10);
const yesterday = () => {
  const d = new Date(Date.now() - 86400000);
  return ymd(d);
};
const prevMonth = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth()).padStart(2, '0')}`; // 本月已开始的，默认汇总上月
};

/** 员工姓名映射（pubygxx） */
async function workerNames() {
  const r = await pool.query(
    `select coalesce(doc->>'ygdm','') code, coalesce(doc->>'ygxm','') name
       from records_data where tenant_id=$1 and kind='legacy.full.pubygxx'`, [TENANT]);
  return new Map(r.rows.map((x) => [x.code, x.name]));
}

/**
 * 日统计：某日期区间 → statWorkerDaily。
 * 一条聚合 SQL（批量，不逐人）：
 *   GROUP BY workerCode, date → 工时分钟（workHour 是小时数）/ 笔数 / 工单数 / 分工序明细
 */
async function statDaily(fromDate, toDate) {
  const names = await workerNames();
  const r = await pool.query(
    `select coalesce(doc->>'workerCode','') worker,
            left(coalesce(doc->>'startTime',''),10) d,
            sum(coalesce(nullif(doc->>'workHour','')::numeric,0)) hours,
            count(*)::int recs,
            count(distinct coalesce(doc->>'flowVouId',''))::int orders
       from records_data
      where tenant_id=$1 and kind='legacy.full.produceWorkers'
        and left(coalesce(doc->>'startTime',''),10) between $2 and $3
        and coalesce(doc->>'workerCode','') <> ''
      group by 1, 2`,
    [TENANT, fromDate, toDate]);

  // 分工序（每工人每天的前 8 道工序，避免 doc 过大）
  const proc = await pool.query(
    `select coalesce(doc->>'workerCode','') worker,
            left(coalesce(doc->>'startTime',''),10) d,
            coalesce(doc->>'flowVouCx','') cx,
            sum(coalesce(nullif(doc->>'workHour','')::numeric,0)) hours
       from records_data
      where tenant_id=$1 and kind='legacy.full.produceWorkers'
        and left(coalesce(doc->>'startTime',''),10) between $2 and $3
        and coalesce(doc->>'workerCode','') <> '' and coalesce(doc->>'flowVouCx','') <> ''
      group by 1, 2, 3`,
    [TENANT, fromDate, toDate]);
  const procMap = new Map();
  for (const p of proc.rows) {
    const k = `${p.worker}|${p.d}`;
    if (!procMap.has(k)) procMap.set(k, []);
    procMap.get(k).push({ code: p.cx, minutes: Math.round(Number(p.hours) * 60) });
  }

  let n = 0;
  for (const row of r.rows) {
    const key = `${row.worker}-${row.d}`;
    const doc = {
      workerCode: row.worker,
      workerName: names.get(row.worker) ?? '(未知工号)',
      date: row.d,
      workMinutes: Math.round(Number(row.hours) * 60),
      records: row.recs,
      workOrders: row.orders,
      processes: (procMap.get(`${row.worker}|${row.d}`) ?? [])
        .sort((a, b) => b.minutes - a.minutes).slice(0, 8),
    };
    await pool.query(
      `insert into records_data (tenant_id, kind, key, doc, version, created_at, updated_at)
       values ($1,'statWorkerDaily',$2,$3::jsonb,1,now(),now())
       on conflict (tenant_id, kind, key)
       do update set doc=excluded.doc, version=records_data.version+1, updated_at=now()`,
      [TENANT, key, JSON.stringify(doc)]);
    n += 1;
  }
  return n;
}

/**
 * 月汇总：某月全部日统计 → statWorkerMonthly。
 * 附带熟练度刻度 efficiencyScore：
 *   该工人当月 avgDaily ÷ 同主工序全体 avgDaily 的中位数。
 *   >1 = 快于同工序中位；<1 = 慢。样本 <10 天打折标注（供排工参考，非考核）。
 */
async function statMonthly(month) {
  const names = await workerNames();
  // 每人当月
  // 月匹配直接按 doc->>date（like 通配符对不定长工号会错配，2026-12-05 回填时踩过：
  // `_______2026-11-%` 匹配 9 位工号的 key 失败 → 月汇总 0 条）
  const per = await pool.query(
    `select doc from records_data
      where tenant_id=$1 and kind='statWorkerDaily'
        and left(doc->>'date',7)=$2`,
    [TENANT, month]);
  const rows = per.rows.map((x) => x.doc).filter((d) => String(d.date ?? '').startsWith(month));
  if (rows.length === 0) return 0;

  const byWorker = new Map();
  for (const d of rows) {
    const w = String(d.workerCode ?? '');
    if (!byWorker.has(w)) byWorker.set(w, []);
    byWorker.get(w).push(d);
  }

  // 全厂分工序日均值（算中位数用）
  const procAll = new Map(); // cx → [minutes...]
  for (const d of rows) {
    for (const p of d.processes ?? []) {
      if (!procAll.has(p.code)) procAll.set(p.code, []);
      procAll.get(p.code).push(p.minutes);
    }
  }
  const median = (arr) => {
    if (!arr.length) return null;
    const s = [...arr].sort((a, b) => a - b);
    return s[Math.floor(s.length / 2)];
  };
  const procMedian = new Map();
  for (const [cx, arr] of procAll) procMedian.set(cx, median(arr));

  let n = 0;
  for (const [w, days] of byWorker) {
    const totalMinutes = days.reduce((a, d) => a + Number(d.workMinutes ?? 0), 0);
    const activeDays = days.length;
    const avgDaily = activeDays > 0 ? Math.round(totalMinutes / activeDays) : 0;
    // 主工序：该工人当月工时最大的工序
    const myProc = new Map();
    for (const d of days) {
      for (const p of d.processes ?? []) myProc.set(p.code, (myProc.get(p.code) ?? 0) + p.minutes);
    }
    const topProcs = [...myProc.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3)
      .map(([code, minutes]) => ({ code, minutes }));
    const mainProc = topProcs[0]?.code ?? '';
    // 熟练度：主工序上，我的日均 vs 全厂同工序中位
    const base = procMedian.get(mainProc);
    const myMainDaily = topProcs[0] ? Math.round(topProcs[0].minutes / activeDays) : 0;
    const score = base && base > 0 ? Math.round((myMainDaily / base) * 100) / 100 : null;

    const doc = {
      workerCode: w,
      workerName: names.get(w) ?? String(days[0].workerName ?? w),
      month,
      totalMinutes,
      avgDailyMinutes: avgDaily,
      activeDays,
      topProcesses: topProcs,
      efficiencyScore: score,
      scoreBasis: score === null ? '无同工序基准' : `${mainProc} 日均 ${myMainDaily} / 全厂中位 ${base} 分钟`,
      monthsSampled: 1, // 单月记录；跨月趋势由查询层聚合
      note: activeDays < 10 ? '样本不足 10 天，分数打折看' : '',
    };
    const key = `${w}-${month}`;
    await pool.query(
      `insert into records_data (tenant_id, kind, key, doc, version, created_at, updated_at)
       values ($1,'statWorkerMonthly',$2,$3::jsonb,1,now(),now())
       on conflict (tenant_id, kind, key)
       do update set doc=excluded.doc, version=records_data.version+1, updated_at=now()`,
      [TENANT, key, JSON.stringify(doc)]);
    n += 1;
  }
  return n;
}

async function main() {
  const cmd = process.argv[2];
  const t0 = Date.now();
  if (cmd === 'backfill') {
    // 全量：数据最早日 ~ 昨天。先算月集合再逐月跑（月汇总依赖完整月）。
    const r = await pool.query(
      `select min(left(doc->>'startTime',10)) d from records_data
        where tenant_id=$1 and kind='legacy.full.produceWorkers' and coalesce(doc->>'startTime','')<>''`, [TENANT]);
    const from = r.rows[0]?.d ?? '2024-08-10';
    const to = yesterday();
    console.log(`[backfill] ${from} ~ ${to}`);
    const days = await statDaily(from, to);
    // 逐月汇总（含不完整首尾月——如实，月内 activeDays 会少于整月）
    const months = new Set();
    for (let d = new Date(`${from}T00:00:00`); d <= new Date(`${to}T00:00:00`); d.setMonth(d.getMonth() + 1)) {
      months.add(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`);
    }
    let m = 0;
    for (const mm of months) m += await statMonthly(mm);
    console.log(`[backfill] 日统计 ${days} 条，月汇总 ${m} 条（${months.size} 个月），${((Date.now() - t0) / 1000).toFixed(1)}s`);
  } else if (cmd === 'daily') {
    const d = yesterday();
    const n = await statDaily(d, d);
    console.log(`[daily] ${d}: ${n} 条，${((Date.now() - t0) / 1000).toFixed(1)}s`);
  } else if (cmd === 'monthly') {
    const mm = process.argv[3] ?? prevMonth();
    const n = await statMonthly(mm);
    console.log(`[monthly] ${mm}: ${n} 条，${((Date.now() - t0) / 1000).toFixed(1)}s`);
  } else {
    console.error('用法: node stat_worker_hours.mjs backfill | daily | monthly [YYYY-MM]');
    process.exit(1);
  }
  await pool.end();
}

main().catch(async (e) => {
  console.error('统计失败：', e.message);
  await pool.end();
  process.exit(1);
});
