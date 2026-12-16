"""Release rollback must never migrate or replace live data."""
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock, patch

import rollback


class RollbackTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        space = patch.object(rollback.shutil, 'disk_usage')
        space.start().return_value.free = 10 * 1024**3
        self.addCleanup(space.stop)
        self.source = self.release('current', 'a')
        self.target = self.release('previous', 'b')

    def release(self, name, revision):
        path = self.root / 'releases' / (revision * 40)
        path.mkdir(parents=True)
        rollback.link(self.root, name, path)
        release = rollback.Release(path)
        state = {'images': {'booking': revision}, 'schema': {db: {'version': 31, 'digest': 'same'} for db in rollback.DATABASES}}
        release.proof.write_text(json.dumps(state))
        release.snapshot = Mock(return_value=state)
        release.run = Mock(return_value='31')
        release.check_running = Mock()
        release.start = Mock()
        return release

    def apply(self):
        rollback.switch(self.source, self.target, True)

    def test_check_is_read_only(self):
        rollback.switch(self.source, self.target, False)
        self.assertTrue(all('psql' in call.args for call in self.source.run.call_args_list))
        self.target.start.assert_not_called()

    def test_no_proof_or_changed_local_image(self):
        self.target.snapshot.return_value['images']['booking'] = 'changed'
        with self.assertRaises(rollback.Blocked):
            self.apply()
        self.target.proof.unlink()
        with self.assertRaises(rollback.Blocked):
            self.apply()
        self.source.run.assert_not_called()

    def test_same_version_different_migrations(self):
        self.target.snapshot.return_value['schema']['booking']['digest'] = 'different'
        self.target.proof.write_text(json.dumps(self.target.snapshot.return_value))
        with self.assertRaisesRegex(rollback.Blocked, 'Incompatible'):
            self.apply()
        self.source.run.assert_not_called()

    def test_dirty_schema_prevents_stop(self):
        self.source.run.return_value = ''
        with self.assertRaisesRegex(rollback.Blocked, 'dirty'):
            self.apply()
        self.assertTrue(all('psql' in call.args for call in self.source.run.call_args_list))

    def test_checkpoint_before_start_no_downgrade(self):
        def starting():
            self.assertTrue(any('backup' in call.args for call in self.source.run.call_args_list))
        self.target.start.side_effect = starting
        self.apply()
        self.assertEqual((self.root / 'current').resolve(), self.target.path)
        self.assertEqual((self.root / 'previous').resolve(), self.source.path)
        for call in self.source.run.call_args_list:
            self.assertFalse(any(arg.startswith('migrate-') or arg == 'down' for arg in call.args))

    def test_failed_smoke_recovers_source(self):
        self.target.start.side_effect = rollback.Blocked('unhealthy')
        with self.assertRaisesRegex(rollback.Blocked, 'Original release restored'):
            self.apply()
        self.source.start.assert_called_once()
        self.assertEqual((self.root / 'current').resolve(), self.source.path)

    def test_failed_recovery_stops_public_traffic(self):
        self.target.start.side_effect = rollback.Blocked('unhealthy')
        self.source.start.side_effect = rollback.Blocked('unhealthy')
        with self.assertRaisesRegex(rollback.Blocked, 'Recovery failed'):
            self.apply()
        self.assertIn('stop', self.source.run.call_args.args)
