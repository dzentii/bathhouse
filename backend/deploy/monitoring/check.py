#!/usr/bin/env python3
"""Read-only JSON snapshot of the selected Compose project. Run from backend/.

Uses DOCKER_CONTEXT and COMPOSE_FILE. Exit 0 means no alert, 1 means an
alert fired, 2 means at least one observation was unavailable.
"""
import argparse
import json
import subprocess
import sys


def docker(*args):
    return subprocess.run(['docker', *args], capture_output=True, text=True,
                          check=True, timeout=15).stdout.strip()


def inside(service, *args):
    return docker('compose', 'exec', '-T', service, *args)


def query(db, sql):
    return inside('postgres', 'psql', '-X', '-U', 'postgres', '-d', db, '-v',
                  'ON_ERROR_STOP=1', '-qtAc', "SET statement_timeout='5s';" + sql)


def volume(service, path):
    fields = inside(service, 'df', '-Pk', path).splitlines()[-1].split()
    return {'available_bytes': int(fields[-3]) * 1024, 'used_percent': int(fields[-2].rstrip('%'))}


def container(service):
    cid = docker('compose', 'ps', '-aq', service)
    if not cid:
        return {'state': 'missing'}
    template = '{{.State.Status}} {{.RestartCount}} {{.State.OOMKilled}} {{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}'
    status, restarts, oom, health = docker('inspect', '--format', template, cid).split()
    result = {'state': status, 'health': health, 'restarts': int(restarts), 'oom': oom == 'true'}
    if status == 'running' and service == 'kafka':
        processes = docker('top', cid, '-eo', 'pid,stat').splitlines()[1:]
        result['zombies'] = sum(line.split()[1].startswith('Z') for line in processes)
    return result


def outbox(db):
    values = query(db, """SELECT count(*), coalesce(max(attempts),0),
        coalesce(floor(extract(epoch from now()-min(created_at))),0)
        FROM outbox WHERE delivered_at IS NULL""")
    pending, attempts, age = map(int, values.split('|'))
    return {'pending': pending, 'max_attempts': attempts, 'oldest_seconds': age}


def notifications():
    values = query('identity', """SELECT count(*) FILTER(WHERE attempts<6),
        count(*) FILTER(WHERE attempts>=6) FROM visitor_notifications JOIN visitor_codes USING(id)
        WHERE payload IS NOT NULL AND NOT used AND created_at>now()-interval '3 minutes'""")
    pending, failed = map(int, values.split('|'))
    return {'pending': pending, 'exhausted': failed}


def redis_memory():
    info = dict(line.split(':', 1) for line in inside('redis', 'redis-cli', 'INFO', 'memory').splitlines() if ':' in line)
    return {key: int(info[key]) for key in ('used_memory', 'used_memory_rss', 'maxmemory')}


def connections():
    current, maximum = map(int, query('postgres', """SELECT count(*),current_setting('max_connections')
        FROM pg_stat_activity WHERE backend_type='client backend'""").split('|'))
    return {'clients': current, 'max_connections': maximum}


def checks(limit):
    for service in ('catalog', 'booking', 'payment', 'identity', 'postgres', 'redis', 'kafka', 'gateway'):
        yield 'service.' + service, container, (service,), lambda v: (
            v['state'] != 'running' or v['health'] not in ('healthy', 'none')
            or v['oom'] or v.get('zombies', 0) > 0)
    for service, path in [('postgres', '/var/lib/postgresql'), ('redis', '/data'), ('kafka', '/var/lib/kafka/data')]:
        yield 'disk.' + service, volume, (service, path), lambda v: v['used_percent'] >= limit
    for db in ('catalog', 'booking', 'payment'):
        yield 'outbox.' + db, outbox, (db,), lambda v: v['oldest_seconds'] > 120
    yield 'notifications', notifications, (), lambda v: v['exhausted'] > 0
    yield 'postgres', connections, (), lambda v: v['clients'] >= v['max_connections']
    yield 'redis', redis_memory, (), lambda v: 0 < v['maxmemory'] <= v['used_memory']


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--disk-percent', type=int, default=90)
    args = parser.parse_args()
    if not 1 <= args.disk_percent <= 100:
        parser.error('disk-percent must be between 1 and 100')
    data, alerts, unavailable = {}, [], []
    for name, observe, params, alarm in checks(args.disk_percent):
        try:
            data[name] = observe(*params)
            if alarm(data[name]):
                alerts.append(name)
        except (OSError, subprocess.SubprocessError, ValueError, IndexError, KeyError):
            # Neither subprocess output nor the Compose configuration belongs in an alert.
            unavailable.append(name)
    print(json.dumps(dict(metrics=data, alerts=alerts, unavailable=unavailable)))
    return 2 if unavailable else int(bool(alerts))


if __name__ == '__main__':
    sys.exit(main())
