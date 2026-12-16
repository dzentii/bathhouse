import os
from pathlib import Path
import pty
import secrets
import select
import subprocess
import tempfile
import unittest


class InitOwnerTest(unittest.TestCase):
    def invoke(self, match):
        script = Path(__file__).with_name('init-owner.sh').resolve()
        with tempfile.TemporaryDirectory() as work:
            folder = Path(work)
            (folder / 'production.env').touch()
            docker = folder / 'docker'
            docker.write_text("""#!/usr/bin/env python3
import os, sys
if 'ps' in sys.argv:
    print('postgres')
    sys.exit(0)
assert sys.argv[-2:] == ['identity','init-owner']
assert '-T' in sys.argv and '--no-deps' in sys.argv
name, password = sys.stdin.read().splitlines()
assert name == 'operator' and len(password)==48
assert password not in str(os.environ) and password not in str(sys.argv)
print('provisioned')
""")
            docker.chmod(0o700)
            env = dict(os.environ, PATH=work+os.pathsep+os.environ['PATH'])
            password = secrets.token_hex(24).encode()
            master, slave = pty.openpty()
            try:
                with subprocess.Popen(['bash', str(script), 'qa', 'production.env'], cwd=work,
                                      stdin=slave, stdout=slave, stderr=slave, env=env) as proc:
                    output = b''
                    try:
                        for value in (b'operator', password, password if match else b'other'):
                            part = b''
                            while not part.endswith(b': '):
                                self.assertTrue(bool(select.select([master], [], [], 4)[0]))
                                part += os.read(master, 2048)
                            output += part
                            os.write(master, value+b'\n')
                        self.assertEqual(proc.wait(timeout=5) == 0, match)
                        while select.select([master], [], [], 0)[0]:
                            output += os.read(master, 2048)
                        self.assertFalse(password in output)
                        self.assertEqual(b'provisioned' in output, match)
                    finally:
                        if proc.poll() is None:
                            proc.kill()
            finally:
                os.close(master)
                os.close(slave)

    def test_password_stays_on_stdin(self):
        self.invoke(True)

    def test_mismatch_refused(self):
        self.invoke(False)
