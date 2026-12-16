#!/usr/bin/env python3
"""Check or switch to the last successful staging release without downgrading data."""
import argparse
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import uuid

DATABASES = ('catalog', 'booking', 'payment', 'identity')
APPS = (*DATABASES, 'frontend', 'swagger', 'gateway', 'caddy')


class Blocked(Exception):
    pass


def require(ok, message):
    if not ok:
        raise Blocked(message)


def digest(data):
    return hashlib.sha256(data).hexdigest()


class Release:
    def __init__(self, path):
        self.path = path
        self.root = path.parent.parent
        self.env = self.root / 'shared/.env'
        self.config = path / 'release.env'
        self.proof = path / 'release-proof.json'
        self.command = ['docker', 'compose', '--project-name', 'banya-staging',
                        '--env-file', str(self.env), '--env-file', str(self.config),
                        '-f', 'docker-compose.yml', '-f', 'compose.production.yaml',
                        '-f', 'compose.staging.yaml']

    def run(self, *args):
        # Output can contain the resolved credentials. Never forward it to a terminal.
        result = subprocess.run(args, cwd=self.path / 'backend', capture_output=True, check=True)
        return result.stdout.decode().strip()

    def compose(self, *args):
        return self.run(*self.command, *args)

    def snapshot(self):
        spec = json.loads(self.compose('config', '--format', 'json'))
        images, schema = {}, {}
        for name in APPS:
            tag = spec['services'][name]['image']
            image = self.run('docker', 'image', 'inspect', '--format', '{{.Id}}', tag)
            require(re.fullmatch(r'sha256:[a-f0-9]{64}', image), 'Unresolved service image')
            images[name] = image
            if name in DATABASES:
                # Read migrations from the exact local image, without network, mounts or secrets.
                listing = self.run('docker', 'run', '--rm', '--pull=never', '--network=none',
                                   '--read-only', '--entrypoint', '/bin/sh', image,
                                   '-ec', 'cd /app/migrations; sha256sum *.up.sql')
                versions = []
                for line in listing.splitlines():
                    match = re.fullmatch(r'[a-f0-9]{64}\s+(\d+)_[^/]+\.up\.sql', line)
                    require(match, 'Unexpected migration file')
                    versions.append(int(match[1]))
                require(versions, 'Empty migration directory')
                schema[name] = {'version': max(versions), 'digest': digest(listing.encode())}
        files = {}
        for relative in ('deploy/Caddyfile.staging', 'deploy/nginx/nginx.conf',
                         'api/openapi.yaml', 'deploy/smoke.sh', 'deploy/backup.sh'):
            files[relative] = digest((self.path / 'backend' / relative).read_bytes())
        return {'config': digest(json.dumps(spec, sort_keys=True).encode()),
                'images': images, 'schema': schema, 'files': files}

    def check_database(self, schema):
        for db in DATABASES:
            version = self.compose('exec', '-T', 'postgres', 'psql', '-X', '-U', 'postgres',
                                   '-d', db, '-qtAc', 'SELECT version FROM schema_migrations WHERE NOT dirty')
            require(version == str(schema[db]['version']), f'{db}: unexpected or dirty schema')

    def check_running(self, snapshot):
        for name in APPS:
            cid = self.compose('ps', '-q', name)
            require(cid and self.run('docker', 'inspect', '--format', '{{.Image}}', cid)
                    == snapshot['images'][name], f'{name}: unexpected running image')

    def record(self):
        state = self.snapshot()
        self.check_database(state['schema'])
        self.check_running(state)
        tmp = self.proof.with_suffix('.tmp')
        tmp.write_text(json.dumps(state, sort_keys=True))
        tmp.replace(self.proof)

    def verify(self):
        require(self.proof.is_file(), 'No proof from a successful deployment')
        state = json.loads(self.proof.read_text())
        require(self.snapshot() == state, 'Deployment configuration, files or images have changed')
        return state

    def stop(self):
        self.compose('stop', 'caddy', 'gateway', *DATABASES)

    def start(self):
        self.compose('up', '-d', '--no-deps', '--no-build', '--pull', 'never',
                     '--wait', '--wait-timeout', '180', *APPS)
        self.run('bash', 'deploy/smoke.sh', str(self.env), str(self.config))


def link(root, name, path):
    temporary = root / ('.' + name + '-' + uuid.uuid4().hex)
    temporary.symlink_to(path)
    temporary.replace(root / name)


def switch(current, previous, apply):
    source, target = current.verify(), previous.verify()
    require(source['schema'] == target['schema'], 'Incompatible migrations. No downgrade attempted.')
    current.check_running(source)
    current.check_database(source['schema'])
    require(shutil.disk_usage(current.root).free >= 5 * 1024**3, 'Less than 5 GiB free')
    if not apply:
        return
    try:
        current.stop()
        current.compose('--profile', 'ops', 'run', '--rm', '--no-deps', '--pull', 'never', 'backup', 'once')
        current.check_database(source['schema'])
        previous.start()
        previous.check_running(target)
        link(current.root, 'previous', current.path)
        link(current.root, 'current', previous.path)
    except (OSError, Blocked, subprocess.SubprocessError, KeyboardInterrupt):
        # Never try a down migration or restore a dump over a live database.
        try:
            current.stop()
            current.check_database(source['schema'])
            current.start()
            current.check_running(source)
            link(current.root, 'current', current.path)
            link(current.root, 'previous', previous.path)
        except (OSError, Blocked, subprocess.SubprocessError):
            current.stop()
            raise Blocked('Recovery failed. Verify service state before reopening traffic.') from None
        raise Blocked('Rollback failed. Original release restored and checked.') from None


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--apply', metavar='PREVIOUS_SHA', help='Switch only to this exact previous release')
    args = parser.parse_args()
    root = Path('/opt/banya')
    os.umask(0o077)
    with (root / 'deploy.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        releases = []
        for name in ('current', 'previous'):
            path = (root / name).resolve(strict=True)
            require(path.parent == root / 'releases' and re.fullmatch('[a-f0-9]{40}', path.name),
                    'Invalid release reference')
            releases.append(Release(path))
        current, previous = releases
        require(current.path != previous.path, 'Releases must differ')
        require(args.apply is None or args.apply == previous.path.name, 'Unexpected rollback target')
        switch(current, previous, args.apply is not None)
        print('Rollback completed' if args.apply else 'Rollback checks passed', previous.path.name)


if __name__ == '__main__':
    try:
        main()
    except Blocked as error:
        sys.exit(str(error))
    except (OSError, subprocess.SubprocessError, ValueError, KeyError):
        sys.exit('Rollback checks or operations failed. Check the deployment lock and local release files.')
