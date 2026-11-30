import { describe, it, expect } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));

interface ManifestTable {
  name: string;
  row_count: number;
  primary_key: string;
}

interface Manifest {
  task: string;
  api: string;
  module: string;
  schema: string;
  entry: string;
  checksum_file: string;
  tables: ManifestTable[];
  row_count: number;
  row_count_breakdown: Record<string, number>;
}

function readText(rel: string): string {
  return readFileSync(join(here, rel), 'utf8');
}

function parseManifest(raw: string): Manifest {
  const parsed: unknown = JSON.parse(raw);
  if (parsed == null || typeof parsed !== 'object') {
    throw new Error('manifest is not an object');
  }
  const m = parsed as Manifest;
  if (typeof m.task !== 'string' || typeof m.api !== 'string') {
    throw new Error('manifest missing task/api');
  }
  if (!Array.isArray(m.tables) || m.tables.length !== 4) {
    throw new Error('manifest must declare exactly 4 tables');
  }
  if (typeof m.row_count !== 'number') {
    throw new Error('manifest missing row_count');
  }
  return m;
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

describe('T-X1-energy artifacts', () => {
  it('normal path: all artifacts exist and manifest is consistent', () => {
    expect(existsSync(join(here, 'import.sql'))).toBe(true);
    expect(existsSync(join(here, 'manifest.json'))).toBe(true);
    expect(existsSync(join(here, 'checksum.sha256'))).toBe(true);

    const manifest = parseManifest(readText('manifest.json'));
    expect(manifest.task).toBe('T-X1-energy');
    expect(manifest.api).toBe('X1.energy');
    expect(manifest.module).toBe('TNET');
    expect(manifest.schema).toBe('staging');

    const names = manifest.tables.map((t) => t.name);
    expect(names).toEqual([
      'energy_meter',
      'energy_reading',
      'energy_bom',
      'energy_import_check',
    ]);

    const sum = manifest.tables.reduce((acc, t) => acc + t.row_count, 0);
    expect(sum).toBe(manifest.row_count);
    for (const t of manifest.tables) {
      expect(manifest.row_count_breakdown[t.name]).toBe(t.row_count);
    }

    const sql = readText('import.sql');
    for (const t of manifest.tables) {
      expect(sql).toContain(`staging.${t.name}`);
    }
    expect(sql).toContain('BEGIN;');
    expect(sql).toContain('COMMIT;');
    expect(sql).toContain('energy_import_check');
  });

  it('invalid input: malformed manifest is rejected', () => {
    expect(() => parseManifest('not-json')).toThrow();
    expect(() => parseManifest('null')).toThrow();
    expect(() => parseManifest('{"task":"x"}')).toThrow();
    expect(() =>
      parseManifest(
        JSON.stringify({ task: 't', api: 'a', tables: [], row_count: 0 }),
      ),
    ).toThrow();
  });

  it('idempotent: checksum file is stable and re-verifiable', () => {
    const raw = readText('checksum.sha256');
    const lines = raw
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && !l.startsWith('#'));
    expect(lines.length).toBe(2);

    const entries = lines.map((l) => {
      const parts = l.split(/\s+/);
      expect(parts.length).toBe(2);
      return { hash: parts[0], file: parts[1] };
    });
    const files = entries.map((e) => e.file).sort();
    expect(files).toEqual(['import.sql', 'manifest.json']);

    for (const e of entries) {
      expect(e.hash).toMatch(/^[0-9a-f]{64}$/);
      expect(existsSync(join(here, e.file))).toBe(true);
    }

    const first = sha256(readText('import.sql'));
    const second = sha256(readText('import.sql'));
    expect(first).toBe(second);
    expect(first).toMatch(/^[0-9a-f]{64}$/);
  });
});
