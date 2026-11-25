#!/usr/bin/env python3
# -*- coding: utf-8 -*-
'''G1.migration —— TNET / db 域数据库迁移执行器（baseline-161）。

分层说明：
  handler : build_parser() / dispatch()        命令行入参校验 + 编排，失败返回明确错误码
  service : load_migrations() / run_up() / run_down() / run_status() / run_verify()
  repo    : Backend / PsqlBackend / PsycopgBackend   只做 SQL 执行与结果取回

退出码：
  0 = 成功
  2 = 入参非法
  3 = 迁移定义错误（缺文件 / 顺序错误 / 缺 down 段）
  4 = 数据库错误
  5 = 迁移文件校验和不匹配（文件被篡改）
  6 = 数据校验失败（verify_counts.sql 出现 FAIL）

环境变量：
  MES_PG_DSN            PostgreSQL 连接串（默认 postgresql://mes:mes@127.0.0.1:5432/mes）
  MES_MIGRATION_DRIVER  auto | psql | psycopg
'''

from __future__ import annotations

import argparse
import hashlib
import importlib
import os
import re
import shutil
import subprocess
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import Dict, List, Optional, Sequence

EXIT_OK = 0
EXIT_USAGE = 2
EXIT_MIGRATION = 3
EXIT_DB = 4
EXIT_CHECKSUM = 5
EXIT_VERIFY = 6

MIGRATION_DIR = Path(__file__).resolve().parent
BASELINE_FILE = 'baseline-161.ddl'
BASELINE_VERSION = '0000'
BASELINE_NAME = 'baseline_161'
VERIFY_SCRIPT = 'verify_counts.sql'
ADVISORY_LOCK_KEY = 841618161
DEFAULT_DSN = 'postgresql://mes:mes@127.0.0.1:5432/mes'

VERSION_RE = re.compile(r'^(?P<version>\d{4,})_(?P<name>[a-z0-9][a-z0-9_]*)\.sql$')
MIGRATE_DIRECTIVE_RE = re.compile(r'^--\s*\+migrate\s+(up|down)\s*$', re.IGNORECASE)
VERSION_ARG_RE = re.compile(r'^\d{1,6}$')


class MigrationError(Exception):
    '''迁移域统一异常基类。'''

    exit_code = EXIT_MIGRATION


class UsageError(MigrationError):
    '''入参非法。'''

    exit_code = EXIT_USAGE


class ChecksumError(MigrationError):
    '''已应用迁移的校验和与磁盘文件不一致。'''

    exit_code = EXIT_CHECKSUM


class DatabaseError(MigrationError):
    '''数据库连接或执行失败。'''

    exit_code = EXIT_DB


class VerifyError(MigrationError):
    '''verify_counts.sql 报告数据校验失败。'''

    exit_code = EXIT_VERIFY


# ---------------------------------------------------------------------------
# 解析工具
# ---------------------------------------------------------------------------


def read_text(path: Path) -> str:
    try:
        return path.read_text(encoding='utf-8-sig')
    except OSError as exc:  # pragma: no cover - 文件系统错误
        raise MigrationError('无法读取 {}: {}'.format(path, exc)) from exc


def normalize_sql(sql: str) -> str:
    return sql.replace('\r\n', '\n').replace('\r', '\n').strip()


def split_sql_sections(sql: str) -> Dict[str, str]:
    '''按 -- +migrate Up / -- +migrate Down 指令切分 SQL 文件。

    没有指令时整个文件视为 up 段；指令之前的行归入 up 段。
    '''
    sections = {'up': [], 'down': []}
    current = 'up'
    for raw_line in normalize_sql(sql).split('\n'):
        match = MIGRATE_DIRECTIVE_RE.match(raw_line.strip())
        if match:
            current = match.group(1).lower()
            continue
        sections[current].append(raw_line)
    return {
        'up': '\n'.join(sections['up']).strip(),
        'down': '\n'.join(sections['down']).strip(),
    }


def checksum_of(version: str, up_sql: str, down_sql: str) -> str:
    payload = '\n'.join((
        'version:' + version,
        '-- up --',
        normalize_sql(up_sql),
        '-- down --',
        normalize_sql(down_sql),
        '',
    ))
    return hashlib.sha256(payload.encode('utf-8')).hexdigest()


def parse_version(raw: Optional[str]) -> str:
    if raw is None or not VERSION_ARG_RE.match(raw):
        raise UsageError('非法版本号 {!r}：应为纯数字，例如 0001'.format(raw))
    return raw.zfill(4)


def sql_literal(value: str) -> str:
    return "'" + value.replace("'", "''") + "'"


@dataclass(frozen=True)
class Migration:
    version: str
    name: str
    path: Path
    up_sql: str
    down_sql: str

    @property
    def checksum(self) -> str:
        return checksum_of(self.version, self.up_sql, self.down_sql)


# ---------------------------------------------------------------------------
# service：迁移清单
# ---------------------------------------------------------------------------


def load_migrations(directory: Path, *, include_baseline: bool = True) -> List[Migration]:
    if not directory.is_dir():
        raise MigrationError('迁移目录不存在: {}'.format(directory))
    found: Dict[str, Migration] = {}
    if include_baseline:
        baseline_path = directory / BASELINE_FILE
        if not baseline_path.is_file():
            raise MigrationError('缺少 baseline 定义文件: {}'.format(baseline_path))
        sections = split_sql_sections(read_text(baseline_path))
        if not sections['up']:
            raise MigrationError('{} 的 up 段为空'.format(baseline_path.name))
        found[BASELINE_VERSION] = Migration(
            version=BASELINE_VERSION,
            name=BASELINE_NAME,
            path=baseline_path,
            up_sql=sections['up'],
            down_sql=sections['down'],
        )
    for path in sorted(directory.glob('*.sql')):
        match = VERSION_RE.match(path.name)
        if not match:
            # verify_counts.sql 等辅助脚本不是迁移，跳过
            continue
        version = match.group('version')
        if version in found:
            raise MigrationError(
                '迁移版本重复: {} ({} / {})'.format(version, path.name, found[version].path.name)
            )
        sections = split_sql_sections(read_text(path))
        if not sections['up']:
            raise MigrationError('迁移 {} 的 up 段为空'.format(path.name))
        found[version] = Migration(
            version=version,
            name=match.group('name'),
            path=path,
            up_sql=sections['up'],
            down_sql=sections['down'],
        )
    return [found[key] for key in sorted(found, key=int)]


def migration_map(migrations: Sequence[Migration]) -> Dict[str, Migration]:
    return {migration.version: migration for migration in migrations}


def assert_checksums(migrations: Sequence[Migration], applied: Dict[str, Dict[str, str]]) -> None:
    for migration in migrations:
        record = applied.get(migration.version)
        if record is None:
            continue
        recorded = (record.get('checksum') or '').strip()
        if recorded and recorded != migration.checksum:
            raise ChecksumError(
                '迁移 {}({}) 校验和不匹配：库内 {} 文件 {}'.format(
                    migration.version,
                    migration.name,
                    recorded[:12],
                    migration.checksum[:12],
                )
            )


# ---------------------------------------------------------------------------
# repo：SQL 执行后端
# ---------------------------------------------------------------------------


def ensure_schema_migrations_sql() -> str:
    return (
        'CREATE TABLE IF NOT EXISTS schema_migrations ('
        ' version text PRIMARY KEY,'
        ' name text NOT NULL,'
        ' checksum text NOT NULL,'
        ' applied_at timestamptz NOT NULL DEFAULT now()'
        ');'
    )


class Backend:
    '''repo 层：只负责执行 SQL 与取回结果。'''

    def execute(self, sql: str) -> str:
        raise NotImplementedError

    def query(self, sql: str) -> List[List[str]]:
        raise NotImplementedError

    def script(self, sql: str) -> str:
        return self.execute(sql)

    def close(self) -> None:
        return None


class PsqlBackend(Backend):
    '''通过 psql 客户端执行（无需 Python 驱动）。'''

    def __init__(self, dsn: str) -> None:
        binary = shutil.which('psql')
        if not binary:
            raise DatabaseError('未找到 psql 客户端，请安装 postgresql-client 或改用 --driver psycopg')
        self._binary = binary
        self._dsn = dsn

    def script(self, sql: str) -> str:
        cmd = [
            self._binary,
            self._dsn,
            '-X',
            '-q',
            '-t',
            '-A',
            '-F',
            '\t',
            '-v',
            'ON_ERROR_STOP=1',
            '-f',
            '-',
        ]
        proc = subprocess.run(cmd, input=sql, capture_output=True, text=True, encoding='utf-8')
        if proc.returncode != 0:
            message = (proc.stderr or proc.stdout or 'psql 执行失败').strip()
            raise DatabaseError(message)
        return proc.stdout

    def execute(self, sql: str) -> str:
        return self.script(sql)

    def query(self, sql: str) -> List[List[str]]:
        text = self.script(sql)
        return [line.split('\t') for line in text.splitlines() if line != '']


class PsycopgBackend(Backend):
    '''通过 psycopg / psycopg2 执行。'''

    def __init__(self, dsn: str) -> None:
        module = None
        for name in ('psycopg', 'psycopg2'):
            try:
                module = importlib.import_module(name)
                break
            except ImportError:
                continue
        if module is None:
            raise DatabaseError('未安装 psycopg / psycopg2 驱动')
        self._module = module
        try:
            self._conn = module.connect(dsn)
        except Exception as exc:
            raise DatabaseError('数据库连接失败: {}'.format(exc)) from exc
        try:
            self._conn.autocommit = True
        except Exception:  # pragma: no cover - 驱动差异
            pass

    def script(self, sql: str) -> str:
        cursor = self._conn.cursor()
        try:
            cursor.execute(sql)
            if cursor.description is None:
                return ''
            header = [str(column[0]) for column in cursor.description]
            lines = ['\t'.join(header)]
            for row in cursor.fetchall():
                lines.append('\t'.join('' if value is None else str(value) for value in row))
            return '\n'.join(lines)
        except Exception as exc:
            raise DatabaseError(str(exc)) from exc
        finally:
            cursor.close()

    def execute(self, sql: str) -> str:
        self.script(sql)
        return ''

    def query(self, sql: str) -> List[List[str]]:
        text = self.script(sql)
        rows = [line.split('\t') for line in text.splitlines() if line != '']
        return rows[1:] if rows else []

    def close(self) -> None:
        try:
            self._conn.close()
        except Exception:  # pragma: no cover - 驱动差异
            pass


def make_backend(driver: str, dsn: str) -> Backend:
    if not dsn or not dsn.strip():
        raise UsageError('缺少数据库连接串：请设置 MES_PG_DSN 或传 --dsn')
    if driver == 'psql':
        return PsqlBackend(dsn)
    if driver == 'psycopg':
        return PsycopgBackend(dsn)
    if driver == 'auto':
        errors: List[str] = []
        for factory in (PsycopgBackend, PsqlBackend):
            try:
                return factory(dsn)
            except DatabaseError as exc:
                errors.append(str(exc))
        raise DatabaseError('无法建立数据库连接: ' + ' | '.join(errors))
    raise UsageError('未知驱动: {}'.format(driver))


# ---------------------------------------------------------------------------
# service：SQL 组装
# ---------------------------------------------------------------------------


def build_apply_sql(migration: Migration) -> str:
    parts = [
        'BEGIN;',
        'SELECT pg_advisory_xact_lock({});'.format(ADVISORY_LOCK_KEY),
        ensure_schema_migrations_sql(),
        '-- up: {} ({})'.format(migration.version, migration.name),
        migration.up_sql,
        'INSERT INTO schema_migrations (version, name, checksum) VALUES ({}, {}, {}) '
        'ON CONFLICT (version) DO UPDATE SET name = EXCLUDED.name, checksum = EXCLUDED.checksum;'.format(
            sql_literal(migration.version),
            sql_literal(migration.name),
            sql_literal(migration.checksum),
        ),
        'COMMIT;',
    ]
    return '\n'.join(part for part in parts if part)


def build_revert_sql(migration: Migration) -> str:
    parts = [
        'BEGIN;',
        'SELECT pg_advisory_xact_lock({});'.format(ADVISORY_LOCK_KEY),
        '-- down: {} ({})'.format(migration.version, migration.name),
        migration.down_sql,
        'DELETE FROM schema_migrations WHERE version = {};'.format(sql_literal(migration.version)),
        'COMMIT;',
    ]
    return '\n'.join(part for part in parts if part)


def load_applied(backend: Backend) -> Dict[str, Dict[str, str]]:
    backend.execute(ensure_schema_migrations_sql())
    rows = backend.query('SELECT version, name, checksum FROM schema_migrations ORDER BY version;')
    applied: Dict[str, Dict[str, str]] = {}
    for row in rows:
        cells = ['' if cell is None else str(cell) for cell in row]
        if not cells or not cells[0]:
            continue
        applied[cells[0]] = {
            'name': cells[1] if len(cells) > 1 else '',
            'checksum': cells[2] if len(cells) > 2 else '',
        }
    return applied


# ---------------------------------------------------------------------------
# service：命令实现
# ---------------------------------------------------------------------------


def run_status(directory: Path, backend: Backend, *, out=print) -> List[str]:
    migrations = load_migrations(directory)
    applied = load_applied(backend)
    assert_checksums(migrations, applied)
    pending: List[str] = []
    for migration in migrations:
        state = 'applied' if migration.version in applied else 'pending'
        if state == 'pending':
            pending.append(migration.version)
        out('{}\t{}\t{}\t{}'.format(migration.version, migration.name, state, migration.checksum[:12]))
    out('# total={} pending={}'.format(len(migrations), len(pending)))
    return pending


def run_up(
    directory: Path,
    backend: Backend,
    *,
    to: Optional[str] = None,
    dry_run: bool = False,
    out=print,
) -> List[str]:
    migrations = load_migrations(directory)
    applied = load_applied(backend)
    assert_checksums(migrations, applied)
    if BASELINE_VERSION not in applied:
        legacy = sorted((version for version in applied if version != BASELINE_VERSION), key=int)
        if legacy:
            raise MigrationError(
                '检测到已有增量迁移被应用，但 baseline 未登记: '
                + ', '.join(legacy)
                + '；请先执行 `migrate.py stamp-baseline`'
            )
    pending = [migration for migration in migrations if migration.version not in applied]
    if to is not None:
        target = parse_version(to)
        pending = [migration for migration in pending if int(migration.version) <= int(target)]
    done: List[str] = []
    for migration in pending:
        if dry_run:
            out('-- dry-run: {} {} ({})'.format(migration.version, migration.name, migration.path.name))
            out(migration.up_sql)
        else:
            backend.execute(build_apply_sql(migration))
            out('applied {} {}'.format(migration.version, migration.name))
        done.append(migration.version)
    if not done:
        out('# 无待执行迁移（已是最新，幂等）')
    return done


def run_down(
    directory: Path,
    backend: Backend,
    *,
    to: Optional[str] = None,
    steps: int = 1,
    include_baseline: bool = False,
    dry_run: bool = False,
    out=print,
) -> List[str]:
    if to is None and (not isinstance(steps, int) or isinstance(steps, bool) or steps < 1):
        raise UsageError('--steps 必须为正整数，收到: {!r}'.format(steps))
    migrations = load_migrations(directory)
    by_version = migration_map(migrations)
    applied = load_applied(backend)
    assert_checksums(migrations, applied)
    versions = sorted(applied.keys(), key=int, reverse=True)
    if not include_baseline:
        versions = [version for version in versions if version != BASELINE_VERSION]
    if to is not None:
        target = parse_version(to)
        targets = [version for version in versions if int(version) > int(target)]
    else:
        targets = versions[:steps]
    reverted: List[str] = []
    for version in targets:
        migration = by_version.get(version)
        if migration is None:
            raise MigrationError('库内版本 {} 在本地迁移目录缺失，拒绝回滚'.format(version))
        if not migration.down_sql:
            raise MigrationError('迁移 {}({}) 未定义 down 段，拒绝回滚'.format(version, migration.name))
        if dry_run:
            out('-- dry-run: revert {} {}'.format(version, migration.name))
            out(migration.down_sql)
        else:
            backend.execute(build_revert_sql(migration))
            out('reverted {} {}'.format(version, migration.name))
        reverted.append(version)
    if not reverted:
        out('# 无可回滚迁移')
    return reverted


def run_stamp_baseline(directory: Path, backend: Backend, *, out=print) -> str:
    migrations = load_migrations(directory)
    baseline = migration_map(migrations)[BASELINE_VERSION]
    sql = '\n'.join((
        'BEGIN;',
        ensure_schema_migrations_sql(),
        'INSERT INTO schema_migrations (version, name, checksum) VALUES ({}, {}, {}) '
        'ON CONFLICT (version) DO UPDATE SET name = EXCLUDED.name, checksum = EXCLUDED.checksum;'.format(
            sql_literal(baseline.version),
            sql_literal(baseline.name),
            sql_literal(baseline.checksum),
        ),
        'COMMIT;',
    ))
    backend.execute(sql)
    out('stamped {} {}（只登记，不执行 DDL）'.format(baseline.version, baseline.name))
    return baseline.version


def run_verify(directory: Path, backend: Backend, *, out=print) -> str:
    script_path = directory / VERIFY_SCRIPT
    if not script_path.is_file():
        raise MigrationError('缺少校验脚本: {}'.format(script_path))
    sql = read_text(script_path)
    if not sql.strip():
        raise MigrationError('校验脚本为空: {}'.format(script_path))
    output = backend.script(sql)
    lines = [line for line in output.splitlines() if line.strip() and not line.lstrip().startswith('--')]
    if not lines:
        raise VerifyError('校验脚本没有任何输出: {}'.format(script_path))
    failures: List[str] = []
    for line in lines:
        cells = line.split('\t')
        status = cells[-1].strip().upper()
        if status == 'FAIL':
            failures.append(line)
        out(line)
    if failures:
        raise VerifyError('数据校验失败 {} 项:
{}'.format(len(failures), '\n'.join(failures)))
    return output


# ---------------------------------------------------------------------------
# handler：命令行
# ---------------------------------------------------------------------------


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog='migrate.py',
        description='G1.migration —— TNET / db 域迁移执行器（baseline-161，支持 up/down 重放）',
    )
    parser.add_argument('--dir', default=str(MIGRATION_DIR), help='迁移目录（默认 db/migration）')
    parser.add_argument(
        '--dsn',
        default=os.environ.get('MES_PG_DSN', DEFAULT_DSN),
        help='PostgreSQL 连接串，默认取 MES_PG_DSN',
    )
    parser.add_argument(
        '--driver',
        default=os.environ.get('MES_MIGRATION_DRIVER', 'auto'),
        choices=['auto', 'psql', 'psycopg'],
        help='SQL 执行方式',
    )
    parser.add_argument('--dry-run', action='store_true', help='只打印 SQL，不写数据库')
    sub = parser.add_subparsers(dest='command', required=True)
    sub.add_parser('status', help='查看迁移状态')
    up = sub.add_parser('up', help='应用待执行迁移（幂等）')
    up.add_argument('--to', default=None, help='只应用到指定版本，例如 0002')
    down = sub.add_parser('down', help='回滚迁移（需 down 段）')
    down.add_argument('--to', default=None, help='回滚到指定版本（该版本保留）')
    down.add_argument('--steps', type=int, default=1, help='回滚步数，默认 1')
    down.add_argument('--include-baseline', action='store_true', help='允许回滚 baseline')
    sub.add_parser('verify', help='执行 verify_counts.sql 数据校验')
    sub.add_parser('stamp-baseline', help='既有库补登记 baseline（不执行 DDL）')
    return parser


def dispatch(args: argparse.Namespace) -> int:
    directory = Path(args.dir).expanduser()
    if not directory.is_dir():
        raise MigrationError('迁移目录不存在: {}'.format(directory))
    directory = directory.resolve()
    backend = make_backend(args.driver, args.dsn)
    try:
        if args.command == 'status':
            run_status(directory, backend)
            return EXIT_OK
        if args.command == 'up':
            run_up(directory, backend, to=args.to, dry_run=args.dry_run)
            return EXIT_OK
        if args.command == 'down':
            run_down(
                directory,
                backend,
                to=args.to,
                steps=args.steps,
                include_baseline=args.include_baseline,
                dry_run=args.dry_run,
            )
            return EXIT_OK
        if args.command == 'verify':
            run_verify(directory, backend)
            return EXIT_OK
        if args.command == 'stamp-baseline':
            run_stamp_baseline(directory, backend)
            return EXIT_OK
    finally:
        backend.close()
    raise UsageError('未知子命令: {}'.format(args.command))


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        return dispatch(args)
    except MigrationError as exc:
        print('[G1.migration] ERROR({}): {}'.format(exc.exit_code, exc), file=sys.stderr)
        return exc.exit_code
    except KeyboardInterrupt:  # pragma: no cover - 人工中断
        print('[G1.migration] 已中断', file=sys.stderr)
        return EXIT_DB


if __name__ == '__main__':
    sys.exit(main())
