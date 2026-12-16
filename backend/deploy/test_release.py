"""Exercise deployment ordering/failure handling without Docker, SSH or a real VPS."""
import json
import os
from pathlib import Path
import shlex
import subprocess
import tempfile
import unittest


class ReleaseTest(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="banya-release-test-")
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.old = "a" * 40
        self.new = "b" * 40
        self.source = Path(__file__).resolve().parent
        (self.root / "shared").mkdir()
        (self.root / "backups").mkdir()
        (self.root / "shared/.env").write_text(
            "DOMAIN=test.example.ru\nAPP_ENV=production\nCOOKIE_SECURE=true\n"
            "PUBLIC_URL=https://test.example.ru\nALLOWED_ORIGIN=https://test.example.ru\n"
        )
        for sha in [self.old, self.new]:
            deploy = self.root / "releases" / sha / "backend/deploy"
            deploy.mkdir(parents=True)
            (deploy / "release.sh").write_text(
                (self.source / "release.sh").read_text().replace(
                    "root=/opt/banya", "root=" + shlex.quote(str(self.root))
                )
            )
            for relative in ('smoke.sh', 'rollback.py', 'Caddyfile.staging', 'nginx/nginx.conf', 'backup.sh'):
                target = deploy / relative
                target.parent.mkdir(exist_ok=True)
                target.write_text((self.source / relative).read_text())
            (deploy.parent / 'api').mkdir()
            (deploy.parent / 'api/openapi.yaml').write_text('openapi: 3.1.0')
        mock_bin = self.root / "bin"
        mock_bin.mkdir()
        # Model the target volume independently of the test runner's /tmp.
        df = mock_bin / "df"
        df.write_text("""#!/bin/sh
echo 'Filesystem 1024-blocks Used Available Capacity Mounted'
echo "test 10485760 0 $DEPLOY_TEST_FREE_KIB 0% /"
""")
        df.chmod(0o700)
        docker = mock_bin / "docker"
        docker.write_text("""#!/usr/bin/env python3
import json, os, sys
args = sys.argv[1:]
with open(os.environ['DEPLOY_TEST_LOG'], 'a') as log:
    log.write(json.dumps(args) + '\\n')
failure = os.environ.get('DEPLOY_TEST_FAIL')
if 'config' in args:
    import secrets
    common = dict(APP_ENV='production', COOKIE_SECURE='true', PUBLIC_URL='https://test.example.ru',
                  ALLOWED_ORIGIN='https://test.example.ru', INTERNAL_API_KEY=secrets.token_hex(32))
    services = {n: dict(image='ghcr.io/example/banya/' + n + ':' + 'b'*40, environment=common.copy())
                for n in ('identity', 'catalog', 'booking', 'payment')}
    for n in list(services):
        services['migrate-' + n] = dict(image=services[n]['image'], environment=dict(MIGRATION_DATA='demo'))
    services['identity']['environment'].update(BANYA_DEPLOYMENT='staging',ADMIN_PASSWORD=secrets.token_hex(24))
    services['payment']['environment']['BANYA_DEPLOYMENT']='staging'
    if failure == 'wrong-target':
        services['payment']['environment']['BANYA_DEPLOYMENT']='production'
    if failure == 'migration-secret':
        services['migrate-identity']['environment']['ADMIN_PASSWORD']='private-marker'
    if failure == 'migration-image':
        services['migrate-identity']['image'] = 'wrong'
    if failure == 'migration-mode':
        services['migrate-booking']['environment']['MIGRATION_DATA'] = 'clean'
    booking = services['booking']['environment']
    booking.update(ORDER_TOKEN_KEY=secrets.token_hex(32), TICKET_TOKEN_KEY=secrets.token_hex(32))
    if failure == 'key-reuse':
        booking['ORDER_TOKEN_KEY'] = common['INTERNAL_API_KEY']
    if failure == 'development':
        services['payment']['environment']['APP_ENV'] = 'development'
    if failure == 'wrong-image':
        services['booking']['image'] = 'wrong'
    if failure == 'inbox':
        services['identity']['environment']['VISITOR_TEST_INBOX'] = 'private-marker'
    for n in ('caddy', 'gateway', 'swagger', 'frontend'):
        services[n] = dict(image=n)
    print(json.dumps({'services': services}))
if args[0] in ('image', 'inspect'):
    print('sha256:' + 'f' * 64)
if args[0] == 'run':
    print('c' * 64 + '  000001_init.up.sql')
if 'ps' in args:
    print('container')
if 'psql' in args:
    print('' if failure == 'dirty' else '1')
if failure == 'pull' and 'pull' in args:
    sys.exit(1)
if failure == 'checkpoint' and 'backup' in args and 'once' in args:
    sys.exit(1)
if failure == 'migration' and 'run' in args and 'migrate-booking' in args:
    sys.exit(1)
if 'exec' in args and any('/api/v1/baths' in arg for arg in args):
    print('{"baths": [{"id": "test"}]}')
""")
        docker.chmod(0o700)
        curl = mock_bin / "curl"
        curl.write_text("""#!/bin/sh
case "$*" in
    *"/__missing_frontend_route__"*)
        if [ "$DEPLOY_TEST_FAIL" = "routing" ]; then echo 200; else echo 404; fi ;;
    *"/internal/"*|*"/metrics"*|*"/readyz"*)
        if [ "$DEPLOY_TEST_FAIL" = "exposure" ]; then echo 200; else echo 404; fi ;;
    *"/api/v1/admin/me"*|*"/api/v1/visitor/me"*)
        if [ "$DEPLOY_TEST_FAIL" = "anonymous" ]; then echo 200; else echo 401; fi ;;
    *"--write-out"*) echo 200 ;;
esac
""")
        curl.chmod(0o700)
        self.log = self.root / "calls.jsonl"
        self.env = {**os.environ, "PATH": str(mock_bin) + os.pathsep + os.environ["PATH"],
                    "DEPLOY_TEST_LOG": str(self.log), "DEPLOY_TEST_FREE_KIB": str(5 * 1024 * 1024)}

    def previous(self):
        old = self.root / "releases" / self.old
        (old / "release.env").write_text("IMAGE_TAG=" + self.old + "\n")
        (self.root / "current").symlink_to(old)

    def run_release(self, failure=""):
        self.env["DEPLOY_TEST_FAIL"] = failure
        result = subprocess.run([
            "bash", str(self.root / "releases" / self.new / "backend/deploy/release.sh"),
            self.new, "ghcr.io/example/banya",
        ], env=self.env, text=True, capture_output=True)
        calls = [json.loads(line) for line in self.log.read_text().splitlines()]
        return result, calls

    def test_unsafe_compose_overrides_fail_before_downtime(self):
        self.previous()
        for case in ('development', 'key-reuse', 'inbox', 'wrong-image', 'migration-mode', 'migration-image'):
            with self.subTest(case=case):
                result, calls = self.run_release(case)
                self.assertNotEqual(result.returncode, 0)
                self.assertNotIn('private-marker', result.stdout + result.stderr)
                self.assertTrue(all('config' in call for call in calls))
                self.assertEqual((self.root / "current").resolve().name, self.old)

    def test_first_release_has_no_previous_link(self):
        result, calls = self.run_release()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual((self.root / "current").resolve().name, self.new)
        self.assertFalse((self.root / "previous").is_symlink())
        self.assertFalse(any("backup" in call for call in calls))
        self.assertEqual(sum(any(arg.startswith("migrate-") for arg in call) and "run" in call for call in calls), 4)

        self.assertTrue((self.root / 'current/release-proof.json').is_file())

    def test_dirty_schema_cannot_be_recorded(self):
        self.previous()
        result, calls = self.run_release('dirty')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('stop', calls[-1])
        self.assertFalse((self.root / 'releases' / self.new / 'release-proof.json').exists())
        self.assertEqual((self.root / 'current').resolve().name, self.old)

    def test_update_checkpoints_before_migrations(self):
        self.previous()
        result, calls = self.run_release()
        self.assertEqual(result.returncode, 0, result.stderr)
        checkpoint = next(i for i, call in enumerate(calls) if "backup" in call)
        migration = next(i for i, call in enumerate(calls) if "migrate-catalog" in call)
        self.assertLess(checkpoint, migration)
        self.assertEqual((self.root / "previous").resolve().name, self.old)
        self.assertEqual((self.root / "current").resolve().name, self.new)

    def test_low_disk_space_preserves_running_release(self):
        self.previous()
        self.env["DEPLOY_TEST_FREE_KIB"] = str(5 * 1024 * 1024 - 1)
        result, calls = self.run_release()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Need at least 5 GiB", result.stderr)
        self.assertFalse(any("stop" in call or "run" in call for call in calls))
        self.assertEqual((self.root / "current").resolve().name, self.old)

    def test_unknown_frontend_route_must_return_404(self):
        self.previous()
        result, _ = self.run_release("routing")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Expected HTTP 404", result.stderr)
        self.assertEqual((self.root / "current").resolve().name, self.old)

    def test_unprotected_routes_block_release(self):
        self.previous()
        for case in ('anonymous', 'exposure'):
            with self.subTest(case=case):
                result, calls = self.run_release(case)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn('stop', calls[-1])
                self.assertEqual((self.root / "current").resolve().name, self.old)

    def test_pull_failure_does_not_stop_running_services(self):
        self.previous()
        result, calls = self.run_release("pull")
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse(any("stop" in call for call in calls))
        self.assertEqual((self.root / "current").resolve().name, self.old)

    def test_checkpoint_failure_restarts_old_services(self):
        self.previous()
        result, calls = self.run_release("checkpoint")
        self.assertNotEqual(result.returncode, 0)
        self.assertTrue(any("up" in call and "--no-deps" in call for call in calls))
        self.assertFalse(any("migrate-catalog" in call for call in calls))
        self.assertEqual((self.root / "current").resolve().name, self.old)

    def test_migration_failure_stops_apps_without_schema_rollback(self):
        self.previous()
        result, calls = self.run_release("migration")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("stop", calls[-1])
        self.assertFalse(any("start" in call or "down" in call for call in calls))
        self.assertEqual((self.root / "current").resolve().name, self.old)


if __name__ == "__main__":
    unittest.main()
