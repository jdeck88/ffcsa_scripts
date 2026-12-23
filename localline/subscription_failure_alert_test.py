import json
import os
from pathlib import Path
import shlex
import shutil
import smtplib
import subprocess
import tempfile
import unittest
from unittest.mock import MagicMock

from subscription_failure_alert import durable_json, deliver, flush_pending, mail_config, make_event, make_message


class AlertTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='subscription-alert-')
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.env = self.root / '.env'
        self.env.write_text('MAIL_USER=sender@example.test\nMAIL_ACCESS="test app password"\n')

    def test_reads_mail_credentials_without_node_dependencies(self):
        config = mail_config(self.env, environ={})
        self.assertEqual(config['MAIL_USER'], 'sender@example.test')
        self.assertEqual(config['MAIL_ACCESS'], 'test app password')
        self.assertEqual(mail_config(self.env, environ={'MAIL_USER': 'override@example.test'})['MAIL_USER'], 'override@example.test')

    def test_warning_and_test_messages_use_the_requested_recipient(self):
        warning = make_message(make_event(124, 'processing'), 'sender@example.test')
        self.assertEqual(warning['To'], 'jdeck88@gmail.com')
        self.assertIn('WARNING', warning['Subject'])
        self.assertIn('Exit code: 124', warning.get_content())
        test = make_message(make_event(test=True), 'sender@example.test')
        self.assertIn('TEST', test['Subject'])
        self.assertIn('No production failure was triggered', test.get_content())

    def test_smtp_delivery_retries_without_exposing_credentials(self):
        factory = MagicMock()
        factory.return_value.__enter__.return_value.send_message.side_effect = smtplib.SMTPException('test app password')
        with self.assertRaisesRegex(RuntimeError, 'queued for retry') as caught:
            deliver(make_event(), mail_config(self.env, environ={}), smtp_factory=factory, sleep=lambda _: None)
        self.assertEqual(factory.call_count, 3)
        self.assertNotIn('test app password', str(caught.exception))

    def test_sent_alert_is_logged_and_removed_from_the_outbox(self):
        pending = self.root / 'subscription_failure_alerts'
        pending.mkdir()
        event = make_event()
        file = pending / 'event.json'
        durable_json(file, event)
        sent = []
        self.assertEqual(flush_pending(self.root, self.env, send=lambda e, _: sent.append(e)), 1)
        self.assertFalse(file.exists())
        self.assertEqual(sent[0]['message_id'], event['message_id'])
        log = json.loads((self.root / 'subscription_failure_alerts.jsonl').read_text())
        self.assertEqual(log['status'], 'SENT')

    def test_failed_alert_stays_queued_for_the_next_scheduled_run(self):
        pending = self.root / 'subscription_failure_alerts'
        pending.mkdir()
        file = pending / 'event.json'
        durable_json(file, make_event())
        def fail(*_):
            raise RuntimeError('offline')
        with self.assertRaisesRegex(RuntimeError, 'offline'):
            flush_pending(self.root, self.env, send=fail)
        self.assertTrue(file.exists())
        self.assertEqual(flush_pending(self.root, self.env, send=lambda *_: None), 1)
        self.assertFalse(file.exists())

    def test_empty_outbox_needs_no_credentials_or_network(self):
        self.assertEqual(flush_pending(self.root, self.root / 'missing.env', send=lambda *_: self.fail('must not send')), 0)


class WrapperTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='subscription-wrapper-')
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        (self.root / 'data').mkdir()
        (self.root / 'bin').mkdir()
        (self.root / 'run.sh').write_text((Path(__file__).parent / 'run.sh').read_text())
        (self.root / 'subscriptions.js').write_text('// fake entry point; tests never run production Node\n')
        (self.root / 'subscription_failure_alert.py').write_text(
            "import json,sys\nfrom pathlib import Path\n"
            "with Path('alerts.jsonl').open('a') as f: f.write(json.dumps(sys.argv[1:])+'\\n')\n")
        self.executable('node', '#!/bin/bash\necho "simulated missing luxon" >&2\nexit 1\n')
        self.executable('timeout', '#!/bin/bash\nwhile [[ "$1" == --* ]]; do shift; done\nshift\nexec "$@"\n')
        self.executable('git', '#!/bin/bash\necho "$*" >> git-calls.log\nexit 0\n')

    def executable(self, name, text):
        file = self.root / 'bin' / name
        file.write_text(text)
        file.chmod(0o700)

    def run_wrapper(self):
        env = {**os.environ, 'PATH': str(self.root / 'bin') + os.pathsep + os.environ['PATH']}
        return subprocess.run(['bash', str(self.root / 'run.sh'), 'subscriptions.js'],
                              env=env, capture_output=True, text=True, timeout=15)

    def alerts(self):
        return [json.loads(line) for line in (self.root / 'alerts.jsonl').read_text().splitlines()]

    def test_node_startup_failure_sends_warning_and_preserves_failure_exit(self):
        result = self.run_wrapper()
        self.assertEqual(result.returncode, 1)
        self.assertEqual(self.alerts(), [['--flush'], ['--exit-code', '1', '--stage', 'processing']])
        self.assertFalse((self.root / 'git-calls.log').exists())

    def test_intentional_pause_is_quiet_and_skips_node_and_git(self):
        (self.root / 'data' / 'subscriptions.paused').touch()
        result = self.run_wrapper()
        self.assertEqual(result.returncode, 0)
        self.assertEqual(self.alerts(), [['--flush']])
        self.assertFalse((self.root / 'git-calls.log').exists())
        self.assertNotIn('simulated missing luxon', (self.root / 'data' / 'output.log').read_text())

    def test_timeout_sends_warning(self):
        self.executable('timeout', '#!/bin/bash\nexit 124\n')
        self.assertEqual(self.run_wrapper().returncode, 124)
        self.assertEqual(self.alerts()[-1], ['--exit-code', '124', '--stage', 'processing'])

    def test_missing_script_sends_startup_warning(self):
        (self.root / 'subscriptions.js').unlink()
        self.assertEqual(self.run_wrapper().returncode, 1)
        self.assertEqual(self.alerts()[-1], ['--exit-code', '1', '--stage', 'startup'])

    def test_repository_failure_is_alerted_separately(self):
        self.executable('node', '#!/bin/bash\nexit 0\n')
        self.executable('git', '#!/bin/bash\nexit 128\n')
        self.assertEqual(self.run_wrapper().returncode, 128)
        self.assertEqual(self.alerts()[-1], ['--exit-code', '128', '--stage', 'repository_sync'])

    def test_success_has_no_failure_email_and_uses_wrapper_flag(self):
        self.executable('node', '#!/bin/bash\necho "$FFCSA_FAILURE_ALERT_HANDLED_BY_WRAPPER" > wrapper-flag\nexit 0\n')
        self.assertEqual(self.run_wrapper().returncode, 0)
        self.assertEqual(self.alerts(), [['--flush']])
        self.assertEqual((self.root / 'wrapper-flag').read_text().strip(), '1')

    def test_repository_sync_ignores_private_attempt_journal(self):
        real_git = shutil.which('git')
        self.assertIsNotNone(real_git)

        def git(*args):
            return subprocess.run([real_git, *args], cwd=self.root, capture_output=True,
                                  text=True, check=True).stdout

        git('init', '-q')
        git('config', 'user.name', 'Subscription wrapper test')
        git('config', 'user.email', 'test@example.invalid')
        git('config', 'commit.gpgsign', 'false')
        success = self.root / 'data' / 'order_data_PRODUCTION_success.csv'
        failure = self.root / 'data' / 'order_data_PRODUCTION_fail.csv'
        success.write_text('100,200,member@example.test,22 Dec 2026\n')
        failure.write_text('101,200,unpaid@example.test,22 Dec 2026\n')
        git('add', '--', str(success), str(failure))
        git('commit', '-qm', 'Initial tracked ledgers')
        (self.root / '.gitignore').write_text('data/*\n')
        git('add', '--', '.gitignore')
        git('commit', '-qm', 'Ignore private runtime data')
        success.write_text(success.read_text() + '102,200,paid@example.test,23 Dec 2026\n')
        failure.write_text(failure.read_text() + '103,200,unpaid2@example.test,23 Dec 2026\n')
        journal = self.root / 'data' / 'order_data_PRODUCTION_credit_attempts.jsonl'
        journal.write_text('{"order":"102","state":"LEDGERED"}\n')
        private_csv = self.root / 'data' / 'order_data_private.csv'
        private_csv.write_text('private local data\n')
        self.executable('node', '#!/bin/bash\nexit 0\n')
        # Use real Git for staging/commit, with network operations stubbed out.
        self.executable('git', '#!/bin/bash\n'
                        'if [[ "$1" == "pull" || "$1" == "push" ]]; then exit 0; fi\n'
                        f'exec {shlex.quote(real_git)} "$@"\n')
        result = self.run_wrapper()
        self.assertEqual(result.returncode, 0, (self.root / 'data' / 'output.log').read_text())
        self.assertEqual(self.alerts(), [['--flush']])
        changed = git('diff-tree', '--no-commit-id', '--name-only', '-r', 'HEAD').splitlines()
        self.assertEqual(sorted(changed), ['data/order_data_PRODUCTION_fail.csv',
                                          'data/order_data_PRODUCTION_success.csv'])
        self.assertEqual(git('ls-files', '--', str(journal), str(private_csv)), '')
        self.assertEqual(journal.read_text(), '{"order":"102","state":"LEDGERED"}\n')
        head = git('rev-parse', 'HEAD')
        self.assertEqual(self.run_wrapper().returncode, 0)
        self.assertEqual(git('rev-parse', 'HEAD'), head)
        self.assertEqual(self.alerts(), [['--flush'], ['--flush']])


if __name__ == '__main__':
    unittest.main()
