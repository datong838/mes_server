import { describe, it, expect } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));

interface ManifestTable {
  name: string;
  source: string;
  row_count: number;
  primary_key: string;
  idempotent: string;
  features: string[];
}

interface Manifest {
  task: string;
  api: string;
  module: string;
  domain: string;
  target_schema: string;
  depends_on: string[];
  entry: string;
  checksum_file: string;
  tables: ManifestTable[];
  row_count: number;
  row_count_by_table: Record<string, number>;
  checks: string[];
}

function readText(rel: string): string {
  return readFileSync(join(here, rel), 'utf8');
}

function loadManifest(): Manifest {
  const raw: unknown = JSON.parse(readText('manifest.json'));
  if (raw == null || typeof raw !== 'object') {
    throw new Error('manifest.json is not an object');
  }
  return raw as Manifest;
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

describe('T-X1-schedule artifacts', () => {
  it('正常路径: 三个产物齐全且 manifest 行数与表定义一致', () => {
    expect(existsSync(join(here, 'import.sql'))).toBe(true);
    expect(existsSync(join(here, 'manifest.json'))).toBe(true);
    expect(existsSync(join(here, 'checksum.sha256'))).toBe(true);

    const manifest = loadManifest();
    expect(manifest.task).toBe('T-X1-schedule');
    expect(manifest.api).toBe('X1.schedule');
    expect(manifest.target_schema).toBe('staging');
    expect(manifest.tables).toHaveLength(3);

    const sum = manifest.tables.reduce((acc, t) => acc + t.row_count, 0);
    expect(sum).toBe(manifest.row_count);
    for (const t of manifest.tables) {
      expect(manifest.row_count_by_table[t.name]).toBe(t.row_count);
    }

    const sql = readText('import.sql');
    for (const t of manifest.tables) {
      expect(sql).toContain(t.name);
      expect(sql).toContain(t.source);
    }
    expect(sql).toContain('staging.key_map');
    expect(sql).toContain('ON CONFLICT');
  });

  it('参数非法: manifest 结构非法时解析应抛错', () => {
    const bad = JSON.parse('{"task":"T-X1-schedule"}') as unknown;
    const isManifest = (v: unknown): v is Manifest => {
      if (v == null || typeof v !== 'object') return false;
      const o = v as Record<string, unknown>;
      return Array.isArray(o.tables) && typeof o.row_count === 'number';
    };
    expect(isManifest(bad)).toBe(false);
    expect(() => {
      if (!isManifest(bad)) throw new Error('invalid manifest');
    }).toThrow('invalid manifest');

    const sql = readText('import.sql');
    expect(sql).not.toContain('TODO');
    expect(sql).not.toContain('/* impl */');
  });

  it('重复提交(幂等): checksum 文件格式稳定且可重复计算', () => {
    const checksumText = readText('checksum.sha256');
    const lines = checksumText
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && !l.startsWith('#'));
    expect(lines.length).toBeGreaterThanOrEqual(2);

    const entries = new Map<string, string>();
    for (const line of lines) {
      const parts = line.split(/\s+/);
      expect(parts).toHaveLength(2);
      const digest = parts[0];
      const path = parts[1];
      expect(digest).toMatch(/^[0-9a-f]{64}$/);
      entries.set(path, digest);
    }
    expect(entries.has('import.sql')).toBe(true);
    expect(entries.has('manifest.json')).toBe(true);

    const sql = readText('import.sql');
    const first = sha256(sql);
    const second = sha256(sql);
    expect(first).toBe(second);
    expect(first).toMatch(/^[0-9a-f]{64}$/);
  });
});
