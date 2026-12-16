#!/usr/bin/env bash
# Run from backend after the production Identity migrations, before starting Identity.
set +x
set -euo pipefail
if [[ $# != 2 || ! -t 0 || ! -f $2 || ! $1 =~ ^[a-z0-9][a-z0-9_-]*$ ]]; then
    echo 'Usage from an interactive terminal: bash deploy/init-owner.sh PROJECT ENV_FILE' >&2
    exit 2
fi
# Do not inherit export attributes, even if the caller uses these variable names.
set +a
unset owner_name owner_password owner_repeat
trap 'unset owner_name owner_password owner_repeat' EXIT
dc=(docker compose --project-name "$1" --env-file "$2" -f docker-compose.yml -f compose.production.yaml)
[[ -n $("${dc[@]}" ps --status running -q postgres) ]] || { echo 'Production PostgreSQL is not running' >&2; exit 1; }
read -r -p 'Имя первого владельца: ' owner_name
IFS= read -rs -p 'Пароль: ' owner_password
printf '\n' >&2
IFS= read -rs -p 'Повторите пароль: ' owner_repeat
printf '\n' >&2
[[ -n $owner_password && $owner_password == "$owner_repeat" ]] || { echo 'Пароли не совпадают или пусты' >&2; exit 1; }
printf '%s\n%s\n' "$owner_name" "$owner_password" | "${dc[@]}" run --rm --no-deps --pull never -T identity init-owner
echo 'Первый владелец создан'
