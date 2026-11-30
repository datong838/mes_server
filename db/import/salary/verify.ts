import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface TableSpec {
  name: string;
  raw_table: string;
  merged_view: string;
  primary_key: string[];
  unique_keys: string[][];
  key_map_entity: string;
  row_count: number;
  columns: string[];
}

export interface Manifest {
  module: string;
  card: string;
  api: string;
  domain: string;
  target_schema: string;
  depends_on: string[];
  entry: string;
  checksum_file: string;
  encoding: string;
  bom_policy: string;
  shard_merge: {
    enabled: boolean;
    pattern: string;
    raw_suffix: string;
    merged_view_suffix: string;
    order_by: string[];
  };
  tables: TableSpec[];
  row_count_total: number;
  checks: string[];
  psql_variables: string[];
}

export type VerifyErrorCode =
  | 'E_MANIFEST_PARSE'
  | 'E_MANIFEST_SHAPE'
  | 'E_ENTRY_MISSING'
  | 'E_CHECKSUM_MISSING'
  | 'E_CHECKSUM_MISMATCH'
  | 'E_ROW_COUNT_MISMATCH'
  | 'E_TABLE_COUNT';

export interface VerifyError {
  code: VerifyErrorCode;
  message: string;
}

export interface VerifyResult {
  ok: boolean;
  errors: VerifyError[];
  tables: number;
  rowCountTotal: number;
}

const REQUIRED_TABLE_NAMES = [
  'salary_employee',
  'salary_payroll',
  'salary_adjustment',
  'salary_attendance',
] as const;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((x) => typeof x === 'string');
}

function isStringMatrix(v: unknown): v is string[][] {
  return Array.isArray(v) && v.every((x) => isStringArray(x));
}

function parseTable(v: unknown): TableSpec | null {
  if (!isRecord(v)) {
    return null;
  }
  const name = v['name'];
  const rawTable = v['raw_table'];
  const mergedView = v['merged_view'];
  const primaryKey = v['primary_key'];
  const uniqueKeys = v['unique_keys'];
  const keyMapEntity = v['key_map_entity'];
  const rowCount = v['row_count'];
  const columns = v['columns'];

  if (
    typeof name !== 'string' ||
    typeof rawTable !== 'string' ||
    typeof mergedView !== 'string' ||
    !isStringArray(primaryKey) ||
    !isStringMatrix(uniqueKeys) ||
    typeof keyMapEntity !== 'string' ||
    typeof rowCount !== 'number' ||
    !Number.isInteger(rowCount) ||
    rowCount < 0 ||
    !isStringArray(columns)
  ) {
    return null;
  }

  return {
    name,
    raw_table: rawTable,
    merged_view: mergedView,
    primary_key: primaryKey,
    unique_keys: uniqueKeys,
    key_map_entity: keyMapEntity,
    row_count: rowCount,
    columns,
  };
}

export function parseManifest(raw: string): Manifest | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
  if (!isRecord(parsed)) {
    return null;
  }

  const tablesRaw = parsed['tables'];
  if (!Array.isArray(tablesRaw)) {
    return null;
  }
  const tables: TableSpec[] = [];
  for (const t of tablesRaw) {
    const spec = parseTable(t);
    if (spec === null) {
      return null;
    }
    tables.push(spec);
  }

  const shardMergeRaw = parsed['shard_merge'];
  if (!isRecord(shardMergeRaw)) {
    return null;
  }
  const shardEnabled = shardMergeRaw['enabled'];
  const shardPattern = shardMergeRaw['pattern'];
  const shardRawSuffix = shardMergeRaw['raw_suffix'];
  const shardMergedSuffix = shardMergeRaw['merged_view_suffix'];
  const shardOrderBy = shardMergeRaw['order_by'];
  if (
    typeof shardEnabled !== 'boolean' ||
    typeof shardPattern !== 'string' ||
    typeof shardRawSuffix !== 'string' ||
    typeof shardMergedSuffix !== 'string' ||
    !isStringArray(shardOrderBy)
  ) {
    return null;
  }

  const module = parsed['module'];
  const card = parsed['card'];
  const api = parsed['api'];
  const domain = parsed['domain'];
  const targetSchema = parsed['target_schema'];
  const dependsOn = parsed['depends_on'];
  const entry = parsed['entry'];
  const checksumFile = parsed['checksum_file'];
  const encoding = parsed['encoding'];
  const bomPolicy = parsed['bom_policy'];
  const rowCountTotal = parsed['row_count_total'];
  const checks = parsed['checks'];
  const psqlVariables = parsed['psql_variables'];

  if (
    typeof module !== 'string' ||
    typeof card !== 'string' ||
    typeof api !== 'string' ||
    typeof domain !== 'string' ||
    typeof targetSchema !== 'string' ||
    !isStringArray(dependsOn) ||
    typeof entry !== 'string' ||
    typeof checksumFile !== 'string' ||
    typeof encoding !== 'string' ||
    typeof bomPolicy !== 'string' ||
    typeof rowCountTotal !== 'number' ||
    !Number.isInteger(rowCountTotal) ||
    !isStringArray(checks) ||
    !isStringArray(psqlVariables)
  ) {
    return null;
  }

  return {
    module,
    card,
    api,
    domain,
    target_schema: targetSchema,
    depends_on: dependsOn,
    entry,
    checksum_file: checksumFile,
    encoding,
    bom_policy: bomPolicy,
    shard_merge: {
      enabled: shardEnabled,
      pattern: shardPattern,
      raw_suffix: shardRawSuffix,
      merged_view_suffix: shardMergedSuffix,
      order_by: shardOrderBy,
    },
    tables,
    row_count_total: rowCountTotal,
    checks,
    psql_variables: psqlVariables,
  };
}

export function sha256(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}

export interface ChecksumEntry {
  hash: string;
  path: string;
}

export function parseChecksumFile(raw: string): ChecksumEntry[] {
  const entries: ChecksumEntry[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith('#')) {
      continue;
    }
    const m = /^([0-9a-fA-F]{64})\s+\*?(.+)$/.exec(trimmed);
    if (m === null) {
      continue;
    }
    const hash = m[1];
    const path = m[2];
    if (hash === undefined || path === undefined) {
      continue;
    }
    entries.push({ hash: hash.toLowerCase(), path: path.trim() });
  }
  return entries;
}

export function verifyManifestShape(manifest: Manifest): VerifyError[] {
  const errors: VerifyError[] = [];

  if (manifest.tables.length !== REQUIRED_TABLE_NAMES.length) {
    errors.push({
      code: 'E_TABLE_COUNT',
      message: `expected ${REQUIRED_TABLE_NAMES.length} tables, got ${manifest.tables.length}`,
    });
  }

  const names = new Set(manifest.tables.map((t) => t.name));
  for (const required of REQUIRED_TABLE_NAMES) {
    if (!names.has(required)) {
      errors.push({
        code: 'E_MANIFEST_SHAPE',
        message: `missing required table: ${required}`,
      });
    }
  }

  const sum = manifest.tables.reduce((acc, t) => acc + t.row_count, 0);
  if (sum !== manifest.row_count_total) {
    errors.push({
      code: 'E_ROW_COUNT_MISMATCH',
      message: `row_count_total ${manifest.row_count_total} != sum of tables ${sum}`,
    });
  }

  return errors;
}

export function verifyChecksums(
  entries: ChecksumEntry[],
  readFile: (path: string) => string | null,
): VerifyError[] {
  const errors: VerifyError[] = [];
  if (entries.length === 0) {
    errors.push({ code: 'E_CHECKSUM_MISSING', message: 'checksum file has no entries' });
    return errors;
  }
  for (const entry of entries) {
    const content = readFile(entry.path);
    if (content === null) {
      errors.push({
        code: 'E_CHECKSUM_MISSING',
        message: `cannot read ${entry.path}`,
      });
      continue;
    }
    const actual = sha256(content);
    if (actual !== entry.hash) {
      errors.push({
        code: 'E_CHECKSUM_MISMATCH',
        message: `${entry.path}: expected ${entry.hash}, got ${actual}`,
      });
    }
  }
  return errors;
}

export function verifyImportDir(dir: string): VerifyResult {
  const errors: VerifyError[] = [];

  let manifestRaw: string;
  try {
    manifestRaw = readFileSync(join(dir, 'manifest.json'), 'utf8');
  } catch {
    return {
      ok: false,
      errors: [{ code: 'E_MANIFEST_PARSE', message: 'manifest.json not readable' }],
      tables: 0,
      rowCountTotal: 0,
    };
  }

  const manifest = parseManifest(manifestRaw);
  if (manifest === null) {
    return {
      ok: false,
      errors: [{ code: 'E_MANIFEST_PARSE', message: 'manifest.json invalid shape' }],
      tables: 0,
      rowCountTotal: 0,
    };
  }

  errors.push(...verifyManifestShape(manifest));

  let entryContent: string | null = null;
  try {
    entryContent = readFileSync(join(dir, manifest.entry), 'utf8');
  } catch {
    entryContent = null;
  }
  if (entryContent === null || entryContent.trim().length === 0) {
    errors.push({ code: 'E_ENTRY_MISSING', message: `entry ${manifest.entry} missing or empty` });
  }

  let checksumRaw: string | null = null;
  try {
    checksumRaw = readFileSync(join(dir, manifest.checksum_file), 'utf8');
  } catch {
    checksumRaw = null;
  }
  if (checksumRaw === null) {
    errors.push({
      code: 'E_CHECKSUM_MISSING',
      message: `checksum file ${manifest.checksum_file} missing`,
    });
  } else {
    const entries = parseChecksumFile(checksumRaw);
    errors.push(
      ...verifyChecksums(entries, (p: string): string | null => {
        try {
          return readFileSync(join(dir, p), 'utf8');
        } catch {
          return null;
        }
      }),
    );
  }

  return {
    ok: errors.length === 0,
    errors,
    tables: manifest.tables.length,
    rowCountTotal: manifest.row_count_total,
  };
}

const isMain = (() => {
  const argv1 = process.argv[1];
  if (argv1 === undefined) {
    return false;
  }
  try {
    return fileURLToPath(import.meta.url) === argv1;
  } catch {
    return false;
  }
})();

if (isMain) {
  const here = dirname(fileURLToPath(import.meta.url));
  const result = verifyImportDir(here);
  if (result.ok) {
    process.stdout.write(
      `VERIFY-PASS: T-X1-salary tables=${result.tables} rows=${result.rowCountTotal}\n`,
    );
    process.exit(0);
  }
  for (const e of result.errors) {
    process.stderr.write(`${e.code}: ${e.message}\n`);
  }
  process.exit(1);
}
