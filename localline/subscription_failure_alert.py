#!/usr/bin/env python3
"""Subscription failure alerts using only the Python standard library."""

import argparse
import datetime as dt
from email.message import EmailMessage
from email.utils import make_msgid
import json
import os
from pathlib import Path
import re
import shlex
import smtplib
import socket
import ssl
import sys
import time
import uuid


ROOT = Path(__file__).resolve().parent
RECIPIENT = 'jdeck88@gmail.com'


def mail_config(env_file, environ=None):
    config = dict(os.environ if environ is None else environ)
    for line in Path(env_file).read_text().splitlines():
        match = re.match(r'^\s*(?:export\s+)?(MAIL_USER|MAIL_ACCESS)\s*=\s*(.*)$', line)
        if match and match[1] not in config:
            config[match[1]] = ' '.join(shlex.split(match[2], comments=True))
    if not config.get('MAIL_USER') or not config.get('MAIL_ACCESS'):
        raise ValueError('MAIL_USER and MAIL_ACCESS are required for failure alerts')
    return config


def make_event(exit_code=1, stage='processing', test=False):
    return {'id': str(uuid.uuid4()), 'created_at': dt.datetime.now(dt.timezone.utc).isoformat(),
            'script': 'subscriptions.js', 'stage': stage, 'exit_code': int(exit_code),
            'host': socket.gethostname(), 'test': bool(test), 'recipient': RECIPIENT,
            'message_id': make_msgid()}


def make_message(event, sender):
    message = EmailMessage()
    message['From'] = sender
    message['To'] = RECIPIENT
    message['Message-ID'] = event['message_id']
    message['Subject'] = ('[FFCSA TEST] Subscription failure alerts configured' if event['test'] else
                          f"[FFCSA WARNING] Subscription job failed ({event['stage']})")
    if event['test']:
        intro = ('This is a test of the subscription failure alert. No production failure was triggered, '
                 'and no customer credit was changed by this test.')
    else:
        intro = 'A subscription job step failed. Please inspect the run log and credit attempt journal.'
    message.set_content(
        f"{intro}\n\nScript: {event['script']}\nStage: {event['stage']}\n"
        f"Exit code: {event['exit_code']}\nTime (UTC): {event['created_at']}\nHost: {event['host']}\n\n"
        f"Run log: {ROOT / 'data' / 'output.log'}\n"
        f"Attempt journal: {ROOT / 'data' / 'order_data_PRODUCTION_credit_attempts.jsonl'}\n\n"
        'Alerts cover startup errors, processing errors, a 30-minute processing timeout, and repository sync errors. '
        'Intentional pauses do not trigger warnings. Credits may have been applied before a failure; '
        'reconcile the attempt journal before retrying.\n'
    )
    return message


def deliver(event, config, smtp_factory=smtplib.SMTP_SSL, sleep=time.sleep):
    message = make_message(event, config['MAIL_USER'])
    for attempt in range(3):
        try:
            with smtp_factory('smtp.gmail.com', 465, timeout=20, context=ssl.create_default_context()) as client:
                client.login(config['MAIL_USER'], config['MAIL_ACCESS'])
                refused = client.send_message(message)
                if refused:
                    raise smtplib.SMTPRecipientsRefused(refused)
            return
        except (OSError, smtplib.SMTPException) as error:
            if attempt == 2:
                raise RuntimeError(f'Alert delivery failed ({type(error).__name__}); queued for retry') from None
            sleep((2, 5)[attempt])


def durable_json(file, data, append=False):
    with Path(file).open('a' if append else 'x', encoding='utf8') as stream:
        os.chmod(file, 0o600)
        stream.write(json.dumps(data) + '\n')
        stream.flush()
        os.fsync(stream.fileno())


def flush_pending(data_dir, env_file, send=deliver):
    pending = Path(data_dir) / 'subscription_failure_alerts'
    pending.mkdir(parents=True, exist_ok=True, mode=0o700)
    files = sorted(pending.glob('*.json'))
    if not files:
        return 0
    config = mail_config(env_file)
    for file in files:
        event = json.loads(file.read_text())
        # Never allow queued metadata to redirect alerts to a different recipient.
        if event.get('recipient') != RECIPIENT:
            raise ValueError('Unexpected recipient in queued failure alert')
        send(event, config)
        durable_json(Path(data_dir) / 'subscription_failure_alerts.jsonl',
                     {**event, 'sent_at': dt.datetime.now(dt.timezone.utc).isoformat(), 'status': 'SENT'}, append=True)
        file.unlink()
        print(f"Subscription {'test' if event['test'] else 'failure'} alert sent to {RECIPIENT}; message {event['message_id']}")
    return len(files)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--exit-code', type=int, default=1)
    parser.add_argument('--stage', choices=['startup', 'processing', 'repository_sync'], default='processing')
    parser.add_argument('--test', action='store_true')
    parser.add_argument('--flush', action='store_true')
    args = parser.parse_args(argv)
    data_dir = ROOT / 'data'
    pending = data_dir / 'subscription_failure_alerts'
    pending.mkdir(parents=True, exist_ok=True, mode=0o700)
    if not args.flush:
        event = make_event(args.exit_code, args.stage, args.test)
        durable_json(pending / f"{event['id']}.json", event)
    return flush_pending(data_dir, ROOT / '.env')


if __name__ == '__main__':
    try:
        main()
    except Exception as error:
        # SMTP exceptions can include account details; report only safe summaries.
        print(f'Subscription alert unavailable ({type(error).__name__}); pending alerts remain on disk.', file=sys.stderr)
        sys.exit(1)
