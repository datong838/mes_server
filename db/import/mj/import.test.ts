import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));

interface TableSpec {
  name: string;
  source: string;
  row_count: number;
  columns: string[];
}

interface Manifest {
  api: string;
  module: string;
  domain: string;
  task: string;
  target_schema: string;
  depends_on: string[];
  key_map: { table: string; domain: string; entities: string[] };
  tables: TableSpec[];
  total_row_count: number;
  idempotent: boolean;
  checksum_file: string;
}

function readText(name: string): string {
  return readFileSync(join(here, name), 'utf8');
}

function loadManifest(): Manifest {
  const raw: unknown = JSON.parse(readText('manifest.json'));
  if (raw == null || typeof raw !== 'object') {
    throw new Error('manifest.json 不是对象');
  }
  return raw as Manifest;
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function parseChecksum(text: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith('#')) continue;
    const parts = trimmed.split(/\s+/);
    if (parts.length < 2) continue;
    const digest = parts[0];
    const file = parts[1];
    if (typeof digest === 'string' && typeof file === 'string') {
      map.set(file, digest);
    }
  }
  return map;
}

describe('T-X1-mj 模具导入产物', () => {
  it('正常路径: 4 张表齐全且行数与 manifest 一致', () => {
    const manifest = loadManifest();
    expect(manifest.api).toBe('X1.mj');
    expect(manifest.module).toBe('TNET');
    expect(manifest.domain).toBe('import');
    expect(manifest.target_schema).toBe('staging');
    expect(manifest.tables).toHaveLength(4);

    const names = manifest.tables.map((t) => t.name);
    expect(names).toEqual(['mold', 'mold_shard_merge', 'mold_bom', 'mold_check']);

    const sum = manifest.tables.reduce((acc, t) => acc + t.row_count, 0);
    expect(sum).toBe(manifest.total_row_count);

    const sql = readText('import.sql');
    for (const t of manifest.tables) {
      expect(sql).toContain(`staging.${t.name}`);
      expect(sql).toContain(`期望 ${t.row_count}`);
    }
    expect(sql).toContain('staging.key_map');
    expect(sql).toContain('BEGIN;');
    expect(sql).toContain('COMMIT;');
  });

  it('参数非法: manifest 结构非法时拒绝', () => {
    const manifest = loadManifest();
    expect(() => {
      if (manifest.tables.length === 0) throw new Error('tables 为空');
      for (const t of manifest.tables) {
        if (typeof t.row_count !== 'number' || t.row_count <= 0) {
          throw new Error(`表 ${t.name} row_count 非法`);
        }
        if (!Array.isArray(t.columns) || t.columns.length === 0) {
          throw new Error(`表 ${t.name} columns 非法`);
        }
      }
    }).not.toThrow();

    const bad: unknown = { tables: 'not-an-array' };
    expect(() => {
      if (bad == null || typeof bad !== 'object') throw new Error('非对象');
      const tables = (bad as { tables?: unknown }).tables;
      if (!Array.isArray(tables)) throw new Error('tables 非数组');
    }).toThrow('tables 非数组');
  });

  it('重复提交(幂等): 清理语句先于插入且 checksum 可复算', () => {
    const sql = readText('import.sql');
    const deleteIdx = sql.indexOf('DELETE FROM staging.mold_check;');
    const insertIdx = sql.indexOf('INSERT INTO staging.mold_check');
    expect(deleteIdx).toBeGreaterThan(-1);
    expect(insertIdx).toBeGreaterThan(deleteIdx);

    const manifestText = readText('manifest.json');
    const checksumText = readText('checksum.sha256');
    const parsed = parseChecksum(checksumText);
    expect(parsed.has('import.sql')).toBe(true);
    expect(parsed.has('manifest.json')).toBe(true);

    const digest = sha256(manifestText);
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    expect(parsed.get('manifest.json')).toBe(digest);
  });
});
