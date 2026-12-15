"""Generate local, synthetic emulator accounts without printing their credentials."""
import argparse
import json
import os
from pathlib import Path
import secrets

parser = argparse.ArgumentParser()
parser.add_argument("bath", nargs="+", type=int, help="numeric bath ID")
args = parser.parse_args()
if min(args.bath) < 1:
    parser.error("bath IDs must be positive")
root = Path(__file__).resolve().parents[1]
target = root / "tmp" / "emulator.json"
target.parent.mkdir(mode=0o700, exist_ok=True)
accounts = {
    bath: {
        "mode": "alfa_emulator",
        "user": f"local-{bath}",
        "password": secrets.token_hex(32),
        "callback_key": secrets.token_hex(32),
        "organization": f"Баня №{bath}",
        "return_url": "http://127.0.0.1:14291/",
    }
    for bath in args.bath
}
if target.exists():
    raise SystemExit("Existing emulator configuration preserved")
with os.fdopen(os.open(target, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600), "w") as out:
    json.dump(accounts, out, ensure_ascii=False, indent=2)
