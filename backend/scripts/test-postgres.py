#!/usr/bin/env python3
"""Run Go race tests against a private, socket-only PostgreSQL cluster."""
import os
from pathlib import Path
import shutil
import subprocess
import tempfile

root = Path(__file__).resolve().parents[1]
scratch = root / 'tmp'
scratch.mkdir(exist_ok=True)
initdb = shutil.which('initdb')
if not initdb:
    # Ubuntu installs server programs outside the default PATH.
    candidates = sorted(Path('/usr/lib/postgresql').glob('*/bin/initdb'),
                        key=lambda f: int(f.parents[1].name))
    if not candidates:
        raise SystemExit('PostgreSQL server binaries required')
    initdb = candidates[-1]

with tempfile.TemporaryDirectory(prefix='pg-', dir=scratch) as work:
    # Ignore all inherited database endpoints, including libpq service files.
    env = {k: v for k, v in os.environ.items() if not k.startswith('PG')}
    env.update(PATH=str(Path(initdb).parent) + os.pathsep + env['PATH'],
               GOMAXPROCS='2', GOFLAGS='-p=1', TMPDIR=str(scratch),
               BANYA_INTEGRATION='0', PGHOST=work, PGUSER='postgres',
               PGDATABASE='postgres', PGDATA=str(Path(work) / 'data'))
    for key in ('BANYA_REGRESSION_DATABASE_URL', 'BANYA_REGRESSION_REDIS_URL', 'BANYA_HISTORY_SCALE'):
        env.pop(key, None)

    def run(*cmd):
        subprocess.run(cmd, check=True, env=env, cwd=root)

    def verify_visitor_rollback(service, up):
        down = up.with_name(up.name.replace('.up.sql', '.down.sql'))
        # No visitor data yet: the reverse migration and re-application must work.
        psql = ['psql', '-X', '-q', '-1', '-v', 'ON_ERROR_STOP=1', '-d', service]
        run(*psql, '-f', str(down), '-f', str(up))
        if service == 'identity':
            fixtures = ["INSERT INTO visitors(id, closed_at) VALUES(gen_random_uuid(), now())",
                        """INSERT INTO visitor_codes(id,phone,purpose,binding,digest)
                           VALUES(gen_random_uuid(),'synthetic','register','','test')"""]
            expected = 'Cannot remove visitor history or verification records'
        else:
            order = """INSERT INTO orders(id,department_id,status,access_hash,idempotency_hash,
                request_hash,selection,buyer,quote,amount_kopecks,starts_at,ends_at,visitor_id)
                SELECT gen_random_uuid(),id,'draft','','test','','{}','{}','{}',100,now(),
                now()+interval '1 hour',%s FROM departments LIMIT 1 RETURNING id"""
            fixtures = [order % 'gen_random_uuid()', """WITH o AS (""" + order % 'NULL' + """)
                INSERT INTO visitor_claims(order_id,digest,issued_by,expires_at)
                SELECT id,'test',gen_random_uuid(),now()+interval '10 minutes' FROM o"""]
            expected = 'Cannot remove visitor ownership or active claims'
        for fixture in fixtures:
            # Expected exceptions abort both the fixture and the attempted rollback.
            result = subprocess.run([*psql, '-c', fixture, '-f', str(down)], cwd=root, env=env,
                                    capture_output=True, text=True)
            if result.returncode != 3 or expected not in result.stderr:
                raise RuntimeError(f'{service}: visitor rollback guard failed')
        print(f'{service}: visitor rollback guards passed', flush=True)

    def verify_install_modes():
        binary = str(Path(work) / 'migrate')
        run('go', 'build', '-o', binary, './cmd/migrate')
        for svc, tables in [('catalog', ('baths', 'departments')), ('booking', ('departments', 'resources'))]:
            for mode in ('clean', 'demo'):
                db = svc + '_' + mode
                run('createdb', db)
                config = dict(env, DATABASE_URL=f'postgres://postgres@/{db}?host={work}&sslmode=disable',
                              APP_ENV='production', MIGRATIONS_PATH=str(root / 'services' / svc / 'migrations'))
                def migrate(data, failure=None, direction='up'):
                    result = subprocess.run([binary, direction], env=dict(config, MIGRATION_DATA=data),
                                            capture_output=True, text=True)
                    if failure:
                        if not result.returncode or failure not in result.stderr:
                            raise RuntimeError(f'{db}: expected {failure}')
                    elif result.returncode:
                        raise RuntimeError(f'{db}: {result.stderr[:180]}')

                def counts():
                    query = ' UNION ALL '.join('SELECT count(*) FROM ' + table for table in tables)
                    return list(map(int, subprocess.check_output(
                        ['psql', '-XAt', '-d', db, '-c', query], env=env).split()))

                migrate('' if mode == 'clean' else mode)
                before = counts()
                if (mode == 'clean' and any(before)) or (mode == 'demo' and not all(before)):
                    raise RuntimeError(f'{db}: unexpected fixture counts')
                migrate(mode)
                migrate('clean' if mode == 'demo' else 'demo', 'database data mode mismatch')
                migrate('invalid', 'invalid migration data mode')
                if mode == 'clean':
                    migrate(mode, 'do not support downgrade', 'down')
                if counts() != before:
                    raise RuntimeError(f'{db}: changed existing data')
                print(f'{db}: installation and data mode guards passed', flush=True)

    run('initdb', '--no-instructions', '-U', 'postgres', '-A', 'trust', '--no-locale', '-E', 'UTF8')
    run('pg_ctl', '-l', str(Path(work) / 'server.log'), '-o',
        f"-h '' -k '{work}' -c shared_buffers=16MB -c max_connections=24", '-w', 'start')
    try:
        verify_install_modes()
        for service in ('identity', 'booking'):
            run('createdb', service)
            for path in sorted((root / 'services' / service / 'migrations').glob('*.up.sql')):
                run('psql', '-X', '-q', '-v', 'ON_ERROR_STOP=1', '-d', service, '-f', str(path))
                if path.name in ('000011_visitors.up.sql', '000031_visitors.up.sql'):
                    verify_visitor_rollback(service, path)
        dsn = f"host='{work}' user=postgres sslmode=disable dbname="
        run('createdb', '-T', 'identity', 'owner_test')
        env['BANYA_OWNER_TEST_DB'] = dsn + 'owner_test'
        env.update(BANK_TEST_DB=dsn + 'postgres', BANYA_VISITOR_TEST_DB=dsn + 'identity')
        run('go', 'test', '-count=1', '-race', './...')
        env['BANYA_REGRESSION_DATABASE_URL'] = dsn + 'booking'
        run('go', 'test', '-count=1', '-race', '-run',
            '^TestRegression(ReportMidnight|CabinetHistory|ConcurrentHoldQuota|WalkinRecovery|PerformanceQueries|'
            'ConcurrentDraftDepartmentMove|ContactReceiptExpiresAndPurges|AdminScopeAfterDraftMove|'
            'AdminOrderSummaryQueryCount|HistoryCursorDatabaseCollation)$', './services/booking/internal')
        if os.environ.get('BANYA_HISTORY_SCALE') == '1':
            run('createdb', '-T', 'template0', 'history')
            for path in sorted((root / 'services/booking/migrations').glob('*.up.sql')):
                run('psql', '-X', '-q', '-v', 'ON_ERROR_STOP=1', '-d', 'history', '-f', str(path))
            env.update(BANYA_HISTORY_SCALE='1', BANYA_REGRESSION_DATABASE_URL=dsn + 'history')
            run('go', 'test', '-count=1', '-v', '-run', '^TestHistoryScale$', './services/booking/internal')
    finally:
        run('pg_ctl', '-m', 'fast', '-w', 'stop')
