#!/usr/bin/env tsx
/**
 * gen-entity-kind-map.ts —— 步 5：实体 → kind 映射（P0）。
 *
 * 要解决的问题（评审 A-1）：`records_data` 的主键若用 `${apiId}:${方法}` 派生 kind，
 * 版本边界就切在 **api** 上；而同一业务实体可能被多个 api 读写（实测
 * `quality.samplePiece.dispose` 与 `extendRetention` 操作同一个 piece），
 * 于是同一实体落成两行、version 各管各的 → **跨 api 的 CAS 静默失效**。
 *
 * 所以 kind 必须切在 **实体** 上。本脚本做机器能做的部分：
 *   · 扫 43 条 api 的 repo 接口，抽出每个方法的 (方法名, key 参数, 返回类型)
 *   · 由返回类型推断实体（`PieceControlRecord` → pieceControl；`void`/`boolean` 则从方法名推断）
 *   · 按「域 + 实体」聚合，找出被多个 api 共用的实体（必须同 kind）
 *
 * 判断留白：类型推断不出的方法标 `?`，由人工裁定，不猜。
 *
 * 只读分析。用法：tsx scripts/gen-entity-kind-map.ts [--json]
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const HERE = dirname(fileURLToPath(import.meta.url));
const SERVER = join(HERE, '..');
const NEEDS = join(SERVER, 'src', 'http', 'needs-repository.json');
const MANIFEST = join(SERVER, 'src', 'http', 'handler-manifest.json');
const OUT_DIR = join(SERVER, 'scripts', 'out');
const OUT_JSON = join(OUT_DIR, 'entity-kind-map.json');
const OUT_CSV = join(OUT_DIR, 'entity-kind-map.csv');

interface MethodEntity {
  iface: string;
  method: string;
  /** 访问性质：读/写/判定。 */
  access: 'read' | 'write' | 'probe';
  /** 推断出的实体名（camelCase，已去 Record/Stored 前后缀）。 */
  entity: string;
  /** 推断依据：return-type / method-name / unknown。 */
  basis: string;
  /** 第一个参数的名称与类型（决定 key 怎么取）。 */
  keyParam: string;
  returns: string;
}

interface ApiEntities {
  apiId: string;
  domain: string;
  file: string;
  methods: MethodEntity[];
}

/** Promise<T> → T；readonly T[] / T[] → T。 */
function unwrap(returns: string): { core: string; many: boolean } {
  let t = returns.replace(/\s+/g, '');
  t = t.replace(/^(Promise|Thenable)</, '').replace(/>$/, '');
  let many = false;
  if (/^(ReadonlyArray<|Array<)/.test(t)) {
    t = t.replace(/^(ReadonlyArray<|Array<)/, '').replace(/>$/, '');
    many = true;
  }
  if (/\[\]$/.test(t)) {
    t = t.replace(/\[\]$/, '');
    many = true;
  }
  // 去掉 union 里的 undefined / null
  t = t
    .split('|')
    .filter((p) => !/^(undefined|null)$/.test(p))
    .join('|');
  return { core: t, many };
}

/** 类型名 → 实体名：去 Stored 前缀、Record/Snapshot/State/Row/Doc 后缀，首字母小写。 */
function entityOfType(t: string): string | undefined {
  if (!/^[A-Z][A-Za-z0-9]*$/.test(t)) return undefined;
  const base = t.replace(/^Stored/, '').replace(/(Record|Snapshot|State|Row|Doc)$/, '');
  if (!base) return undefined;
  return base.charAt(0).toLowerCase() + base.slice(1);
}

/** 方法名 → 实体名：去掉动词前缀与常见后缀，用于 void/boolean 方法。 */
function entityOfMethod(name: string): string | undefined {
  const stripped = name
    .replace(/^(find|get|load|read|save|put|upsert|insert|create|append|commit|set|list|query|has|count|update|delete|remove|cas|mark|claim)/i, '')
    .replace(/^(Current|Next|Latest)/i, '');
  if (!stripped || stripped === name) return undefined;
  return stripped.charAt(0).toLowerCase() + stripped.slice(1);
}

function accessOf(name: string, returns: string): 'read' | 'write' | 'probe' {
  if (/^(find|get|load|read|list|query|count|has|exists|is)/.test(name)) {
    return /^(has|exists|is)/.test(name) ? 'probe' : 'read';
  }
  // 返回非 void 的 save/cas/commit 也可能是有结果的事务（如 casPieceControl 返回记录）
  const core = unwrap(returns).core;
  if (/^(save|put|upsert|insert|create|append|apply|commit|set|update|delete|remove|cas)/.test(name)) {
    if (core === 'void' || core === 'boolean' || core === 'number') return 'write';
    return 'write';
  }
  return 'probe';
}

/**
 * 依赖接口的判定（2026-11-29 修）：原来只看接口名后缀 Repo/Repository/Store/Gateway。
 * 这让「同步具体类/裸 Map/模块单例」的 5 条 api（approve / custody / releaseOrder /
 * grantPieceRelease / simulateDraft）在 a-02 接口化之后**依然扫不到**——
 * 因为它们的端口叫 ApproveMoldStore 之前根本不存在，而 Map 类型连接口都不是。
 * 现在改为：**只要它是 deps 接口里某个字段的类型**，就当存储依赖处理（命名后缀仅作兜底）。
 */
function depIfaceTypes(sf: ts.SourceFile, depsType: string | null | undefined): Set<string> {
  const out = new Set<string>();
  if (!depsType) return out;
  for (const st of sf.statements) {
    if (!ts.isInterfaceDeclaration(st) || st.name.text !== depsType) continue;
    for (const mem of st.members) {
      if (!ts.isPropertySignature(mem)) continue;
      const t = (mem.type?.getText(sf) ?? '').replace(/\s+/g, '');
      // 只收名义类型（A | B / Promise<A> / Map<...> 都不是 deps 端口）
      if (/^[A-Z][A-Za-z0-9_]*$/.test(t)) out.add(t);
    }
  }
  return out;
}

/** CRUD 动词：存储端口的方法名基本都长这样；网关/端口（MasterDataPorts 之类）不是。 */
const CRUD_VERB = /^(find|get|load|read|save|put|upsert|insert|create|has|exists|list|count|delete|remove|commit|set|seed|clear|size)/;

/** deps 字段类型里，哪些是「存储端口」而不是「外部网关」。 */
function storageIfaces(sf: ts.SourceFile, depsType?: string | null): Set<string> {
  const out = new Set<string>();
  for (const name of depIfaceTypes(sf, depsType)) {
    const iface = sf.statements.find(
      (st): st is ts.InterfaceDeclaration => ts.isInterfaceDeclaration(st) && st.name.text === name,
    );
    if (!iface) continue;
    const methods = iface.members.filter((m): m is ts.MethodSignature => ts.isMethodSignature(m));
    if (methods.length === 0) continue;
    const crud = methods.filter((m) => CRUD_VERB.test(m.name.getText(sf))).length;
    // 过半是 CRUD 才算存储端口；网关（policyRevisionExists / checkApproval…）不进 kind 表
    if (crud / methods.length >= 0.5) out.add(name);
  }
  return out;
}

function collect(apiId: string, file: string, depsType?: string | null): ApiEntities {
  const full = join(SERVER, file);
  const sf = ts.createSourceFile(full, readFileSync(full, 'utf8'), ts.ScriptTarget.Latest, true);
  const depTypes = storageIfaces(sf, depsType);
  const methods: MethodEntity[] = [];
  for (const stmt of sf.statements) {
    if (!ts.isInterfaceDeclaration(stmt)) continue;
    const iface = stmt.name.text;
    // 名字后缀只是兜底：deps 字段的类型一定是存储端口（新加的接口未必带这些后缀）
    if (!/(Repo|Repository|Store|Gateway)$/.test(iface) && !depTypes.has(iface)) continue;
    for (const m of stmt.members) {
      if (!ts.isMethodSignature(m)) continue;
      const method = m.name.getText(sf);
      // 夹具/工具方法不是存储语义：clear/seed 只给测试与单进程用，不该进 kind 表
      // （进了就会生成分派 route，等于允许生产代码调 repo.seed 造数据）
      if (/^(clear|seed|size|reset)$/.test(method)) continue;
      const returns = (m.type?.getText(sf) ?? 'any').replace(/\s+/g, '');
      const first = m.parameters[0];
      const keyParam = first ? `${first.name.getText(sf)}:${(first.type?.getText(sf) ?? 'any').replace(/\s+/g, '')}` : '—';

      // 判据优先级（实测教训：`save*(void)` 只按方法名猜会把不同实体并成一个，
      // 例如「检验草稿」与「质量计划草稿」都会得到 draft）：
      //   ① 返回类型（最可靠）② 首个参数的类型 ③ 通用存储接口名 ④ 方法名（低置信）
      let entity: string | undefined;
      let basis = 'unknown';
      const { core } = unwrap(returns);
      const fromType = entityOfType(core.includes('|') ? core.split('|')[0] : core);
      if (fromType) {
        entity = fromType;
        basis = 'return-type';
      } else {
        const paramType = first?.type?.getText(sf).replace(/\s+/g, '') ?? '';
        const fromParam = entityOfType(paramType);
        if (fromParam) {
          entity = fromParam;
          basis = 'param-type';
        } else if (/(Idempotency|Receipt)[A-Za-z]*(Store|Repository|Repo|Port)?$/.test(iface)) {
          // 端口命名各 api 不一致：IdempotencyStore / ApproveIdempotencyStore /
          // GrantPieceReleaseStore(回执) … 只要是幂等/回执端口就归一到横切实体
          entity = /idempotency/i.test(iface) ? 'idempotency' : 'receipt';
          basis = 'iface-name';
        } else {
          const fromName = entityOfMethod(method);
          if (fromName) {
            entity = fromName;
            basis = 'method-name';
          }
        }
      }
      // 幂等/回执是横切实体，单独归一
      if (/^(receipt|storedReceipt)$/i.test(entity ?? '')) entity = 'receipt';
      if (/^idempotenc/i.test(entity ?? '')) entity = 'idempotency';

      if (!entity) {
        // 同一端口的多数方法已经推出实体 → 少数推不出的（set/seed/clear 这类无返回）
        // 继承本接口的多数实体，而不是直接判"未知"逼人工裁定。
        const votes = new Map<string, number>();
        for (const prev of methods) {
          if (prev.iface !== iface) continue;
          votes.set(prev.entity, (votes.get(prev.entity) ?? 0) + 1);
        }
        const top = [...votes.entries()].sort((a, b) => b[1] - a[1])[0];
        if (top) {
          entity = top[0];
          basis = 'iface-majority';
        }
      }

      methods.push({
        iface,
        method,
        access: accessOf(method, returns),
        entity: entity ?? '?',
        basis: entity ? basis : 'unknown',
        keyParam,
        returns,
      });
    }
  }
  return { apiId, domain: apiId.split('.')[0], file, methods };
}

function main(): number {
  const jsonOnly = process.argv.includes('--json');
  const needs = JSON.parse(readFileSync(NEEDS, 'utf8')) as { by_deps: Array<{ apiId: string }> };
  const manifest = JSON.parse(readFileSync(MANIFEST, 'utf8')) as {
    entries: Array<{ apiId: string; file: string; entry: string | null }>;
  };
  const fileOf = new Map(manifest.entries.filter((e) => e.entry).map((e) => [e.apiId, e.file]));

  const apis: ApiEntities[] = [];
  for (const d of needs.by_deps) {
    const f = fileOf.get(d.apiId);
    if (f) apis.push(collect(d.apiId, f, d.depsType));
  }

  // 实体 → 使用它的 api（按「域.实体」聚合；同域同类型才合并）
  const byEntity = new Map<string, Array<{ apiId: string; method: string; access: string }>>();
  for (const a of apis) {
    for (const m of a.methods) {
      if (m.entity === '?') continue;
      const key = `${a.domain}.${m.entity}`;
      const list = byEntity.get(key) ?? [];
      list.push({ apiId: a.apiId, method: m.method, access: m.access });
      byEntity.set(key, list);
    }
  }

  const shared = [...byEntity.entries()]
    .map(([entity, uses]) => ({ entity, apis: [...new Set(uses.map((u) => u.apiId))], uses }))
    .filter((e) => e.apis.length > 1)
    .sort((a, b) => b.apis.length - a.apis.length);

  const unknown = apis.flatMap((a) => a.methods.filter((m) => m.entity === '?').map((m) => ({ apiId: a.apiId, ...m })));

  const report = {
    generated_by: 'scripts/gen-entity-kind-map.ts',
    generated_at: new Date().toISOString(),
    summary: {
      apis: apis.length,
      methods: apis.reduce((s, a) => s + a.methods.length, 0),
      entities: byEntity.size,
      shared_entities: shared.length,
      unknown_methods: unknown.length,
    },
    shared,
    unknown,
    by_entity: Object.fromEntries(byEntity),
    apis,
  };

  mkdirSync(OUT_DIR, { recursive: true });
  writeFileSync(OUT_JSON, JSON.stringify(report, null, 2) + '\n', 'utf8');

  // CSV：每行一个方法，便于人工审
  const rows = ['api_id,domain,iface,method,access,entity,basis,key_param,returns'];
  for (const a of apis) {
    for (const m of a.methods) {
      rows.push([a.apiId, a.domain, m.iface, m.method, m.access, m.entity, m.basis, m.keyParam, m.returns].join(','));
    }
  }
  writeFileSync(OUT_CSV, rows.join('\n') + '\n', 'utf8');

  if (jsonOnly) {
    console.log(JSON.stringify(report, null, 2));
    return 0;
  }

  console.log(`扫描 ${apis.length} 个 api，${report.summary.methods} 个 repo 方法，识别出 ${byEntity.size} 个实体\n`);
  console.log('== 被多个 api 共用的实体（必须同 kind）==');
  if (shared.length === 0) console.log('  无');
  for (const e of shared) {
    console.log(`  ${e.entity}  ← ${e.apis.length} 个 api`);
    for (const u of e.uses) console.log(`      ${u.access.padEnd(5)} ${u.apiId} :: ${u.method}`);
  }
  console.log(`\n== 未能推断的方法（需人工裁定，${unknown.length} 个）==`);
  for (const u of unknown) console.log(`  ${u.apiId} :: ${u.method}(${u.returns})  key=${u.keyParam}`);

  console.log(`\n输出：${OUT_JSON.replace(SERVER + '/', '')} / ${OUT_CSV.replace(SERVER + '/', '')}`);
  return 0;
}

process.exit(main());
