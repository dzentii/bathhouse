"""Resolve the real Compose overlays offline, without loading the local .env."""
import json
import os
from pathlib import Path
import secrets
import shutil
import subprocess
import unittest


@unittest.skipUnless(shutil.which('docker'), 'Docker Compose CLI required')
class DeploymentModesTest(unittest.TestCase):
    def test_isolation(self):
        env = {k: os.environ[k] for k in ('HOME','PATH','DOCKER_CONFIG','DOCKER_CONTEXT') if k in os.environ}
        for name in ('POSTGRES_PASSWORD','CATALOG_DB_PASSWORD','BOOKING_DB_PASSWORD','PAYMENT_DB_PASSWORD',
                     'IDENTITY_DB_PASSWORD','ADMIN_PASSWORD','REDIS_PASSWORD','INTERNAL_API_KEY',
                     'ORDER_TOKEN_KEY','TICKET_TOKEN_KEY'):
            env[name] = secrets.token_hex(24)
        env.update(DOMAIN='qa.invalid', APP_ENV='production', COOKIE_SECURE='true', IMAGE_TAG='test',
                   IMAGE_PREFIX='qa.invalid/banya', PUBLIC_URL='https://qa.invalid', ALLOWED_ORIGIN='https://qa.invalid',
                   BACKUP_DIR='/backups', DEPLOY_UID='1000', DEPLOY_GID='1000')
        args = ['docker','compose','--env-file','/dev/null','-f','docker-compose.yml','-f','compose.production.yaml']
        for target in ('production', 'staging'):
            staging = target == 'staging'
            if staging:
                args.extend(['-f','compose.staging.yaml'])
            result = subprocess.run(args + ['config','--format','json'], cwd=Path(__file__).resolve().parents[1],
                                    env=env, capture_output=True, check=True)
            services = json.loads(result.stdout)['services']
            for name in ('identity', 'payment'):
                config = services[name]['environment']
                self.assertEqual(config['APP_ENV'], 'production')
                self.assertEqual(config['BANYA_DEPLOYMENT'], target)
                self.assertFalse(bool(config.get('VISITOR_TEST_INBOX')))
            self.assertEqual(services['payment']['restart'], 'unless-stopped' if staging else 'no')
            self.assertFalse(bool(services['migrate-identity']['environment'].get('ADMIN_PASSWORD')))
            admin = services['identity']['environment']
            self.assertEqual(bool(admin.get('ADMIN_USERNAME')), staging)
            self.assertEqual(bool(admin.get('ADMIN_PASSWORD')), staging)
            for service in ('catalog', 'booking'):
                mode = services['migrate-'+service]['environment']['MIGRATION_DATA']
                self.assertEqual(mode, 'demo' if staging else 'clean')
