/* 审计：前端调用的 /api/tnet/<path> 是否都有后端路由
 * 背景（2026-12-08）：shared-tasks 页调 `page/shared/tasks`，后端只有 `page/shared` → 永久 404。
 * 这类"前端自造路径"静默失败，页面只显示错误态。本脚本做静态交叉比对，
 * 输出「前端有 / 后端无」清单，再逐条 curl 复核（静态结果可能有模板串噪声）。
 *
 * 用法：node cloud/server/scripts/audit-endpoint-coverage.cjs
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '../../..');
const BE_FILE = '/tmp/routes-backend.txt';
const FE_FILE = '/tmp/fe-calls.txt';

const norm = (s) =>
  s
    .replace(/\$\{[^}]*\}/g, '{}')
    .replace(/\{[^}]*\}/g, '{}')
    .replace(/\/+$/, '')
    .toLowerCase();

const be = fs
  .readFileSync(BE_FILE, 'utf8')
  .split('\n')
  .map((x) => x.trim())
  .filter(Boolean)
  .map((line) => {
    const [method, ...rest] = line.split(/\s+/);
    return { method, p: norm(rest.join(' ')) };
  });

const fe = fs
  .readFileSync(FE_FILE, 'utf8')
  .split('\n')
  .map((x) => x.trim())
  .filter((x) => x && !x.startsWith('$') && x.length > 2 && x.includes('/') === x.includes('/'))
  .map((x) => norm(x));

// 前端路径可能是"前缀片段"（如 'page/shared' 拼 '/tasks'），故做双向前缀判断：
// 若后端存在任一路由 path 等于前端串，或后端路由以「前端串 + /」开头，视为覆盖。
function covered(p) {
  return be.some((r) => r.p === p || r.p.startsWith(p + '/') || p.startsWith(r.p + '/'));
}

const misses = fe.filter((p) => p && !covered(p));
console.log('后端路由:', be.length, '| 前端路径:', fe.length, '| 疑似缺口:', misses.length);
for (const m of misses) console.log('  ✗', m);
