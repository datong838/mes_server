'''db/migration/test_migrate.py —— migrate.py 单元测试。

覆盖：正常路径（baseline 装载 / up 应用）、参数非法（版本号、--steps）、
幂等（重复 up 不再写库、校验和篡改被拒绝）。
运行：python3 -m unittest db/migration/test_migrate.py
'''

from __future__ import annotations

import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import migrate  # noqa: E402


class FakeBackend(migrate.Backend):
    '''内存 Backend：记录被执行的 SQL，供 service 层测试使用。'''

    def __init__(self, applied_rows=None):
        self.executed = []
        self.scripted = []
        self._rows = [list(row) for row in (applied_rows or [])]

    def execute(self, sql):
        self.executed.append(sql)
        return ''

    def query(self, sql):
        return [list(row) for row in self._rows]

    def script(self, sql):
        self.scripted.append(sql)
        return ''

    def close(self):
        return None


class MigrationParsingTest(unittest.TestCase):
    def test_split_sql_sections_supports_up_and_down(self):
        sql = '-- +migrate Up\nCREATE TABLE a (id int);\n-- +migrate Down\nDROP TABLE a;'
        sections = migrate.split_sql_sections(sql)
        self.assertEqual(sections['up'], 'CREATE TABLE a (id int);')
        self.assertEqual(sections['down'], 'DROP TABLE a;')

    def test_load_migrations_includes_baseline_first(self):
        migrations = migrate.load_migrations(migrate.MIGRATION_DIR)
        self.assertTrue(migrations)
        self.assertEqual(migrations[0].version, migrate.BASELINE_VERSION)
        self.assertEqual(migrations[0].name, migrate.BASELINE_NAME)
        versions = [int(migration.version) for migration in migrations]
        self.assertEqual(versions, sorted(versions))

    def test_load_migrations_rejects_missing_directory(self):
        with self.assertRaises(migrate.MigrationError):
            migrate.load_migrations(migrate.MIGRATION_DIR / '__not_exists__')

    def test_parse_version_rejects_non_numeric(self):
        with self.assertRaises(migrate.UsageError):
            migrate.parse_version('v1')

    def test_parse_version_pads_to_four_digits(self):
        self.assertEqual(migrate.parse_version('1'), '0001')


class MigrationExecutionTest(unittest.TestCase):
    def test_run_up_applies_baseline_on_empty_database(self):
        backend = FakeBackend()
        done = migrate.run_up(migrate.MIGRATION_DIR, backend, out=lambda line: None)
        self.assertEqual(done, [migrate.BASELINE_VERSION])
        self.assertEqual(len(backend.executed), 1)
        self.assertIn('ON CONFLICT (version)', backend.executed[0])
        self.assertIn('pg_advisory_xact_lock', backend.executed[0])

    def test_run_up_is_idempotent_when_baseline_already_applied(self):
        baseline = migrate.load_migrations(migrate.MIGRATION_DIR)[0]
        backend = FakeBackend(applied_rows=[[baseline.version, baseline.name, baseline.checksum]])
        done = migrate.run_up(migrate.MIGRATION_DIR, backend, out=lambda line: None)
        self.assertEqual(done, [])
        writes = [sql for sql in backend.executed if 'INSERT INTO schema_migrations' in sql]
        self.assertEqual(writes, [])

    def test_run_up_rejects_tampered_checksum(self):
        baseline = migrate.load_migrations(migrate.MIGRATION_DIR)[0]
        backend = FakeBackend(applied_rows=[[baseline.version, baseline.name, '0' * 64]])
        with self.assertRaises(migrate.ChecksumError):
            migrate.run_up(migrate.MIGRATION_DIR, backend, out=lambda line: None)

    def test_run_down_rejects_non_positive_steps(self):
        with self.assertRaises(migrate.UsageError):
            migrate.run_down(migrate.MIGRATION_DIR, FakeBackend(), steps=0, out=lambda line: None)

    def test_run_down_is_noop_when_only_baseline_applied(self):
        baseline = migrate.load_migrations(migrate.MIGRATION_DIR)[0]
        backend = FakeBackend(applied_rows=[[baseline.version, baseline.name, baseline.checksum]])
        done = migrate.run_down(migrate.MIGRATION_DIR, backend, out=lambda line: None)
        self.assertEqual(done, [])


if __name__ == '__main__':
    unittest.main()
