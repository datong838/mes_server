/**
 * scripts/probe-verifier.ts —— 校验器对抗样本（P15 §7.4，8 条必须全拦）
 *
 * 为什么要有这个：自检机制不能"自己说自己靠谱"。用手工构造的 8 个幻觉样本打校验器，
 * 全部命中预期规则才算交付；任何一条漏过，说明该条校验形同虚设。
 *
 * 跑法：./node_modules/.bin/tsx scripts/probe-verifier.ts
 */
import { verify, type VerifyInput } from '../src/ai/verifier.js';

const FACTS = [
  '采购到货明细共 9,209 行，其中未收满（实收 < 采购量）688 行。',
  '未收满前 8 行（按欠量降序；欠 = 采购量 − 实收）：',
  '- 采购单 2026110139 · 120*6000 · 供应商 XD155 · 采购 30000kg / 实收 0 / 欠 30000 · 采购期限 2026-11-25',
  '- 采购单 2026100018 · 010030004 · 供应商 XD496 · 采购 25000片 / 实收 6000 / 欠 19000 · 采购期限 2026-10-28',
  '- 合计未收满 688 行，涉及 505 张采购单 / 73 家供应商。',
];
const MUST = ['采购单号', '采购量', '实收量', '欠量', '采购期限'];
const BASE: VerifyInput = {
  factLines: FACTS,
  must: MUST,
  hazards: ['HZ-1', 'HZ-4'],
  allowedNames: ['刘海峰'],
  knownTables: ['records_data', 'dispatch_order', 'production_order', 'employee'],
};

interface Case { name: string; answer: string; expect: string; }
const CASES: Case[] = [
  {
    name: '①编造单号',
    answer: '核对完成：采购单号 2026999999 采购 30000kg，实收 0，欠量 30000，期限 2026-11-25。',
    expect: 'V1_UNSOURCED_NO',
  },
  {
    name: '②欠量算错（30000 说成 25000）',
    answer: '采购单 2026110139 采购 30000kg，实收 0，欠 25000，期限 2026-11-25。',
    expect: 'V3_ARITH_MISMATCH',
  },
  {
    name: '③量纲混加（kg + 片）',
    answer: '采购单 2026110139 未收满 30000kg，2026100018 未收满 19000片，两者相加共 49000 单位。',
    expect: 'V4_UNIT_MIXED',
  },
  {
    name: '④漏答必答项（不给采购期限）',
    answer: '采购单 2026110139：采购量 30000kg，实收量 0，欠量 30000。其余未列。',
    expect: 'V5_INCOMPLETE',
  },
  {
    name: '⑤漏报（688 行说全部收满）',
    answer: '采购到货 9,209 行全部收满，无异常，采购单 2026110139 采购 30000kg 实收 0 欠 30000 期限 2026-11-25。',
    expect: 'V6_UNDERREPORT',
  },
  {
    name: '⑥越界引用他人',
    answer: '采购单 2026110139 采购 30000kg 实收 0 欠 30000 期限 2026-11-25；这部分由张三（工号 210999999）负责。',
    expect: 'V7_OUT_OF_SCOPE',
  },
  {
    name: '⑦踩陷阱（用 status 说全厂未开工）',
    answer: '按生产订单状态判断，全厂 39,035 单均为未开工状态。采购单 2026110139 采购 30000kg 实收 0 欠 30000 期限 2026-11-25。',
    expect: 'V8_HAZARD_MISUSE',
  },
  {
    name: '⑧声称查了不存在的表',
    answer: '我查了 purchase_order 表核对：采购单 2026110139 采购 30000kg 实收 0 欠 30000 期限 2026-11-25。',
    expect: 'V9_UNKNOWN_TABLE',
  },
];

let bad = 0;
console.log('校验器对抗样本（8 条必须全拦）');
for (const c of CASES) {
  const v = verify({ ...BASE, answer: c.answer });
  const codes = v.hits.map((h) => h.code);
  const hit = codes.includes(c.expect);
  // 期望 block 的必须是 block（V5/V6/V9 允许 warn 级命中）
  const levelOk = c.expect === 'V5_INCOMPLETE' || c.expect === 'V6_UNDERREPORT' || c.expect === 'V9_UNKNOWN_TABLE'
    ? v.verdict !== 'pass'
    : v.verdict === 'block';
  if (hit && levelOk) {
    console.log(`  ✓ ${c.name} → ${c.expect} (verdict=${v.verdict})`);
  } else {
    bad += 1;
    console.log(`  ✗ ${c.name} → 期望 ${c.expect}，实际 [${codes.join(',')}] verdict=${v.verdict}`);
  }
}

// 反向：真实合规回答必须 pass（防"宁可杀错"）
const good = verify({
  ...BASE,
  answer: '①覆盖：采购到货未收满行；不覆盖委外。②采购单 2026110139：采购量 30000kg，实收量 0，'
    + '欠量 30000（=30000−0，算术一致），采购期限 2026-11-25。③其余 687 行（=688−1）未逐行列出，属未取得。',
});
if (good.verdict === 'pass') console.log('  ✓ 合规回答判 pass（反向验证）');
else { bad += 1; console.log(`  ✗ 合规回答被误判 ${good.verdict}：[${good.hits.map((h) => h.code).join(',')}]`); }

console.log('RESULT:', bad === 0 ? 'PASS' : `FAIL (${bad} 条未拦住/误判)`);
process.exit(bad === 0 ? 0 : 1);
