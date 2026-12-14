#!/usr/bin/env bash
# One-time transition from the system review stack to the user's Docker Engine.
set -Eeuo pipefail
umask 077
cd "$(dirname "$0")/.."
unset DOCKER_HOST DOCKER_CONTEXT
[[ $EUID != 0 && -n ${XDG_RUNTIME_DIR:-} ]] || { echo 'Запустите в терминале пользователя без sudo.'; exit 1; }
base="${XDG_DATA_HOME:-$HOME/.local/share}/banya-engine"
exec 9>"$base/switch.lock"
flock -n 9 || { echo 'Уже идёт переключение.'; exit 1; }
shopt -s nullglob
sources=("$base"/run.????????/compose.json)
[[ ${#sources[@]} == 1 ]] || { echo 'Не удалось однозначно определить исходную конфигурацию.'; exit 1; }
source_dir=$(dirname "${sources[0]}")
source_suffix=${source_dir##*.}
dir=$(mktemp -d "$base/v116.XXXXXXXX")
echo "Новая конфигурация: $dir/compose.json"
python3 scripts/prepare-engine-116.py "$source_dir" "$dir"
docker compose --env-file /dev/null -p banya116 -f "$dir/compose.json" config --quiet
system_engine() { sudo /usr/bin/docker --host unix:///var/run/docker.sock "$@"; }
user_engine() { /usr/bin/docker --host "unix://$XDG_RUNTIME_DIR/docker.sock" "$@"; }
stack() { user_engine compose --env-file /dev/null -p banya116 -f "$dir/compose.json" "$@"; }
if [[ ! -S "$XDG_RUNTIME_DIR/docker.sock" ]]; then
  dockerd-rootless-setuptool.sh install
fi
user_engine info --format '{{json .SecurityOptions}}' | grep -q 'name=rootless'
existing=$(user_engine ps -aq --filter label=com.docker.compose.project=banya116)
[[ -z $existing ]] || { echo 'Стенд banya116 уже существует, повторный запуск остановлен.'; exit 1; }
user_engine compose version
echo 'Пароль Linux нужен для чтения образов и переноса данных из системного Docker.'
sudo -v
old_id=$(system_engine info --format '{{.ID}}')
new_id=$(user_engine info --format '{{.ID}}')
[[ -n $new_id && -n $old_id && "$old_id" != "$new_id" ]]
old_postgres=banya-engine-postgres-1
for key in pgdata redisdata kafkadata; do
  case $key in pgdata) svc=postgres;; redisdata) svc=redis;; kafkadata) svc=kafka;; esac
  system_engine inspect --format '{{range .Mounts}}{{println .Name}}{{end}}' "banya-engine-$svc-1" | grep -Fxq "banya-engine_${key}_$source_suffix"
done
while read -r svc image; do
  cid="banya-engine-$svc-1"
  current=$(system_engine inspect --format '{{.State.Running}} {{.Image}}' "$cid")
  actual=$(system_engine image inspect --format '{{.Id}}' "$image")
  [[ $current == "true $actual" ]] || { echo "Проверьте исходный сервис $svc"; exit 1; }
  if [[ $svc == postgres ]]; then helper=$image; fi
  if [[ $(user_engine image inspect --format '{{.Id}}' "$image" 2>/dev/null || true) == "$actual" ]]; then
    echo "Образ $svc уже загружен"
    continue
  fi
  echo "Загрузка локального образа $svc"
  system_engine image save "$image" | user_engine image load
done <"$dir/images"
user_engine run --rm --network none --user 0 --entrypoint tar "$helper" --version >/dev/null
# Compose resolves every external volume even on run --no-deps.
for key in pgdata redisdata kafkadata; do
  target="banya116_${key}_${dir##*.}"
  if user_engine volume inspect "$target" >/dev/null 2>&1; then echo 'Целевой том уже существует'; exit 1; fi
  user_engine volume create "$target"
done
# Check the actual release binary and rootless bind mounts before downtime.
for svc in catalog identity booking payment; do
  stack run --rm -T --no-deps --pull never --entrypoint /bin/sh "$svc" -ec 'test -x /app/service && test -x /app/migrate && test -r /app/migrations/000001_init.up.sql'
done
frontend=(banya-engine-manual-web-1 banya-engine-gateway-1 banya-engine-swagger-1)
apps=(banya-engine-payment-1 banya-engine-booking-1 banya-engine-catalog-1 banya-engine-identity-1)
infra=(banya-engine-kafka-1 banya-engine-redis-1 "$old_postgres")
recover() {
  local rc=$?
  trap - EXIT INT TERM
  set +e
  echo 'Перенос прерван. Возвращаю исходные контейнеры.'
  stack down --timeout 40
  system_engine start "${infra[@]}"
  system_engine start "${apps[@]}"
  system_engine start "${frontend[@]}"
  curl -fsS --retry 12 --retry-delay 3 --retry-all-errors --max-time 6 -o /dev/null http://127.0.0.1:14291/api/v1/baths &&
    echo 'Исходный API снова доступен.'
  exit "$rc"
}
counts() {
  local engine=$1 db table
  for db in catalog identity booking payment; do
    case $db in catalog) table=baths;; identity) table=admins;; booking) table=orders;; payment) table=attempts;; esac
    echo "$db"
    if [[ $engine == old ]]; then
      system_engine exec "$old_postgres" psql -XAt -U postgres -d "$db" -v ON_ERROR_STOP=1 -c "select count(*) from $table"
    else
      stack exec -T postgres psql -XAt -U postgres -d "$db" -v ON_ERROR_STOP=1 -c "select count(*) from $table"
    fi
  done
}
sudo -v
echo 'Короткая остановка сайта для копирования. Не закрывайте терминал.'
trap recover EXIT
trap 'exit 130' INT TERM
system_engine stop --timeout 60 "${frontend[@]}"
system_engine stop --timeout 60 "${apps[@]}"
counts old >"$dir/before"
system_engine stop --timeout 60 "${infra[@]}"
remaining=$(system_engine ps -q --filter label=com.docker.compose.project=banya-engine)
[[ -z $remaining ]]
for key in pgdata redisdata kafkadata; do
  echo "Копирование $key"
  system_engine run --rm --network none --user 0 --entrypoint tar --mount "type=volume,source=banya-engine_${key}_$source_suffix,target=/data,readonly" "$helper" -C /data -cpf - . |
    user_engine run --rm -i --network none --user 0 --entrypoint tar -v "banya116_${key}_${dir##*.}:/data" "$helper" --numeric-owner -C /data -xpf -
done
user_engine run --rm --network none --user 0 --entrypoint sh -v "banya116_pgdata_${dir##*.}:/data:ro" "$helper" -ec 'test -s /data/18/docker/PG_VERSION'
stack up -d --no-build --pull never --wait --wait-timeout 240 postgres redis kafka
for svc in catalog identity booking payment; do
  echo "Обновление схемы $svc"
  stack run --rm -T --no-deps --pull never --entrypoint /app/migrate "$svc" up
done
counts new >"$dir/after"
cmp "$dir/before" "$dir/after"
echo 'Количество записей совпадает во всех четырёх базах.'
stack up -d --no-build --pull never --wait --wait-timeout 240
curl -fsS --max-time 10 -o /dev/null http://127.0.0.1:14291/
curl -fsS --max-time 10 -o /dev/null http://127.0.0.1:18091/api/v1/baths
curl -fsS --max-time 10 http://127.0.0.1:14291/api/v1/departments/b1-male-general/booking-config |
  python3 -c 'import json,sys; v=json.load(sys.stdin); sys.exit(0 if {"web_hold_minutes","entry_lead_minutes","sauna_deposit_percent"} <= v.keys() else 1)'
trap - EXIT INT TERM
echo "Стенд 1.16 доступен на http://127.0.0.1:14291/ — $dir/compose.json"
user_engine ps --filter label=com.docker.compose.project=banya116 --format '{{.Names}} {{.Status}}'
