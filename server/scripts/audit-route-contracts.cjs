/* 审计：handler 注册（routes.set）与契约声明数组（path:/method:）的差集
 *
 * 背景（2026-12-08）：`p3-skeleton.page.ts` 里 `POST page/shared/{}/status` 的 handler 早已注册，
 * 但声明数组漏列 → 派发层按 NO_CONTRACT 直接 404，报错文案还误导成"前端方言"。
 * 同类问题一次性查出 3 处。凡改 page 层路由，跑一次本脚本，必须输出「合计 = 0」。
 *
 * 用法：cd cloud/server/src/page && node ../../scripts/audit-route-contracts.cjs
 */
const fs=require('fs');
const files=fs.readdirSync('.').filter(f=>f.endsWith('.page.ts')&&!f.includes('.test.'));
const all=[];const problems=[];
for(const f of files){
  const s=fs.readFileSync(f,'utf8');
  // handler 注册：routes.set('GET page/xxx', ...)
  const sets=new Set();
  for(const m of s.matchAll(/routes\.set\(\s*['"](GET|POST)\s+([^'"]+)['"]/g)) sets.add(m[1]+' '+m[2].trim());
  // 契约声明：{ path: 'page/xxx', method: 'GET', ... }
  const defs=new Set();
  for(const m of s.matchAll(/\{\s*path:\s*['"]([^'"]+)['"]\s*,\s*method:\s*['"](GET|POST)['"]/g)) defs.add(m[2]+' '+m[1].trim());
  const missing=[...sets].filter(x=>!defs.has(x));
  const orphan=[...defs].filter(x=>!sets.has(x));
  all.push({f,sets:sets.size,defs:defs.size,missing,orphan});
}
let totalMissing=0;
for(const x of all){
  if(x.missing.length||x.orphan.length){
    console.log('【'+x.f+'】 set='+x.sets+' defs='+x.defs);
    if(x.missing.length){console.log('  ✗ handler 有 / 声明缺 ('+x.missing.length+'):');x.missing.forEach(m=>console.log('      '+m));totalMissing+=x.missing.length}
    if(x.orphan.length){console.log('  ? 声明有 / handler 缺 ('+x.orphan.length+'):');x.orphan.forEach(m=>console.log('      '+m))}
  }
}
console.log('\n合计：handler 有但声明缺 =',totalMissing);
