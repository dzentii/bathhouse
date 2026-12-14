"""Prepare the local review stand on disk without modifying live containers."""
import json
import os
import re
import shutil
import sys
from pathlib import Path

os.umask(0o077)
root = Path(__file__).resolve().parents[1]
src, dst = (Path(arg).resolve() for arg in sys.argv[1:])
if not re.fullmatch(r'run\.[a-zA-Z0-9]{8}', src.name) or not dst.is_dir() or any(dst.iterdir()):
    sys.exit('Ожидались исходный каталог run.XXXXXXXX и пустой каталог назначения')
config = json.loads((src / 'compose.json').read_text())
apps = ['catalog', 'identity', 'booking', 'payment']
services = config['services']
if set(services) != set(apps + ['gateway', 'manual-web', 'swagger', 'postgres', 'redis', 'kafka']):
    sys.exit('Состав исходного стенда изменился')
if any(services[k]['environment'].get('APP_ENV') != 'development' for k in apps):
    sys.exit('Только для локального тестового стенда')
versions = {'catalog': 7, 'identity': 8, 'booking': 21, 'payment': 3}
for name, service in services.items():
    if not re.fullmatch(r'banya-transfer/[a-z-]+:[0-9a-f]{16}', service['image']):
        sys.exit('Неизвестный образ ' + name)
    for port in service.get('ports', []):
        if port['host_ip'] != '127.0.0.1' or port['published'] not in ['14291', '18091']:
            sys.exit('Проверьте публикацию портов')
    for index, mount in enumerate(service.get('volumes', [])):
        if mount['type'] == 'volume':
            continue
        original = Path(mount['source']).resolve()
        if original.parent != src or not mount.get('read_only'):
            sys.exit('Проверьте подключения ' + name)
        dest = dst / f'{name}-{index}'
        if mount['target'] == '/app/service':
            original = root / 'tmp/engine-116/bin' / name
        elif mount['target'] == '/app/migrations':
            original = root / 'services' / name / 'migrations'
            if max(int(p.name.split('_')[0]) for p in original.glob('*.up.sql')) != versions[name]:
                sys.exit('Версия схемы изменилась: ' + name)
        elif mount['target'] in ('/spec/openapi.yaml', '/etc/banya/openapi.yaml'):
            original = root / 'api/openapi.yaml'
        elif mount['target'] == '/etc/nginx/nginx.conf':
            original = root / 'deploy/nginx/nginx.conf'
        if original.is_dir():
            shutil.copytree(original, dest)
        else:
            shutil.copy2(original, dest)
            dest.chmod(0o755 if mount['target'] == '/app/service' else 0o644)
        mount['source'] = str(dest)
    if name in apps:
        service['volumes'].append({'type': 'bind', 'source': str(dst/'migrate'), 'target': '/app/migrate',
                                   'read_only': True, 'bind': {'selinux':'z', 'create_host_path':False}})
        service['environment']['MIGRATIONS_PATH'] = '/app/migrations'
shutil.copy2(root/'tmp/engine-116/bin/migrate', dst/'migrate')
(dst/'migrate').chmod(0o755)
for key in ('pgdata', 'redisdata', 'kafkadata'):
    entry = config['volumes'][key]
    if entry['name'] != 'banya-engine_' + key + '_' + src.name[4:]:
        sys.exit('Исходные тома отличаются от ожидаемых')
    entry['name'] = 'banya116_' + key + '_' + dst.name.split('.')[-1]
    entry['external'] = True
(dst/'images').write_text(''.join(f"{key} {services[key]['image']}\n" for key in services if key != 'manual-web'))
(dst/'compose.json').write_text(json.dumps(config))
