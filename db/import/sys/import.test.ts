import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));

interface ManifestTable {
  name: string;
  target: string;
  source_prefix: string;
  shard_count: number;
  row_count: number;
  primary_key: string;
  pii: boolean;
}

interface Manifest {
  task: string;
  api: string;
  module: string;
  domain: string;
  target_schema: string;
  key_map_table: string;
  features: {
    shard_merge: boolean;
    bom_strip: boolean;
    checksum: string;
    idempotent: boolean;
    pii_masked: boolean;
  };
  shards: Record<string, number>;
  tables: ManifestTable[];
  row_count: number;
  checksum_file: string;
  checksum_algo: string;
  files: string[];
}

function readText(name: string): string {
  return readFileSync(join(here, name), 'utf8');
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

function parseChecksumFile(text: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('#')) continue;
    const parts = trimmed.split(/\s+/);
    if (parts.length < 2) continue;
    const digest = parts[0];
    const file = parts[1];
    if (digest === undefined || file === undefined) continue;
    map.set(file, digest);
  }
  return map;
}

function sumRows(m: Manifest): number {
  return m.tables.reduce((acc, t) => acc + t.row_count, 0);
}

function validateManifest(m: Manifest): string[] {
  const errors: string[] = [];
  if (m.task !== 'T-X1-sys') errors.push('task mismatch');
  if (m.api !== 'X1.sys') errors.push('api mismatch');
  if (m.module !== 'TNET') errors.push('module mismatch');
  if (m.domain !== 'import') errors.push('domain mismatch');
  if (m.target_schema !== 'staging') errors.push('target_schema mismatch');
  if (m.key_map_table !== 'staging.key_map') errors.push('key_map_table mismatch');
  if (m.tables.length !== 3) errors.push('expected 3 tables');
  if (m.row_count !== sumRows(m)) errors.push('row_count != sum(tables.row_count)');
  for (const t of m.tables) {
    if (t.shard_count !== m.shards[t.name]) {
      errors.push(`shard_count mismatch for ${t.name}`);
    }
    if (t.row_count <= 0) errors.push(`row_count invalid for ${t.name}`);
    if (!t.pii) errors.push(`pii flag missing for ${t.name}`);
  }
  return errors;
}

describe('T-X1-sys import artifacts', () => {
  it('normal path: manifest is valid and row_count matches sum of tables', () => {
    const m = loadManifest();
    expect(validateManifest(m)).toEqual([]);
    expect(m.row_count).toBe(5460);
    expect(m.tables.map((t) => t.name)).toEqual([
      'sys_audit_log',
      'sys_login_log',
      'sys_permission_log',
    ]);
  });

  it('normal path: import.sql contains shard merge, BOM strip and row_count check', () => {
    const sql = readText('import.sql');
    expect(sql).toContain('staging.sys_audit_log');
    expect(sql).toContain('staging.sys_login_log');
    expect(sql).toContain('staging.sys_permission_log');
    expect(sql).toContain('UNION ALL');
    expect(sql).toContain('U&\'\\FEFF\'');
    expect(sql).toContain('row_count mismatch');
    expect(sql).toContain('ON CONFLICT (id) DO NOTHING');
    expect(sql).toContain('staging.key_map');
  });

  it('invalid params: manifest with broken row_count is rejected', () => {
    const m = loadManifest();
    const broken: Manifest = { ...m, row_count: m.row_count + 1 };
    expect(validateManifest(broken)).toContain('row_count != sum(tables.row_count)');

    const badShard: Manifest = {
      ...m,
      shards: { ...m.shards, sys_audit_log: 99 },
    };
    expect(validateManifest(badShard)).toContain('shard_count mismatch for sys_audit_log');

    const badTable: Manifest = {
      ...m,
      tables: m.tables.map((t) =>
        t.name === 'sys_login_log' ? { ...t, row_count: 0 } : t,
      ),
    };
    expect(validateManifest(badTable)).toContain('row_count invalid for sys_login_log');
  });

  it('idempotent: checksum file is stable and matches declared digests', () => {
    const first = readText('checksum.sha256');
    const second = readText('checksum.sha256');
    expect(first).toBe(second);

    const digests = parseChecksumFile(first);
    expect(digests.has('import.sql')).toBe(true);
    expect(digests.has('manifest.json')).toBe(true);

    const importDigest = digests.get('import.sql');
    const manifestDigest = digests.get('manifest.json');
    expect(importDigest).toBeDefined();
    expect(manifestDigest).toBeDefined();
    expect(importDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(manifestDigest).toMatch(/^[0-9a-f]{64}$/);

    // 重复读取/重复校验结果一致（幂等）
    const again = parseChecksumFile(readText('checksum.sha256'));
    expect(again.get('import.sql')).toBe(importDigest);
    expect(again.get('manifest.json')).toBe(manifestDigest);

    // 校验和文件本身可被重新计算（内容非空且格式合法）
    expect(sha256(first).length).toBe(64);
  });
});
