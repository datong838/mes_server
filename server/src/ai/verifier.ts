/**
 * ai/verifier.ts —— AI 核对结果的确定性校验器（P15，2026-12-13 用户令）
 *
 * 用户原话：「怎么确保 AI 核对的结果靠谱？虽然人工采纳审批，但怎么约束 AI 自检自查。」
 *
 * 设计立场：**不靠提示词祈祷，靠可复算的代码。**
 *   人工采纳之前，系统先把"能算的都算一遍"：单号在不在取数里、数字对不对得上、
 *   必答项齐不齐、有没有踩数据陷阱、有没有把别人的数据安到本人头上。
 *
 * 九条校验（V1–V9），全部零 LLM：
 *   V1 引用存在性  回答里出现的单号，必须在本次事实块里出现过
 *   V2 数值落库    回答里带小数/千分位的数值，必须能在事实块数值集合里命中（容差 0.05）
 *   V3 算术复算    facts 声明的欠量/占比，若回答重复引用则必须一致
 *   V4 量纲隔离    同一句里把 kg 与 片/个/米 之类的数相加 → 违例
 *   V5 必答完整    profile.must 每项是否在回答中出现
 *   V6 漏报检测    facts 有异常而回答声称「无异常/全部收满/均已完成」
 *   V7 越界引用    出现事实块里没有的他人姓名/工号（且不属于本岗）
 *   V8 陷阱误用    见 data-hazards.suspectHazardMisuse
 *   V9 表字段真实  回答提到的表名必须真实存在
 *
 * 判定：block（V1/V2/V3/V4/V7/V8 命中）/ warn（V5/V6/V9）/ pass
 * 自审（L2）只能把 pass 降级，不允许升级——本文件不处理 L2，由调用方合并。
 */

import { suspectHazardMisuse } from './data-hazards.js';

export type VerdictLevel = 'pass' | 'warn' | 'block';

export interface VerdictHit {
  code: string;
  level: VerdictLevel;
  detail: string;
}

export interface Verdict {
  verdict: VerdictLevel;
  hits: VerdictHit[];
  stats: {
    refCount: number;
    numberCount: number;
    mustTotal: number;
    mustCovered: number;
    quotedNos: number;
    unsourcedNos: string[];
  };
}

export interface VerifyInput {
  answer: string;
  /** 本次装配进 system 的事实行（原文），用于抽单号/数值 */
  factLines: string[];
  /** 必答项（profile.must） */
  must: string[];
  /** 本岗引用的陷阱编号 */
  hazards?: string[];
  /** 允许出现的人名（本人）；其他姓名视为越界 */
  allowedNames?: string[];
  /** 已知不存在的表名（防"我查了 xxx 表"）——传真实表名白名单更稳 */
  knownTables?: string[];
  /**
   * 系统可信文本（本岗规则块、数据陷阱说明、按 itemId 重取的事项）。
   * 里面出现的数字（如陷阱里写的「−1163.62 ~ 999.08」、事项里的欠量）被引用不算编造。
   */
  extraTexts?: string[];
  /**
   * 核对指令文本（用户可编辑的 prompt）。
   * **不能与 extraTexts 同级**：prompt 里有用户/前端写进去的单号，若一律免责，
   * 那"写什么单号都能过"，校验器形同虚设（2026-12-13 双向审计发现，F46 修）。
   * 处理：只出现在 prompt 的单号 → warn「来源不明，需确认该单存在」；数值一律不认。
   */
  promptTexts?: string[];
}

const NO_RE = /\b\d{8,}\b/g;                 // 8 位以上纯数字 = 单号
const NUM_RE = /\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+\.\d+/g;   // 千分位或小数
/**
 * 纯整数（无千分位、无小数）。事实块里常见「采购 30000kg」，回答常写「30,000」——
 * 不把纯整数收进白名单就会把它判成编造（L2 演练实测，F42 修）。
 * 上限 7 位：8 位以上是单号，不进数值集合，避免「单号被当数量比对」。
 */
/**
 * 纯整数（1–7 位）。
 * **不能用 `\b\d{1,7}\b`**：`\b` 依赖 `\w`=[A-Za-z0-9_]，"30000kg" 里 3 与 k 之间没有边界，
 * 整个数匹配不到 → facts 池缺值 → AI 如实引用「采购 30000kg」反被判未溯源（审计实测，F46 修）。
 * 改用「前后不是数字/小数点」的断言。
 */
const INT_RE = /(?<![\d.])\d{1,7}(?![\d.])/g;
const UNIT_RE = /(kg|千克|公斤|片|个|米|吨|件|套|小时|h)/g;

const toNum = (s: string): number => Number(String(s).replace(/,/g, ''));

function collect(texts: string[]): { nos: Set<string>; nums: Set<number> } {
  const nos = new Set<string>();
  const nums = new Set<number>();
  for (const t of texts) {
    for (const m of t.match(NO_RE) ?? []) nos.add(m);
    // 单号也是数字，别把 8 位单号当"数量"比——只收带千分位或带小数点的
    for (const m of t.match(NUM_RE) ?? []) nums.add(toNum(m));
    for (const m of t.match(INT_RE) ?? []) nums.add(toNum(m));
  }
  return { nos, nums };
}

/**
 * 近似判定（容差）。
 * 原 0.05% 对 30,000 是 ±15 —— AI 把欠量写 30,001 也能过，等于放过改一位数（审计实测，F46 修）。
 * 现 0.002%（30,000 → ±0.6），绝对下限 0.01 兜住浮点误差。
 */
const near = (x: number, v: number): boolean =>
  Math.abs(x - v) <= Math.max(0.01, Math.abs(v) * 0.00002);

/**
 * 句子里出现的、且确实来自事实池的数值（= AI 在做算术时的"依据值"）。
 * 派生必须同句给依据：否则任意数字都能被"凑"出来——实测随机数巧合率 22.6%，
 * 等于给真幻觉开后门（2026-12-13 双向审计，F46 修）。
 */
/**
 * 句子里是否显式写了运算（+ − × ÷ = 合计/占比/相差 等）——决定小常量能否参与派生。
 * **必须先剔除日期**：交期「2026-11-25」里的连字符会被误当成减法运算符，
 * 于是"欠 30001"被 30000+1 解释成合规（审计实测，F46 修）。
 */
export function hasExplicitMath(sentence: string): boolean {
  const noDate = sentence
    .replace(/\d{4}-\d{1,2}-\d{1,2}/g, ' ')
    .replace(/\d{4}-\d{1,2}/g, ' ');
  return /[+＋\-−×÷=]|合计|共计|占比|相差|除以|乘以|之差|之和|平均/.test(noDate);
}

export function evidenceInSentence(sentence: string, factsNums: Set<number>): number[] {
  const out: number[] = [];
  for (const m of sentence.match(/\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+\.\d+|(?<![\d.])\d{1,7}(?![\d.])/g) ?? []) {
    const v = toNum(m);
    if ([...factsNums].some((x) => near(x, v))) out.push(v);
  }
  return out;
}

/**
 * 在事实数值集合里找近似值（容差）。
 * allowDerived=true 时额外接受**由事实数推导出的**值，但调用方必须传 evidence（同句依据值）：
 * evidence 为空 → 只接受精确命中，不做组合猜测。
 */
export function hitNumber(
  nums: Set<number>, v: number, allowDerived = false, evidence?: number[], allowConstant = false,
): boolean {
  if (nums.has(v) || [...nums].some((x) => near(x, v))) return true;
  if (!allowDerived) return false;
  // 同句没有引用任何事实原值 → 说明它没在做算术，组合出来的"巧合"不认
  // 注意：不能按上界 v 过滤——"30000 与 25000 相差 5000"里的两个数都大于结果（审计实测，F46 修）
  const basis = (evidence ?? []).filter((x) => x > 0);
  if (!basis.length) return false;
  /**
   * 小常量（1、2）只在**句子明确写了运算**时才参与：
   *   ✓ "其余 687 行（=688−1）" → 句中含 −，允许 688−1
   *   ✗ "欠 30001" → 句中无运算符，不允许 30000+1（否则改一位数就能过，审计实测，F46 修）
   */
  const arr = (allowConstant ? [...basis, 1, 2] : basis).slice(0, 30);
  // 两项：和 / 差
  for (let i = 0; i < arr.length; i += 1) {
    for (let j = i; j < arr.length; j += 1) {
      if (near(arr[i] + arr[j], v)) return true;
      if (near(Math.abs(arr[i] - arr[j]), v)) return true;
    }
  }
  // 三项：a+b+c（同供应商多单合计常见，如 15,600+15,600+15,000=46,200；L2 实测，F42 修）
  const set = new Set(arr);
  for (let i = 0; i < arr.length; i += 1) {
    for (let j = i; j < arr.length; j += 1) {
      const rest = v - (arr[i] + arr[j]);
      if (rest <= 0.05) continue;
      for (const c of set) {
        if (near(c, rest)) return true;
      }
    }
  }
  // 乘除派生：日均 = 594.5÷69 ≈ 8.6 小时、每笔 = 115843÷27307 ≈ 4.24 小时（L2 实测，F42 修）
  const small = arr.slice(0, 100);
  for (let i = 0; i < small.length; i += 1) {
    for (let j = 0; j < small.length; j += 1) {
      if (small[j] === 0) continue;
      if (near(small[i] / small[j], v)) return true;
      if (near(small[i] * small[j], v)) return true;
    }
  }
  return false;
}

/** 句子里是否出现两种量纲相加（粗筛：同句含「合计/共/相加」且有 ≥2 种单位） */
function unitMix(sentence: string): 'hard' | 'soft' | null {
  /**
   * 只在「真正的加法表达式」上判混加，不做关键词猜：
   *   ✗ 误判来源（L2 实测）："1 张采购单、2 个行项目"、"kg 与片不得跨单位相加" 这类话
   *   ✓ 真违例形态："30000kg + 19000片 = 49000"、"合计 30000kg 与 19000片 共 49000"
   */
  const U = '(kg|千克|公斤|片|个|米|吨|件|套|小时|h)';
  const expr = new RegExp(`\\d[\\d,.]*\\s*${U}\\s*[+＋]\\s*\\d`, 'i');
  if (expr.test(sentence)) return 'hard';
  // 「A单位…B单位…两者相加/合计共 N」这种把两种单位并进一个总量的形态
  const negated = /不得|不能|不可|未跨单位|不跨单位|禁止/.test(sentence);   // 口径说明不是违例
  if (negated) return null;
  const explicitAdd = /两者相加|两者合计|相加|加起来|之和/.test(sentence);   // 明确在做加法
  const softSum = /合计|共计|总共/.test(sentence);                        // 只是叙述"合计"
  if (!explicitAdd && !softSum) return null;
  const units = new Set<string>();
  for (const m of sentence.match(UNIT_RE) ?? []) units.add(m.toLowerCase());
  if (units.size < 2) return null;
  /**
   * 分级规则（L2 多轮实测打磨）：
   *   · 显式相加动作（"两者相加/相加/之和"）+ 两种单位 + **没有分列安全词** → hard（block）
   *   · 含「分单位/分别/各自/不得/隔离」等 → 是在讲"分列不合并"，soft（warn）
   *   · 只说「合计」 → soft
   * 这样「两者相加共 49000 单位」被拦，"分单位隔离…不得跨单位相加"不误杀。
   */
  // 否定式口径说明的形态很多："分单位隔离"、"不得跨单位相加"、"未与其他单位（片/个）相加"。
  // 用「否定词 + 8 字内 + 相加/合计」的间隔匹配，避免为了一个措辞反复补词（F49 修，真实回答实测）。
  const negThenAdd = /(?:未|不|没|不得|不能|不可|禁止)[^。；，]{0,8}(?:相加|合计|混加)/.test(sentence);
  const safety = negThenAdd
    || /分单位|分别|各自|独立列示|不得|不能|不可|未跨|不跨|隔离/.test(sentence);
  return explicitAdd && !safety ? 'hard' : 'soft';
}

export function verify(input: VerifyInput): Verdict {
  const answer = String(input.answer ?? '');
  const facts = input.factLines ?? [];
  const extra = input.extraTexts ?? [];
  const promptTexts = input.promptTexts ?? [];
  const factOnly = collect([...facts, ...extra]);          // 可信：facts + 系统文本
  const promptOnly = collect(promptTexts);                  // 仅指令：数值不认、单号只 warn
  const hits: VerdictHit[] = [];

  // ── V1 引用存在性：单号必须在「取数事实」里；只在核对指令里的降为 warn
  const quoted = Array.from(new Set(answer.match(NO_RE) ?? []));
  const inPrompt = quoted.filter((no) => !factOnly.nos.has(no) && promptOnly.nos.has(no));
  const unsourced = quoted.filter((no) => !factOnly.nos.has(no) && !promptOnly.nos.has(no));
  if (unsourced.length) {
    hits.push({
      code: 'V1_UNSOURCED_NO',
      level: 'block',
      detail: `回答引用了 ${unsourced.length} 个未在取数中出现的单号：${unsourced.slice(0, 5).join('、')}`,
    });
  }
  if (inPrompt.length) {
    // 只在核对指令里出现的单号 = 该单不在本次取数范围，无法核对。
    // 定 block：否则前端/用户在 prompt 里写任意单号都能"免责"（审计实测，F46 修）。
    hits.push({
      code: 'V1_PROMPT_ONLY_NO',
      level: 'block',
      detail: `${inPrompt.length} 个单号只出现在核对指令里、取数结果中查不到：${inPrompt.slice(0, 3).join('、')}（该单不在取数范围，无法核对；请先确认单据是否存在）`,
    });
  }

  // ── V2 数值落库：回答里的数量/金额必须能在事实里找到
  const badNums: string[] = [];        // ≥100 的关键数值对不上 → block
  const weakNums: string[] = [];       // <100 的小数字 / 年份期间 → 只提示
  // 回答里的数值：千分位/小数/**纯整数**（1–7 位，8 位以上是单号不在此列）。
  // 原实现只扫千分位与小数，导致「编造 2027-03-15 交期」「凭空 500」这类漏报（F46 修）。
  // 先把「千分位/小数」整体取出并从文本中剔除，再扫纯整数——
  // 否则 "62.3%" 会被拆出 "62"、"8.6" 会被拆出 "8"/"6"，全部判未溯源（审计实测误报，F46 修）
  const decParts = answer.match(NUM_RE) ?? [];
  let rest = answer;
  for (const m of decParts) rest = rest.replace(m, ' ');
  const intParts = (rest.match(/(?<![\d.])\d{1,7}(?![\d.])/g) ?? []).filter((x) => x.length <= 7);
  const answerNums = new Set<string>([...decParts, ...intParts]);
  for (const raw of answerNums) {
    const v = toNum(raw);
    const sent = answer.split(/[。\n；;]/).find((x) => x.includes(raw)) ?? '';
    if (hitNumber(factOnly.nums, v, true, evidenceInSentence(sent, factOnly.nums), hasExplicitMath(sent))) continue;
    // 容差/误差/精度口径里的小数（如「差 0.01」「容差 0.05」）是方法论声明，不是取数
    if (v < 1 && new RegExp(`(容差|误差|精度|四舍五入)[^。；]{0,10}${raw.replace(/[.,]/g, (m) => '\\' + m)}`).test(answer)) continue;
    // 百分比/占比：紧跟 % 的数值是 AI 基于事实分子分母算出的派生统计（62.3%、7.47%），
    // 属正当算术而非编造；要精确复算它需要分子分母同在，规则层已给出（L2 实测，F42 修）
    const at = answer.indexOf(raw) + raw.length;
    const after = answer.slice(at, at + 2);
    if (after.startsWith('%') || after.startsWith('％')) continue;
    // 小节编号（「2.1 交付端」「2.2 采购端」）：AI 分节写法，不是数值（L2 实测，F42 修）
    if (/^\d+\.\d+$/.test(raw)
        && new RegExp(`(^|[\\n|#*\\-])\\s*${raw.replace('.', '\\.')}\\s*[\\u4e00-\\u9fa5]`).test(answer)) continue;
    // 比率类派生（115,843 小时 / 27,307 笔 = 4.24 小时/笔）：单位带 "/" 属正当换算
    const afterUnit = answer.slice(at, at + 8);
    if (/\s*(小时|笔|日|人|台|单|行|件|kg|吨|个|片)\s*\//.test(afterUnit)) continue;
    // 年份（1990–2100）与期间编号（YYYYMM）是时间标识，不是"数量"——AI 列"缺 202510/202511"属正常
    if ((v >= 1990 && v <= 2100) || (raw.length === 6 && v >= 200001 && v <= 209912)) continue;
    // 小数点后位数统计等极小值（如「保留 2 位」）不判
    if (v < 10) continue;
    // 10–99 的小数字（条数/项数/序号）误判成本高、漏判成本低 → 降为提示，不阻断采纳
    if (v < 100) { weakNums.push(raw); continue; }
    badNums.push(raw);
  }
  if (badNums.length) {
    hits.push({
      code: 'V2_UNGROUNDED_NUMBER',
      level: 'block',
      detail: `回答里 ${badNums.length} 个数值在取数中找不到对应：${badNums.slice(0, 5).join('、')}`,
    });
  }
  if (weakNums.length) {
    hits.push({
      code: 'V2_SMALL_NUMBER',
      level: 'warn',
      detail: `回答里 ${weakNums.length} 个小数字（<100，可能是条数/序号）取数中没有：${weakNums.slice(0, 5).join('、')}`,
    });
  }

  // ── V3 算术复算：按「单号 ↔ 欠量」配对校验
  //   只说"这个数字在事实里出现过"不够：25000 可能是另一张单的采购量，
  //   把它当成这张单的欠量就是算错（对抗样本②就是这么漏过去的）。
  //   做法：从事实每行解析出 单号 → 欠量 的映射，再核回答里同一句的「单号…欠 X」。
  const oweMap = new Map<string, number>();
  for (const line of [...facts, ...extra]) {
    const no = line.match(/\b(\d{8,})\b/);
    const owe = line.match(/欠\s*([\d,]+(?:\.\d+)?)/);
    if (no && owe) oweMap.set(no[1], toNum(owe[1]));
  }
  const factText = [...facts, ...extra].join('\n');
  const badOwe: string[] = [];
  for (const sent of answer.split(/[。\n；;]/).filter(Boolean)) {
    const nos = sent.match(/\b\d{8,}\b/g) ?? [];
    const oweVals = Array.from(sent.matchAll(/欠\s*([\d,]+(?:\.\d+)?)/g)).map((m) => toNum(m[1]));
    if (!oweVals.length) continue;
    const mappedAll = nos.map((no) => oweMap.get(no)).filter((x): x is number => typeof x === 'number');
    // 句中单号数少于欠量值数 → 说明有汇总值（"XD436 三单合计欠 46,200（15,600+15,600+15,000）"），
    // 不能按单号逐个配对，改用全事实集合的派生校验（L2 实测，F42 修）
    const strictPair = mappedAll.length >= oweVals.length;
    for (const v of oweVals) {
      const mapped = strictPair ? mappedAll : [];
      if (!strictPair) {
        if (!hitNumber(factOnly.nums, v, true, evidenceInSentence(sent, factOnly.nums), hasExplicitMath(sent))) {
          badOwe.push(`欠 ${v}（汇总值与取数无法对上）`);
        }
        continue;
      }
      if (mapped.length) {
        // 句中有单号：
        //   · 单个单号 → 必须与该单欠量一致
        //   · 多个单号 → 属"这几张合计"的汇总语境，接受各单欠量之和（L2 实测 62,876.29，F42 修）
        const sum = mapped.reduce((a, b) => a + b, 0);
        const mappedOk = mapped.some((x) => near(x, v))
          || (mapped.length >= 2 && near(sum, v))
          || hitNumber(new Set(mapped), v, true, evidenceInSentence(sent, factOnly.nums), hasExplicitMath(sent));
        if (!mappedOk) {
          badOwe.push(`${nos[0]} 欠 ${v}（取数为 ${mapped.join('/')}）`);
        }
      } else {
        // 句中无单号：只要事实里出现过该欠量即可
        const plain = String(v);
        if (!new RegExp(`(^|[^\\d.])${plain.replace('.', '\\.')}([^\\d]|$)`).test(factText)
            && !hitNumber(factOnly.nums, v, true, evidenceInSentence(sent, factOnly.nums), hasExplicitMath(sent))) {
          badOwe.push(`欠 ${v}`);
        }
      }
    }
  }
  if (badOwe.length) {
    hits.push({
      code: 'V3_ARITH_MISMATCH',
      level: 'block',
      detail: `欠量与取数不一致：${badOwe.slice(0, 3).join('；')}（应等于 采购/订货 − 实收/已发）`,
    });
  }

  // ── V4 量纲隔离
  const sentences = answer.split(/[。\n；;]/).filter(Boolean);
  const kinds = sentences.map((x) => ({ x, k: unitMix(x) })).filter((o) => o.k);
  const hard = kinds.find((o) => o.k === 'hard');
  const soft = kinds.find((o) => o.k === 'soft');
  if (hard) {
    hits.push({
      code: 'V4_UNIT_MIXED',
      level: 'block',
      detail: `出现跨单位相加表达式：${hard.x.slice(0, 40)}…`,
    });
  } else if (soft) {
    hits.push({
      code: 'V4_UNIT_MIX_SUSPECT',
      level: 'warn',
      detail: `含「合计」且句中出现多种单位，请人工确认是否跨单位相加：${soft.x.slice(0, 40)}…`,
    });
  }

  // ── V5 必答完整
  const must = input.must ?? [];
  const norm = (m: string): string => m.replace(/[（(].*?[)）]/g, '')
    .replace(/[号量额数]$/, '')            // 「采购单号」→「采购单」，「实收量」→「实收」
    .trim();
  const covered = must.filter((m) => {
    const key = m.trim();
    if (key && answer.includes(key)) return true;
    // 「客户/供应商」这类二选一：命中任一段即算覆盖（L2 实测误报，F42 修）
    if (key.includes('/')) {
      const parts = key.split('/').map((x) => x.trim()).filter((x) => x.length >= 2);
      if (parts.some((x) => answer.includes(x))) return true;
    }
    const nk = norm(m);
    return nk.length >= 2 && answer.includes(nk);   // 放宽到主干词，避免「采购单」被判缺「采购单号」
  });
  // 回答明确声明「不覆盖 X」时，X 不算缺失——那是诚实口径声明，不是漏答
  const missing = must.filter((m) => {
    if (covered.includes(m)) return false;
    const key = m.replace(/[（(].*?[)）]/g, '').trim();
    if (!key) return true;
    const scopeDecl = /不覆盖|未覆盖|本次不涉及|不在本次/.test(answer);
    return !(scopeDecl && answer.includes(key.split('/')[0]));
  });
  if (missing.length) {
    hits.push({
      code: 'V5_INCOMPLETE',
      level: 'warn',
      detail: `缺必答项：${missing.join('、')}`,
    });
  }

  // ── V6 漏报：事实有异常而回答声称无异常
  const numericFacts = facts.join('\n').match(NUM_RE) ?? [];
  const claimNoIssue = /无异常|全部收满|均已收满|均已完成|没有问题|全部正常/.test(answer);
  if (claimNoIssue && numericFacts.length > 0 && unsourced.length === 0) {
    // 只在事实里确有非零数字时判（避免把"确实没有"误伤）
    const hasNonZero = numericFacts.some((x) => toNum(x) > 0);
    if (hasNonZero) {
      hits.push({
        code: 'V6_UNDERREPORT',
        level: 'warn',
        detail: '回答声称无异常，但取数里存在非零异常计数，需逐项说明',
      });
    }
  }

  // ── V7 越界引用：出现事实里没有的人名（且不是本人）
  // 只认「姓名（工号）/ 姓名(123456) / 姓名：工号」这类明确指人的形态——
  // 宽松中文正则会把「欠料聚合」「日未取得」当人名误判（F42 修）。
  const allowed = new Set((input.allowedNames ?? []).filter(Boolean));
  const nameHit: string[] = [];
  // 必须字面带「工号」二字，否则「算术复核（2026110139）」会被误当人名（F42 修）
  for (const m of answer.matchAll(/([\u4e00-\u9fa5]{2,4})\s*[（(：:]\s*工号\s*([A-Za-z]?\d{4,})/g)) {
    const nm = m[1];
    if (allowed.has(nm)) continue;
    if ([...facts, ...extra].some((f) => f.includes(nm))) continue;  // 取数里出现过的名字允许
    nameHit.push(nm);
  }
  if (nameHit.length) {
    hits.push({
      code: 'V7_OUT_OF_SCOPE',
      level: 'block',
      detail: `出现取数中不存在的姓名：${Array.from(new Set(nameHit)).slice(0, 3).join('、')}`,
    });
  }
  // 编造的供应商/客户/公司名（"江苏宏达铝业"这类）：不在事实中 → warn（公司名形态多，不敢 block）
  const orgHit: string[] = [];
  // 只认强企业后缀：「厂」太泛（全厂/本厂/到厂/回厂都是普通叙述），去掉（F49 修，真实回答实测）。
  for (const m of answer.matchAll(/[\u4e00-\u9fa5]{2,8}(?:铝业|铝材|金属|实业|集团|有限公司|股份公司|五金|贸易行)/g)) {
    const nm = m[0];
    if ([...facts, ...extra].some((f) => f.includes(nm))) continue;
    if (promptTexts.some((f) => f.includes(nm))) continue;
    orgHit.push(nm);
  }
  if (orgHit.length) {
    hits.push({
      code: 'V7_UNKNOWN_ORG',
      level: 'warn',
      detail: `出现取数中不存在的单位名：${Array.from(new Set(orgHit)).slice(0, 3).join('、')}`,
    });
  }

  // ── V8 陷阱误用
  const hz = suspectHazardMisuse(answer, input.hazards);
  if (hz.length) {
    hits.push({
      code: 'V8_HAZARD_MISUSE',
      level: 'block',
      detail: `踩数据陷阱：${hz.map((h) => `${h.id} ${h.target}`).join('；')}`,
    });
  }

  // ── V9 表字段真实性（回答声称查了某表/字段）
  const known = new Set((input.knownTables ?? []).map((t) => t.toLowerCase()));
  if (known.size) {
    const claimed: string[] = [];
    // 只认「查了/查询 X」「X 表」「from X」这类明确指表的说法；
    // 裸下划线标识符（created_at / employee_id）是字段名，不能当表名判（L2 实测误报，F42 修）
    const patterns = [
      /(?:查了|查询|查阅|从|来自|见)\s*`?([a-z_]{3,})`?/g,
      /`?([a-z_]{3,})`?\s*(?:表|table)/gi,
      /from\s+`?([a-z_]{3,})`?/gi,
    ];
    for (const re of patterns) {
      for (const m of answer.matchAll(re)) {
        const id = m[1].toLowerCase();
        if (!id.includes('_')) continue;          // 无下划线的词多半是普通单词
        if (!known.has(id)) claimed.push(id);
      }
    }
    if (claimed.length) {
      hits.push({
        code: 'V9_UNKNOWN_TABLE',
        level: 'warn',
        detail: `回答提到不在白名单的表：${Array.from(new Set(claimed)).slice(0, 3).join('、')}`,
      });
    }
  }

  const level: VerdictLevel = hits.some((h) => h.level === 'block')
    ? 'block'
    : hits.length ? 'warn' : 'pass';

  return {
    verdict: level,
    hits,
    stats: {
      refCount: factOnly.nos.size,
      numberCount: factOnly.nums.size,
      mustTotal: must.length,
      mustCovered: covered.length,
      quotedNos: quoted.length,
      unsourcedNos: unsourced,
    },
  };
}

/** L2 自审结果合并：只允许降级，不允许升级（防 AI 自我辩护）。 */
export function mergeSelfCritique(base: Verdict, critique: Array<{ kind: string; sentence?: string }>): Verdict {
  if (!critique.length) return base;                     // 自审说"没问题" → 不改判定
  const critical = critique.filter((c) => /矛盾|无证据|越界|编造/.test(c.kind));
  const hits = [...base.hits, ...critique.map((c) => ({
    code: 'L2_SELF_CRITIQUE',
    level: (critical.includes(c) ? 'block' : 'warn') as VerdictLevel,
    detail: `${c.kind}${c.sentence ? '：' + c.sentence.slice(0, 40) : ''}`,
  }))];
  // 只有 base 是 block 时不降级；否则按新命中级别
  const level: VerdictLevel = base.verdict === 'block'
    ? 'block'
    : hits.some((h) => h.level === 'block') ? 'block' : base.verdict === 'warn' ? 'warn' : 'warn';
  return { ...base, verdict: level, hits };
}
