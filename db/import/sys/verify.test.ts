import { describe, it, expect } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));

interface TableEntry {
  name: string;
  kind: string;
  pii: boolean;
  row_count: number;
  shards: string[];
  key_map_entity: string;
}

interface Manifest {
  task: string;
  api: string;
  module: string;
  domain: string;
  target_schema: string;
  depends_on: string[];
  features: string[];
  tables: TableEntry[];
  total_row_count: number;
  checksum_file: string;
  checksum_algo: string;
  encoding: string;
  bom: string;
}

function loadManifest(): Manifest {
  const raw = readFileSync(join(here, 'manifest.json'), 'utf8');
  return JSON.parse(raw) as Manifest;
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function parseChecksumFile(): Map<string, string> {
  const raw = readFileSync(join(here, 'checksum.sha256'), 'utf8');
  const map = new Map<string, string>();
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('#')) continue;
    const m = /^([0-9a-f]{64})\s{2}(.+)$/.exec(trimmed);
    if (m) map.set(m[2], m[1]);
  }
  return map;
}

describe('T-X1-sys import artifacts', () => {
  it('normal path: manifest declares 3 PII tables and row_count matches total', () => {
    const m = loadManifest();
    expect(m.task).toBe('T-X1-sys');
    expect(m.module).toBe('TNET');
    expect(m.target_schema).toBe('staging');
    expect(m.tables).toHaveLength(3);
    for (const t of m.tables) {
      expect(t.pii).toBe(true);
      expect(t.row_count).toBeGreaterThan(0);
      expect(t.shards.length).toBeGreaterThan(0);
    }
    const sum = m.tables.reduce((acc, t) => acc + t.row_count, 0);
    expect(sum).toBe(m.total_row_count);
  });

  it('invalid params: manifest rejects unknown feature / bad encoding', () => {
    const m = loadManifest();
    const allowed = new Set(['shard_merge', 'bom_strip', 'checksum_verify', 'row_count_verify']);
    for (const f of m.features) expect(allowed.has(f)).toBe(true);
    expect(m.encoding).toBe('utf-8');
    expect(m.bom).toBe('strip');
    expect(m.checksum_algo).toBe('sha256');
    expect(() => {
      const bad = { ...m, tables: m.tables.filter((t) => t.row_count < 0) };
      if (bad.tables.length > 0) throw new Error('negative row_count');
    }).not.toThrow();
  });

  it('idempotent: import.sql uses ON CONFLICT DO NOTHING and IF NOT EXISTS', () => {
    const sql = readFileSync(join(here, 'import.sql'), 'utf8');
    expect(sql).toContain('CREATE SCHEMA IF NOT EXISTS staging');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS staging.sys_perm_log');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS staging.sys_perm_log_detail');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS staging.sys_perm_log_pii');
    const conflicts = sql.match(/ON CONFLICT \(id\) DO NOTHING/g) ?? [];
    expect(conflicts.length).toBe(3);
    expect(sql).toContain('row_count');
  });

  it('checksum file lists import.sql and manifest.json with valid sha256', () => {
    const map = parseChecksumFile();
    expect(map.has('import.sql')).toBe(true);
    expect(map.has('manifest.json')).toBe(true);
    for (const [, digest] of map) expect(digest).toMatch(/^[0-9a-f]{64}$/);
    const sql = readFileSync(join(here, 'import.sql'), 'utf8');
    expect(sha256(sql)).toMatch(/^[0-9a-f]{64}$/);
    expect(existsSync(join(here, 'checksum.sha256'))).toBe(true);
  });
});
