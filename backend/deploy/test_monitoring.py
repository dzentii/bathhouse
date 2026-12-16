"""Check monitoring thresholds and failure handling without a running stack."""
import contextlib
import io
import json
import subprocess
import unittest
from unittest.mock import patch

from monitoring import check


class MonitoringTest(unittest.TestCase):
    def test_thresholds(self):
        alarms = {name: alarm for name, _, _, alarm in check.checks(90)}
        disk = alarms['disk.kafka']
        self.assertFalse(disk({'used_percent': 89}))
        self.assertTrue(disk({'used_percent': 90}))
        self.assertTrue(alarms['service.booking']({'state': 'missing'}))
        self.assertTrue(alarms['service.kafka'](
            {'state': 'running', 'health': 'healthy', 'oom': False, 'zombies': 2}))
        self.assertFalse(alarms['outbox.booking']({'oldest_seconds': 120}))
        self.assertTrue(alarms['outbox.booking']({'oldest_seconds': 121}))
        self.assertTrue(alarms['notifications']({'exhausted': 1}))
        self.assertFalse(alarms['redis']({'used_memory': 100, 'maxmemory': 0}))
        self.assertTrue(alarms['redis']({'used_memory': 100, 'maxmemory': 100}))

    def test_partial_failure_does_not_disclose_command_output(self):
        output = io.StringIO()

        def unavailable():
            raise subprocess.CalledProcessError(1, ['private-marker'], stderr='private-marker')

        probes = [('failed', unavailable, (), bool), ('alive', lambda: 5, (), bool)]
        with patch.object(check, 'checks', return_value=probes), patch('sys.argv', ['check']), \
                contextlib.redirect_stdout(output):
            self.assertEqual(check.main(), 2)
        self.assertEqual(json.loads(output.getvalue()), {
            'metrics': {'alive': 5}, 'unavailable': ['failed'], 'alerts': ['alive']})

    def test_volume_formats(self):
        for row in ('/dev/a 1000 800 200 80% /data', '/long/device\n  1000 800 200 80% /data'):
            with patch.object(check, 'inside', return_value=row):
                self.assertEqual(check.volume('redis', '/data'),
                                 {'available_bytes': 204800, 'used_percent': 80})
