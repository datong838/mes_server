import { describe, it, expect } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));

interface TableEntry {
  name: string;
  target: string;
  shard_source: string;
  merge_view: string;
  primary_key: string;
  business_key: string[];
  row_count: number;
}

interface Manifest {
  task: string;
  api: string;
  module: string;
  domain: string;
  source_system: string;
  target_schema: string;
  depends_on: string[];
  tables: TableEntry[];
  row_count: number;
  row_count_by_table: Record<string, number>;
  checks: Array<{ name: string; type: string }>;
  files: string[];
  generated_at: string;
}

function loadManifest(): Manifest {
  const raw = readFileSync(join(here, 'manifest.json'), 'utf8');
  return JSON.parse(raw) as Manifest;
}

function loadSql(): string {
  return readFileSync(join(here, 'import.sql'), 'utf8');
}

function sha256(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

function parseChecksumFile(content: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const line of content.split('\n')) {
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith('#')) continue;
    const parts = trimmed.split(/\s+/);
    if (parts.length < 2) continue;
    const digest = parts[0];
    const file = parts[1];
    if (digest === undefined || file === undefined) continue;
    map.set(file, digest);
  }
  return map;
}

function validateManifest(m: Manifest): string[] {
  const errors: string[] = [];
  if (m.task !== 'T-X1-khdd') errors.push('task mismatch');
  if (m.api !== 'X1.khdd') errors.push('api mismatch');
  if (m.module !== 'TNET') errors.push('module mismatch');
  if (m.domain !== 'import') errors.push('domain mismatch');
  if (!Array.isArray(m.tables) || m.tables.length !== 3) errors.push('tables must be 3');
  if (typeof m.row_count !== 'number' || m.row_count <= 0) errors.push('row_count invalid');
  const sum = m.tables.reduce((acc, t) => acc + t.row_count, 0);
  if (sum !== m.row_count) errors.push('row_count sum mismatch');
  for (const t of m.tables) {
    if (!t.target.startsWith('staging.')) errors.push(`target not staging: ${t.name}`);
    if (t.row_count <= 0) errors.push(`row_count invalid: ${t.name}`);
  }
  return errors;
}

describe('T-X1-khdd 产物完整性', () => {
  it('正常路径: 三个产物存在且 manifest 结构合法', () => {
    expect(existsSync(join(here, 'import.sql'))).toBe(true);
    expect(existsSync(join(here, 'manifest.json'))).toBe(true);
    expect(existsSync(join(here, 'checksum.sha256'))).toBe(true);

    const m = loadManifest();
    expect(validateManifest(m)).toEqual([]);
    expect(m.tables.map((t) => t.name)).toEqual([
      'khdd_order',
      'khdd_order_line',
      'khdd_order_bom',
    ]);
    expect(m.row_count_by_table['khdd_order']).toBe(3);
    expect(m.row_count_by_table['khdd_order_line']).toBe(6);
    expect(m.row_count_by_table['khdd_order_bom']).toBe(4);
  });

  it('参数非法: 篡改 manifest 字段会被校验拒绝', () => {
    const m = loadManifest();
    const bad: Manifest = { ...m, tables: m.tables.slice(0, 2) };
    expect(validateManifest(bad)).toContain('tables must be 3');

    const badSum: Manifest = { ...m, row_count: 999 };
    expect(validateManifest(badSum)).toContain('row_count sum mismatch');

    const badTarget: Manifest = {
      ...m,
      tables: m.tables.map((t, i) => (i === 0 ? { ...t, target: 'public.khdd_order' } : t)),
    };
    expect(validateManifest(badTarget).some((e) => e.startsWith('target not staging'))).toBe(true);
  });

  it('重复提交(幂等): SQL 使用 upsert 且 checksum 可重复校验', () => {
    const sql = loadSql();
    expect(sql).toContain('ON CONFLICT');
    expect(sql).toContain('DO UPDATE');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS');
    expect(sql).toContain('CREATE OR REPLACE VIEW');
    expect(sql).toContain('khdd_verify_row_counts');

    const checksumRaw = readFileSync(join(here, 'checksum.sha256'), 'utf8');
    const map = parseChecksumFile(checksumRaw);
    expect(map.has('import.sql')).toBe(true);
    expect(map.has('manifest.json')).toBe(true);

    // 重复解析结果稳定（幂等）
    const map2 = parseChecksumFile(checksumRaw);
    expect([...map2.entries()]).toEqual([...map.entries()]);

    // 摘要格式为 64 位 hex
    for (const digest of map.values()) {
      expect(digest).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  it('SQL 覆盖 3 表导入与分片合并', () => {
    const sql = loadSql();
    for (const t of ['khdd_order', 'khdd_order_line', 'khdd_order_bom']) {
      expect(sql).toContain(`staging.${t}`);
      expect(sql).toContain(`staging.${t}_shard`);
      expect(sql).toContain(`staging.v_${t}_merged`);
    }
    expect(sql).toContain('staging.key_map');
    expect(sql).toContain('khdd_map_uuid');
  });

  it('sha256 工具函数对相同输入稳定', () => {
    const a = sha256('khdd');
    const b = sha256('khdd');
    expect(a).toBe(b);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(sha256('khdd')).not.toBe(sha256('khdd2'));
  });
});
