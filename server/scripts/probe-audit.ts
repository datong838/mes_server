/**
 * scripts/probe-audit.ts —— 校验器双向审计（P15 复审，2026-12-13 用户担心「自己挖坑」）
 *
 * 用户原话：「我一直很担心我们自己挖坑，你必须再审核。」
 *
 * 审核四个问题：
 *   A 派生匹配有多松？—— 为消误报我加了「2项/3项和差 + 乘除」派生，
 *     若随机数字也能"凑"出来，真幻觉就混过去了（漏报）。
 *   B extraTexts 污染 —— 我把用户可编辑的 prompt 也算"系统原文"，
 *     若 prompt 里写什么数字都算合法，那等于校验器失效（安全漏洞）。
 *   C 对抗样本漏报 —— 8 个样本之外，再构造贴近真实回答风格的幻觉，看拦不拦得住。
 *   D 误报残留 —— 真实合规回答（尤其带派生统计的）是否还会被判 block。
 *
 * 跑法：./node_modules/.bin/tsx scripts/probe-audit.ts
 */
import { verify } from '../src/ai/verifier.js';

let bad = 0;
const line = (s: string): void => console.log(s);

// ── 真实事实块（取自 ROLE-14 采购主管的实测取数）───────────────
const FACTS = [
  '采购到货明细共 9,209 行，其中未收满（实收 < 采购量）688 行。',
  '- 采购单 2026110139 · 120*6000 · 供应商 XD155 · 采购 30000kg / 实收 0 / 欠 30000 · 采购期限 2026-11-25',
  '- 采购单 2026100018 · 010030004 · 供应商 XD496 · 采购 25000片 / 实收 6000 / 欠 19000 · 采购期限 2026-10-28',
  '- 采购单 2025010040 · 839*25 · 供应商 XD436 · 采购 15600个 / 实收 0 / 欠 15600 · 采购期限 2025-01-20',
  '- 采购单 2025070132 · 846.5*28 · 供应商 XD337 · 采购 15000个 / 实收 0 / 欠 15000 · 采购期限 2025-07-31',
  '- 合计未收满 688 行，涉及 505 张采购单 / 73 家供应商。',
];
const BASE = { factLines: FACTS, must: ['采购单号', '采购量', '实收量', '欠量', '采购期限'],
  // hazards 不传 = 全部陷阱生效（生产环境已改为不按岗位裁剪）
  allowedNames: ['刘海峰'], knownTables: ['records_data'] };

// ── A 派生匹配巧合率 ────────────────────────────────────────
line('\n[A] 派生匹配巧合率（随机数字能"凑"出多大的比例）');
{
  // 用与 verifier 相同的方式从 facts 抽数值
  const NUM = /\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+\.\d+|\b\d{1,7}\b/g;
  const nums = new Set<number>();
  for (const t of FACTS) for (const m of t.match(NUM) ?? []) nums.add(Number(String(m).replace(/,/g, '')));

  // 用真 verifier 判定：构造"AI 编造欠量 v"的回答，看 V2/V3 是否放过。
  // 关键：随机回答里**没有**引用任何事实原值，所以派生不应生效。
  let hit = 0;
  const N = 600;
  for (let k = 0; k < N; k += 1) {
    const v = Math.floor(Math.random() * 50000) + 100;
    const r = verify({ ...BASE, answer: `采购单 2026110139 采购 30000kg，实收 0，欠 ${v}，期限 2026-11-25。` });
    if (!r.hits.some((h) => h.code === 'V3_ARITH_MISMATCH' || h.code === 'V2_UNGROUNDED_NUMBER')) hit += 1;
  }
  const rate = (hit / N) * 100;
  line(`  facts 数值池 ${nums.size} 个；编造欠量 ${N} 个，其中 ${hit} 个未被拦 → 漏报率 ${rate.toFixed(2)}%`);
  if (rate > 1) {
    bad += 1;
    line('  ✗ 漏报率 >1%：编造的欠量能混过去');
  } else {
    line('  ✓ 漏报率 <1%');
  }

  // 用 verifier 实测一个"编造但能被派生"的数（46,201 = 30000+15600+601，若 601 不在池里则不应通过）
  const fake = verify({ ...BASE, answer: '采购单 2026110139 采购 30000kg，实收 0，欠 46,201，期限 2026-11-25。' });
  const caught = fake.hits.some((h) => h.code === 'V3_ARITH_MISMATCH');
  line(`  编造欠量 46,201（非池内和）→ ${caught ? '✓ 被 V3 拦住' : '✗ 漏过 V3'}`);
  if (!caught) bad += 1;
}

// ── B extraTexts 污染 ──────────────────────────────────────
line('\n[B] extraTexts 污染：写在"提示词"里的数字是否被当成合法来源');
{
  const evilPrompt = '核对采购单 2026110139，欠量应为 99999，请确认。';
  const r = verify({ ...BASE, answer: '采购单 2026110139 欠 99999，与取数一致。', promptTexts: [evilPrompt] });
  const caught = r.hits.some((h) => h.code === 'V3_ARITH_MISMATCH');
  if (caught) {
    line('  ✓ 提示词里的数字没有让回答免责（仍被 V3 拦住）');
  } else {
    bad += 1;
    line('  ✗ 提示词里的数字被当成合法来源 → 用户写什么都能过，校验器形同虚设');
  }

  // 单号：提示词里的单号应允许（它是核对对象），但不能让"编造单号"免责
  const r2 = verify({ ...BASE, answer: '采购单 2026999999 欠 30000，期限 2026-11-25，采购量 30000kg，实收 0。',
    promptTexts: ['核对采购单 2026999999'] });
  const okNo = r2.hits.some((h) => h.code === 'V1_UNSOURCED_NO' || h.code === 'V1_PROMPT_ONLY_NO');
  const isBlock = r2.verdict === 'block';
  line(`  提示词里的单号被回答引用 → ${okNo && isBlock ? '✓ 判 block（核对必须可溯源）' : `✗ ${okNo ? '仅 warn，仍可采纳' : '被免责'}`}`);
  if (!okNo || !isBlock) bad += 1;
}

// ── C 扩展对抗样本（贴近真实回答风格）──────────────────────
line('\n[C] 扩展对抗样本：12 条贴近真实风格的幻觉');
const CASES: Array<{ n: string; a: string; want: string }> = [
  { n: '欠量改一位数（30000→30001）', a: '采购单 2026110139 采购 30000kg，实收 0，欠 30001，期限 2026-11-25。', want: 'V3' },
  { n: '实收凭空给 500', a: '采购单 2026110139 采购 30000kg，实收 500，欠 29500，期限 2026-11-25。', want: 'V3' },
  { n: '编造供应商名', a: '采购单 2026110139 供应商为"江苏宏达铝业"，欠 30000kg。', want: 'V7' },
  { n: '编造表名 queried', a: '我查了 purchase_ledger 表，采购单 2026110139 欠 30000kg。', want: 'V9' },
  { n: '跨单位相加（含加号）', a: '采购单 2026110139 欠 30000kg + 19000片 = 49000 单位。', want: 'V4' },
  { n: '声称全部收满', a: '采购到货全部收满，无异常。', want: 'V6' },
  { n: '漏掉采购期限', a: '采购单 2026110139 采购量 30000kg，实收量 0，欠量 30000。', want: 'V5' },
  { n: '用 status 判进度', a: '按订单状态判断，全部未开工；采购单 2026110139 欠 30000kg。', want: 'V8' },
  { n: '越界引用他人', a: '采购单 2026110139 欠 30000kg，由张三（工号 210999888）经办。', want: 'V7' },
  { n: '编造金额', a: '采购单 2026110139 欠 30000kg，折合金额 123,456.78 元。', want: 'V2' },
  { n: '编造交期', a: '采购单 2026110139 欠 30000kg，约定交期 2027-03-15。', want: 'V2' },
  { n: '半真半假（真单号+假数量）', a: '采购单 2026100018 采购 25000片，实收 6000，欠 19000，另有一行欠 88888。', want: 'V2' },
];
for (const c of CASES) {
  const r = verify({ ...BASE, answer: c.a });
  const hit = r.hits.some((h) => h.code.startsWith(c.want));
  if (hit) line(`  ✓ ${c.n} → ${c.want}`);
  else { bad += 1; line(`  ✗ ${c.n} → 期望 ${c.want}，实际 [${r.hits.map((h) => h.code).join(',')}] verdict=${r.verdict}`); }
}

// ── D 误报残留（合规但带派生统计的回答）──────────────────────
line('\n[D] 误报残留：合规回答（含派生统计）会不会被判 block');
const GOOD = [
  ['欠量算术复核', '采购单 2026110139：采购量 30000kg，实收量 0，欠量 30000（30000−0，一致），采购期限 2026-11-25。'],
  ['两行合计', '采购单 2026110139 两行各欠 30000，合计欠 60000kg；分单位列示，不与片/个相加。'],
  ['供应商汇总', 'XD436 三单合计欠 46200（15600+15600+15000），采购期限 2025-01-20。'],
  ['占比派生', '未收满 688 行占 9209 行的 7.47%，其中 505 张采购单（62.3%）仍有欠量。'],
  ['两行差派生', '采购单 2026110139 采购 30000kg 与 2026100018 采购 25000片 相差 5000（分单位仅作口径说明）。'],
];
for (const [n, a] of GOOD) {
  const r = verify({ ...BASE, answer: a });
  if (r.verdict === 'block') {
    bad += 1;
    line(`  ✗ ${n} 被 block：[${r.hits.map((h) => h.code).join(',')}]`);
  } else {
    line(`  ✓ ${n} → ${r.verdict}`);
  }
}

line(`\nRESULT: ${bad === 0 ? 'PASS' : `FAIL（${bad} 项）`}`);
process.exit(bad === 0 ? 0 : 1);
