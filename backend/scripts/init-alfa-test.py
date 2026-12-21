"""Write local Alfa UAT settings. Never call the bank or accept secrets via argv."""
import getpass
import json
import os
from pathlib import Path
import sys
import warnings


def main():
    if not sys.stdin.isatty() or os.getuid() == 0:
        raise SystemExit("Запустите в личном терминале без sudo.")
    folder = Path.home() / ".config" / "banya"
    folder.mkdir(mode=0o700, parents=True, exist_ok=True)
    if folder.is_symlink() or folder.stat().st_uid != os.getuid() or folder.stat().st_mode & 0o077:
        raise SystemExit("Проверьте владельца и права ~/.config/banya. Нужен личный каталог с правами 700.")
    path = folder / "alfa-test.json"
    if path.exists():
        raise SystemExit("Настройки уже существуют. Файл сохранён без изменений.")
    print("Только тестовая среда Альфа-Банка. Один магазин для бань 1 и 2. Ввод скрыт.")
    warnings.simplefilter("error", getpass.GetPassWarning)
    user = getpass.getpass("Тестовый логин API из второго раздела письма: ").strip()
    if not user or user.lower().endswith("-operator") or user.startswith("local-"):
        raise SystemExit("Нужен логин для интеграции по API.")
    password = getpass.getpass("Тестовый пароль API: ")
    if len(password.encode()) < 12:
        raise SystemExit("Платёжный сервис ожидает пароль длиной от 12 байт. Файл не создан.")
    if password != getpass.getpass("Повторите пароль API: "):
        raise SystemExit("Пароли не совпадают. Файл не создан.")
    account = dict(mode="alfa_test", user=user, password=password, organization="sandbox",
                   local_polling=True, return_url="http://localhost:4200/result/")
    with os.fdopen(os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600), "w") as out:
        json.dump({1: account, 2: account}, out)
    print("Настройки записаны в ~/.config/banya/alfa-test.json. Запросов в банк не было.")


if __name__ == "__main__":
    try:
        main()
    except (getpass.GetPassWarning, EOFError, KeyboardInterrupt):
        raise SystemExit("Ввод прерван или скрытый ввод недоступен.") from None
