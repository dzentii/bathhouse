#!/usr/bin/env python3
"""Restore the latest backup of each service into a fresh disposable database."""
import hashlib
import os
import re
import subprocess
import uuid
from pathlib import Path

root=Path(__file__).resolve().parents[1]
values=dict(line.split('=',1) for line in Path(os.environ.get('BANYA_TEST_ENV_FILE',root/'.env')).read_text().splitlines() if '=' in line)
if values.get('APP_ENV')!='development':raise SystemExit('Only local development restoration tests are allowed')
backup_dir=Path(os.environ.get('BACKUP_DIR',values.get('BACKUP_DIR','./backups')))
if not backup_dir.is_absolute():backup_dir=root/backup_dir

def psql(sql,database='postgres'):
    result=subprocess.run(['docker','compose','exec','-T','postgres','psql','-U','postgres','-d',database,'-v','ON_ERROR_STOP=1','-tAc',sql],cwd=root,text=True,capture_output=True)
    if result.returncode:raise RuntimeError('Restore test query failed')
    return result.stdout.strip()

services = ['catalog', 'booking', 'payment', 'identity']
manifests = sorted(backup_dir.glob('banya-*.sha256'))
if not manifests:
    raise SystemExit('Create a complete backup with the current backup script first')
manifest = manifests[-1]
stamp = manifest.stem.removeprefix('banya-')
if not re.fullmatch(r'[0-9]{8}T[0-9]{15}Z', stamp):
    raise SystemExit('Invalid checkpoint identifier')
expected = []
for service in services:
    archive = backup_dir / f'banya-{service}-{stamp}.dump'
    with archive.open('rb') as stream:
        digest = hashlib.file_digest(stream, 'sha256').hexdigest()
    expected.append(f'{digest}  {archive.name}')
if manifest.read_text().splitlines() != expected:
    raise SystemExit('Backup checksum mismatch or incomplete checkpoint')

for service in services:
    name=f'banya_restore_{service}_{uuid.uuid4().hex}'
    psql(f'CREATE DATABASE "{name}" OWNER {service}')
    try:
        command=f'pg_restore -h postgres -U postgres --no-owner --role={service} --exit-on-error -d {name} /backups/banya-{service}-{stamp}.dump'
        restored=subprocess.run(['docker','compose','--profile','ops','run','--rm','--no-deps','--entrypoint','/bin/sh','backup','-ec',command],cwd=root,text=True,capture_output=True)
        if restored.returncode:raise RuntimeError(f'{service}: pg_restore failed')
        def verify(query, label):
            if psql(query, name) != 't':
                raise RuntimeError(f'{service}: restore check failed ({label})')

        verify('SELECT NOT dirty FROM schema_migrations', 'migration state')
        table, minimum = {'catalog': ('departments', 16), 'booking': ('resources', 149),
                          'payment': ('attempts', 0), 'identity': ('admins', 1)}[service]
        verify(f'SELECT count(*) >= {minimum} FROM {table}', 'baseline data')
        if service == 'booking':
            verify("""SELECT NOT EXISTS(
                SELECT FROM orders o JOIN cash_shifts s ON s.id=o.shift_id
                JOIN departments d ON d.id=o.department_id WHERE s.bath_id<>d.bath_id
                OR s.actor_id<>o.staff_actor_id OR o.status<>'confirmed')""", 'shift ownership')
            verify("""SELECT NOT EXISTS(
                SELECT FROM ticket_visits v JOIN orders o ON o.id=v.order_id
                WHERE o.status<>'confirmed' OR o.ticket_hash IS NULL)""", 'admission')
            # A sauna deposit reserves capacity but does not issue a ticket.
            verify("""SELECT NOT EXISTS(
                SELECT FROM orders WHERE status='confirmed' AND booking_source='web'
                AND CASE WHEN deposit_paid_kopecks>0 AND balance_paid_at IS NULL
                    THEN ticket_hash IS NOT NULL OR ticket_expires_at IS NOT NULL
                    ELSE ticket_hash IS NULL OR ticket_expires_at IS NULL END)""", 'ticket eligibility')
        if service in {'catalog', 'booking', 'payment'}:
            before = int(psql('SELECT count(*) FROM outbox', name))
            psql('UPDATE outbox SET delivered_at=NULL,next_attempt_at=clock_timestamp()', name)
            verify(f'SELECT count(*) = {before} FROM outbox WHERE delivered_at IS NULL', 'outbox replay')
        print(f'{service}: backup restored and data verified')
    finally:
        psql(f'DROP DATABASE "{name}" WITH (FORCE)')
