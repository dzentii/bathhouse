#!/usr/bin/env bash
# Read the live review configuration, copy static files and validate locally.
set -Eeuo pipefail
umask 077
cd "$(dirname "$0")/.."
unset DOCKER_HOST DOCKER_CONTEXT
src=banya-manual-review
target=banya-engine
stand=tmp/manual-review-1213
desktop() { /usr/bin/docker --context desktop-linux "$@"; }
dir=${1:-}
if [[ -z "$dir" ]]; then
  dir=$(mktemp -d "$PWD/tmp/engine-check.XXXXXXXX")
fi
[[ -d "$dir" && -O "$dir" && ! -e "$dir/compose.json" && ! -e "$dir/source.json" ]] || exit 2
echo "Проверка конфигурации в $dir"
desktop compose --env-file "$stand/stand.env" -p "$src" -f docker-compose.yml -f "$stand/compose.yaml" config --format json >"$dir/source.json"
python3 - "$dir" <<'PY'
import json,shutil,subprocess,sys
from pathlib import Path
d=Path(sys.argv[1])
source=d/'source.json'
cfg=json.loads(source.read_text())
def docker(*args):
    return subprocess.check_output(['/usr/bin/docker','--context','desktop-linux',*args],text=True).strip()
names='postgres redis kafka identity catalog booking payment swagger gateway manual-web'.split()
services={k:cfg['services'][k] for k in names}
images={}
for name,v in services.items():
    c=json.loads(docker('inspect','banya-manual-review-'+name+'-1'))[0]
    env=dict(x.split('=',1) for x in c['Config']['Env'] if '=' in x)
    if not c['State']['Running'] or any(env.get(k)!=str(val) for k,val in v.get('environment',{}).items()):
        sys.exit('Изменились настройки или состояние '+name)
    if docker('image','inspect','--format','{{.Id}}',v['image'])!=c['Image']:
        sys.exit('Изменился исходный образ '+name)
    tag=images.setdefault(v['image'],'banya-transfer/'+name+':'+c['Image'][7:23])
    v['image']=tag
    v.pop('build',None)
    v.pop('depends_on',None)
    if name in ('catalog','identity','booking','payment'):
        v['healthcheck']={'test':['CMD','wget','-q','-O','/dev/null','http://127.0.0.1:8080/readyz'],'interval':'10s','timeout':'3s','retries':6}
    mounts={m['Destination']:m for m in c['Mounts']}
    for i,m in enumerate(v.get('volumes',[])):
        actual=mounts[m['target']]
        if m['type']=='volume':
            if actual['Name']!='banya-manual-review_'+m['source']: sys.exit('Неизвестный том')
            continue
        if m['type']!='bind' or not m.get('read_only'): sys.exit('Неизвестное подключение')
        original=Path(m['source'])
        if original!=Path(actual['Source']) and str(actual['Source'])!='/host_mnt'+str(original):
            sys.exit('Изменился путь '+str(original))
        path=d/(name+'-'+str(i))
        if original.is_dir(): shutil.copytree(original,path)
        else: shutil.copy2(original,path)
        m['source']=str(path)
        m['bind']={'selinux':'z','create_host_path':False}
    v['networks']={'default':None}
    for p in v.get('ports',[]):
        if p.get('host_ip')!='127.0.0.1' or p['published'] not in ('18091','14291'): sys.exit('Проверьте порты')
for name in ('catalog','identity','booking','payment'):
    services[name]['depends_on']={k:{'condition':'service_healthy'} for k in ['redis','kafka','postgres']}
services['gateway']['depends_on']={k:{'condition':'service_healthy'} for k in ['catalog','identity','booking','payment']}
services['gateway']['depends_on']['swagger']={'condition':'service_started'}
services['manual-web']['depends_on']={'gateway':{'condition':'service_healthy'}}
volumes={k:{'external':True,'name':'banya-engine_'+k+'_'+d.name.split('.')[-1]} for k in ('pgdata','redisdata','kafkadata')}
(d/'compose.json').write_text(json.dumps({'services':services,'volumes':volumes}).replace('$','$$'))
(d/'images').write_text(''.join(f'{key} {tag}\n' for key,tag in images.items()))
(d/'volumes').write_text(''.join(f'{key} {v["name"]}\n' for key,v in volumes.items()))
source.unlink()
PY
desktop compose --env-file /dev/null -p "$target" -f "$dir/compose.json" config --quiet
echo 'Конфигурация проверена.'
