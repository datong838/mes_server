import { describe, expect, it } from 'vitest';
import {
  parseChecksumFile,
  parseManifest,
  sha256,
  verifyChecksums,
  verifyManifestShape,
  type ChecksumEntry,
  type Manifest,
} from './verify.js';

const VALID_MANIFEST = {
  module: 'TNET',
  card: 'T-X1-salary',
  api: 'X1.salary',
  domain: 'import',
  target_schema: 'staging',
  depends_on: ['T-X0-stage:staging', 'T-X0-key-map:staging.key_map'],
  entry: 'import.sql',
  checksum_file: 'checksum.sha256',
  encoding: 'UTF-8',
  bom_policy: 'strip',
  shard_merge: {
    enabled: true,
    pattern: 'shard_*.csv',
    raw_suffix: '_raw',
    merged_view_suffix: '_merged',
    order_by: ['shard_no', 'line_no'],
  },
  tables: [
    {
      name: 'salary_employee',
      raw_table: 'staging.salary_employee_raw',
      merged_view: 'staging.salary_employee_merged',
      primary_key: ['id'],
      unique_keys: [['emp_no']],
      key_map_entity: 'salary_employee',
      row_count: 4,
      columns: ['id', 'emp_no'],
    },
    {
      name: 'salary_payroll',
      raw_table: 'staging.salary_payroll_raw',
      merged_view: 'staging.salary_payroll_merged',
      primary_key: ['id'],
      unique_keys: [['payroll_no']],
      key_map_entity: 'salary_payroll',
      row_count: 5,
      columns: ['id', 'payroll_no'],
    },
    {
      name: 'salary_adjustment',
      raw_table: 'staging.salary_adjustment_raw',
      merged_view: 'staging.salary_adjustment_merged',
      primary_key: ['id'],
      unique_keys: [['adjust_no']],
      key_map_entity: 'salary_adjustment',
      row_count: 3,
      columns: ['id', 'adjust_no'],
    },
    {
      name: 'salary_attendance',
      raw_table: 'staging.salary_attendance_raw',
      merged_view: 'staging.salary_attendance_merged',
      primary_key: ['id'],
      unique_keys: [['emp_id', 'period_ym']],
      key_map_entity: 'salary_attendance',
      row_count: 6,
      columns: ['id', 'emp_id', 'period_ym'],
    },
  ],
  row_count_total: 18,
  checks: ['row_count_match_per_table', 'bom_stripped'],
  psql_variables: ['batch_id'],
};

function asManifest(): Manifest {
  const m = parseManifest(JSON.stringify(VALID_MANIFEST));
  if (m === null) {
    throw new Error('fixture manifest should parse');
  }
  return m;
}

describe('parseManifest', () => {
  it('parses a valid manifest (normal path)', () => {
    const m = parseManifest(JSON.stringify(VALID_MANIFEST));
    expect(m).not.toBeNull();
    expect(m?.tables).toHaveLength(4);
    expect(m?.row_count_total).toBe(18);
    expect(m?.shard_merge.enabled).toBe(true);
  });

  it('rejects invalid input (bad params)', () => {
    expect(parseManifest('not-json')).toBeNull();
    expect(parseManifest('[]')).toBeNull();
    expect(parseManifest(JSON.stringify({ ...VALID_MANIFEST, tables: 'x' }))).toBeNull();
    expect(
      parseManifest(
        JSON.stringify({
          ...VALID_MANIFEST,
          tables: [{ ...VALID_MANIFEST.tables[0], row_count: '4' }],
        }),
      ),
    ).toBeNull();
  });

  it('is idempotent: parsing the same payload twice yields equal results', () => {
    const a = parseManifest(JSON.stringify(VALID_MANIFEST));
    const b = parseManifest(JSON.stringify(VALID_MANIFEST));
    expect(a).toEqual(b);
  });
});

describe('verifyManifestShape', () => {
  it('passes for the canonical 4-table manifest', () => {
    expect(verifyManifestShape(asManifest())).toEqual([]);
  });

  it('flags row_count_total mismatch', () => {
    const m = asManifest();
    const broken: Manifest = { ...m, row_count_total: 99 };
    const errors = verifyManifestShape(broken);
    expect(errors.some((e) => e.code === 'E_ROW_COUNT_MISMATCH')).toBe(true);
  });

  it('flags missing table and is stable across repeated calls (idempotent)', () => {
    const m = asManifest();
    const broken: Manifest = { ...m, tables: m.tables.slice(0, 3), row_count_total: 12 };
    const first = verifyManifestShape(broken);
    const second = verifyManifestShape(broken);
    expect(first.some((e) => e.code === 'E_TABLE_COUNT')).toBe(true);
    expect(first.some((e) => e.code === 'E_MANIFEST_SHAPE')).toBe(true);
    expect(first).toEqual(second);
  });
});

describe('checksum verification', () => {
  it('parses checksum lines and ignores comments/blank lines', () => {
    const content = 'hello';
    const hash = sha256(content);
    const raw = `# comment\n\n${hash}  import.sql\n`;
    const entries = parseChecksumFile(raw);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.path).toBe('import.sql');
    expect(entries[0]?.hash).toBe(hash);
  });

  it('reports mismatch for tampered content', () => {
    const entries: ChecksumEntry[] = [{ hash: sha256('expected'), path: 'import.sql' }];
    const errors = verifyChecksums(entries, () => 'tampered');
    expect(errors.some((e) => e.code === 'E_CHECKSUM_MISMATCH')).toBe(true);
  });

  it('is idempotent and reports missing files', () => {
    const entries: ChecksumEntry[] = [{ hash: sha256('x'), path: 'missing.sql' }];
    const first = verifyChecksums(entries, () => null);
    const second = verifyChecksums(entries, () => null);
    expect(first.some((e) => e.code === 'E_CHECKSUM_MISSING')).toBe(true);
    expect(first).toEqual(second);
  });
});
