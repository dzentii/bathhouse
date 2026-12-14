#!/usr/bin/env bash
# Copy the existing local review stand. Run as the Desktop owner, never as root.
set -Eeuo pipefail
umask 077
cd "$(dirname "$0")/.."
unset DOCKER_HOST DOCKER_CONTEXT
src=banya-manual-review
stand=tmp/manual-review-1213
target=banya-engine
base="${XDG_DATA_HOME:-$HOME/.local/share}/banya-engine"
[[ $EUID != 0 && -r $stand/stand.env ]] || { echo 'Запустите от владельца локального стенда, без sudo.'; exit 1; }
[[ $# == 0 ]] || exit 2
mkdir -p "$base"
exec 9>"$base/switch.lock"
flock -n 9 || { echo 'Перенос уже запущен.'; exit 1; }
desktop() { /usr/bin/docker --context desktop-linux "$@"; }
engine() { sudo /usr/bin/docker --host unix:///var/run/docker.sock "$@"; }
compose() { engine compose --env-file /dev/null -p "$target" -f "$dir/compose.json" "$@"; }
probe() {
  local url
  for url in http://127.0.0.1:14291/ http://127.0.0.1:14291/api/v1/baths http://127.0.0.1:18091/api/v1/baths; do
    curl -fsS --max-time 8 -o /dev/null "$url" || return 1
  done
}
probe
dir=$(mktemp -d "$base/run.XXXXXXXX")
echo "Файлы стенда: $dir"
bash scripts/prepare-local-engine.sh "$dir"
echo 'Для доступа к Docker Engine введите пароль Linux в терминале.'
sudo -v
engine info --format 'Docker Engine {{.ServerVersion}}'
engine compose version
existing=$(engine ps -aq --filter "label=com.docker.compose.project=$target")
[[ -z $existing ]] || { echo 'В Engine уже есть этот проект. Повторный перенос остановлен.'; exit 1; }
source_id=$(desktop info --format '{{.ID}}')
dest_id=$(engine info --format '{{.ID}}')
[[ -n $source_id && -n $dest_id && $source_id != "$dest_id" ]] || exit 1
while read -r original tag; do
  echo "Копирование $original"
  desktop image tag "$original" "$tag"
  desktop image save "$tag" | engine image load
done <"$dir/images"
helper=$(awk '$1 ~ /^postgres:/ {print $2}' "$dir/images")
[[ -n $helper ]]
compose config --quiet
engine run --rm --network none --entrypoint tar "$helper" --version >/dev/null
desktop run --rm --network none --entrypoint tar "$helper" --version >/dev/null
while read -r key dest; do
  desktop volume inspect "${src}_$key" >/dev/null
  if engine volume inspect "$dest" >/dev/null 2>&1; then echo "Том $dest уже существует."; exit 1; fi
  engine volume create "$dest"
done <"$dir/volumes"
stop_source() { local names=(); for s in "$@"; do names+=("$src-$s-1"); done; desktop stop --timeout 60 "${names[@]}"; }
rollback() {
  local code=$?
  trap - EXIT INT TERM
  set +e
  echo 'Переключение не завершилось. Возвращаю исходный стенд.'
  compose stop --timeout 30
  desktop start "$src-postgres-1" "$src-redis-1" "$src-kafka-1"
  desktop start "$src-identity-1" "$src-catalog-1" "$src-booking-1" "$src-payment-1" "$src-swagger-1" "$src-gateway-1" "$src-manual-web-1"
  exit "$code"
}
trap rollback EXIT
trap 'exit 130' INT TERM
echo 'На время копирования данных сайт будет недоступен.'
stop_source manual-web gateway swagger
stop_source payment booking catalog identity
stop_source kafka redis postgres
remaining=$(desktop ps -q --filter "label=com.docker.compose.project=$src")
[[ -z $remaining ]] || exit 1
while read -r key dest; do
  echo "Копирование $key"
  desktop volume inspect "${src}_$key" >/dev/null
  desktop run --rm --network none --user 0 --entrypoint tar -v "${src}_$key:/data:ro" "$helper" -C /data -cpf - . |
    engine run --rm -i --network none --user 0 --entrypoint tar -v "$dest:/data" "$helper" --numeric-owner -C /data -xpf -
done <"$dir/volumes"
engine run --rm --network none --entrypoint sh -v "$(awk '$1=="pgdata" {print $2}' "$dir/volumes"):/data:ro" "$helper" -ec 'test -s /data/18/docker/PG_VERSION'
compose up -d --no-build --pull never --wait --wait-timeout 240
probe
trap - EXIT INT TERM
echo "Готово. Сайт http://127.0.0.1:14291/ работает в Docker Engine. Конфигурация: $dir/compose.json"
running=$(desktop ps -q) || exit 0
if [[ -z $running ]]; then desktop desktop stop || echo 'Закройте Docker Desktop через меню.'; fi
