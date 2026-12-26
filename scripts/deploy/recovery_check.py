"""Check a restored ClickSec, one pass or fail for each thing that has to work.

The result holds only names, counts, differences and times, so it can be shared.
"""
import argparse
from datetime import datetime, timezone
import getpass
import hashlib
import json
import os
from pathlib import Path
import sys
import time
import uuid

import recovery_database
import recovery_events
from recovery_manifest import read_json
from recovery_new_host import STATE, NewHost

SCRIPT = Path(__file__).with_name('recovery_check.js').read_text()
# These change by themselves when ClickSec runs, so they say nothing about a restore.
VOLATILE = {'updatedAt', 'state', 'executionErrors', 'lastSeen'}
GROUPS_IN_API = {'users': ['members'], 'team settings': ['team'],
                 'sources': ['sources', 'connections'], 'saved searches': ['saved searches'],
                 'dashboards': ['dashboards'], 'detections': ['detections'], 'cases': ['cases'],
                 'encrypted secrets': ['pipeline secrets']}


class Checker:
    def __init__(self, host, email, password):
        self.host, self.email, self.password = host, email, password
        host.find_ids()
        self.state = {'services': {item['Config']['Labels']['com.docker.compose.service']:
                                   {'environment': item['Config']['Env'], 'started': item['State']['StartedAt']}
                                   for item in host.containers()}}

    def ask(self, action, **values):
        request = {'action': action, 'email': self.email, 'password': self.password, **values}
        output = self.host.execute('app', ['node', '-e', SCRIPT], stdin=json.dumps(request).encode())
        return json.loads(output.decode().strip().splitlines()[-1])

    def value(self, action, **values):
        answer = self.ask(action, **values)
        if not answer['signedIn']:
            raise RuntimeError('the account could not sign in')
        return answer['value']

    def environment(self, service):
        return self.host.service_environment(self.state, service)


def steady(value):
    """Leave out the fields that change by themselves, also inside other records."""
    if isinstance(value, dict):
        return {name: steady(item) for name, item in value.items() if name not in VOLATILE}
    return [steady(item) for item in value] if isinstance(value, list) else value


def fingerprint(content):
    """Hash each field, so that a difference can be named without showing a value."""
    result = {}
    for kind, rows in content.items():
        result[kind] = {}
        for row in rows:
            key = str(row.get('_id') or row.get('id'))
            result[kind][key] = {field: hashlib.sha256(json.dumps(value, sort_keys=True).encode())
                                 .hexdigest() for field, value in steady(row).items()}
    return result


def content_differences(before, after, kinds):
    lines = []
    for kind in kinds:
        old, new = before.get(kind, {}), after.get(kind, {})
        for key in sorted(set(old) | set(new)):
            if key not in new or key not in old:
                lines.append(kind + ' ' + key + (' is missing' if key not in new else ' is extra'))
            else:
                fields = sorted(name for name in set(old[key]) | set(new[key])
                                if old[key].get(name) != new[key].get(name))
                if fields:
                    lines.append(kind + ' ' + key + ' differs in ' + ', '.join(fields))
    return lines


def parse_time(value):
    # Docker gives nanoseconds, which Python cannot read.
    head, _, rest = value.rstrip('Z').partition('.')
    return datetime.fromisoformat(head + '.' + (rest + '000000')[:6]).replace(tzinfo=timezone.utc)


def wait_for(attempt, seconds):
    deadline = time.monotonic() + seconds
    while True:
        value = attempt()
        if value or time.monotonic() > deadline:
            return value
        time.sleep(3)


class Report:
    def __init__(self):
        self.checks = []

    def run(self, name, check):
        since = time.monotonic()
        try:
            passed, detail, differences = check()
        except (RuntimeError, ValueError, KeyError) as error:
            passed, detail, differences = False, str(error) or type(error).__name__, []
        self.checks.append({'check': name, 'result': 'pass' if passed else 'FAIL', 'detail': detail,
                            'differences': differences, 'seconds': round(time.monotonic() - since, 1)})
        print(('PASS  ' if passed else 'FAIL  ') + name + ': ' + detail, flush=True)
        for line in differences:
            print('      ' + line, flush=True)


def compare(checker, install, original):
    host, report = checker.host, Report()
    found = install.get('differences')
    contents = read_json(host.target / 'original-contents.json')
    now = fingerprint(checker.value('content')) if checker.ask('signIn')['signedIn'] else None

    def same(group):
        """The stored records were compared before the app started; now ask the app too."""
        def check():
            if found is None:
                return False, 'the backup has no record of the original contents', []
            tables = recovery_database.GROUPS[group]
            lines = [line for line in found['database'] if line.split(' ')[0] in tables]
            rows = sum(contents['database'].get(table, {}).get('rows', 0) for table in tables)
            detail = str(rows) + ' stored records, every one identical' if not lines else 'different'
            if original is not None:
                if now is None:
                    return False, 'the account could not sign in', lines
                asked = content_differences(original['content'], now, GROUPS_IN_API[group])
                count = sum(len(original['content'].get(kind, {})) for kind in GROUPS_IN_API[group])
                lines += asked
                detail += '; ' + str(count) + ' read through ClickSec, ' + str(len(asked)) + ' different'
            return not lines, detail, lines
        return check

    def sign_in():
        passed, detail, lines = same('users')()
        signed_in = checker.ask('signIn')['signedIn']
        return (passed and signed_in, detail + '; signing in with the original password '
                + ('worked' if signed_in else 'FAILED'), lines)

    report.run('users sign in with the same password', sign_in)
    for group in ('team settings', 'sources', 'saved searches', 'dashboards', 'detections', 'cases'):
        report.run(group, same(group))

    def secrets():
        passed, detail, lines = same('encrypted secrets')()
        stored = recovery_database.stored_secrets(host.execute_beside, checker.environment('app'))
        readable = checker.ask('decrypt', secrets=stored)['readable']
        return (passed and readable == len(stored),
                detail + '; ' + str(readable) + ' of ' + str(len(stored)) + ' can be decrypted', lines)

    report.run('encrypted secrets can be read', secrets)

    def everything_else():
        if found is None:
            return False, 'the backup has no record of the original contents', []
        return (not found['database'], str(len(contents['database']))
                + ' database tables compared', found['database'])

    report.run('all other stored records', everything_else)

    def events():
        if found is None:
            return False, 'the backup has no record of the original contents', []
        tables = [item for item in contents['events'].values() if 'rows' in item]
        return (not found['events'], str(sum(item['rows'] for item in tables)) + ' rows in '
                + str(len(tables)) + (' parts' if any(name.startswith('store/') for name in contents['events'])
                                      else ' tables') + ' compared by count and hash', found['events'])

    report.run('events', events)

    def collectors():
        own = {name: checker.environment(name).get('OPAMP_AGENT_INSTANCE_ID')
               for name in checker.state['services']}
        own = {name: uid.replace('-', '') for name, uid in own.items() if uid}
        if not own:
            return False, 'this install has no enrolled collector of its own', []
        started = parse_time(checker.state['services']['app']['started'])

        def attempt():
            answer = checker.value('collectors')
            seen = {agent['instanceUid'].replace('-', '') for agent in answer['agents']
                    if agent['lastSeen'] and parse_time(agent['lastSeen']) > started}
            return answer if set(own.values()) <= seen else None
        answer = wait_for(attempt, 180)
        if answer is None:
            return False, 'a collector did not reconnect within 3 minutes', []
        lines = []
        if len(answer['agents']) != contents['database'].get('agents', {}).get('rows'):
            lines.append('the number of collector records changed')
        # Fewer is normal: tokens are deleted when they expire.
        if len(answer['tokens']) > contents['database'].get('enrollmenttokens', {}).get('rows', 0):
            lines.append('there are more enrolment tokens than before')
        return (not lines, str(len(own)) + ' reconnected under their old identity, with no new '
                'collector record or enrolment token', lines)

    report.run('collectors reconnect without enrolling again', collectors)

    def new_logs():
        body = 'restore check ' + uuid.uuid4().hex
        gateway = checker.environment('otel-collector')
        status = checker.value('sendLog', intake='http://otel-collector:4318', body=body)['status']
        if status != 200:
            return False, 'the intake answered ' + str(status), []
        table = gateway.get('HYPERDX_OTEL_EXPORTER_CLICKHOUSE_DATABASE', 'default')
        sql = ('SELECT count() FROM ' + recovery_events.quote(table)
               + ".otel_logs WHERE ServiceName = 'restore-check' AND Body = '" + body + "'")
        rows = wait_for(lambda: int(recovery_events.query(host.execute, sql)), 90)
        return rows == 1, str(rows) + ' of 1 new log arrived', []

    report.run('new logs arrive', new_logs)

    def schedule():
        since = parse_time(checker.state['services']['app']['started'])

        def attempt():
            answer = checker.value('executions')
            answer['new'] = [row for row in answer['executions']
                             if row['status'] == 'completed' and parse_time(row['createdAt']) > since]
            return answer if answer['new'] or not answer['enabled'] else None
        answer = wait_for(attempt, 300)
        if not answer or not answer['new']:
            return False, 'no enabled detection finished a scheduled run within 5 minutes', []
        return True, (str(len(answer['new'])) + ' scheduled runs completed since the restore, '
                      'by ' + str(len({row['detection'] for row in answer['new']})) + ' of '
                      + str(answer['enabled']) + ' enabled detections'), []

    report.run('a scheduled detection runs', schedule)

    if install['isolated']:
        def closed():
            networks = {name for item in host.containers() for name in item['NetworkSettings']['Networks']}
            inside = all(json.loads(host.docker(['network', 'inspect', name]))[0]['Internal']
                         for name in networks)
            ports = any(item['HostConfig']['PortBindings'] for item in host.containers())
            return inside and not ports, 'no published ports; ' + str(len(networks)) + ' internal networks', []
        report.run('nothing can leave this copy', closed)
    return report.checks


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest='operation', required=True)
    record = commands.add_parser('record', help='optional: note what the original shows, before the backup')
    record.add_argument('file', type=Path)
    check = commands.add_parser('compare', help='check a restored install')
    check.add_argument('folder', type=Path, help='the folder given to --new-host')
    check.add_argument('--original', type=Path, help='the file made by record')
    check.add_argument('--result', type=Path, help='also write the result as JSON')
    args = parser.parse_args()
    project = os.environ.get('CLICKSEC_PROJECT', 'clicksec')
    install = None
    if args.operation == 'compare':
        install = read_json(args.folder / STATE)
        if install['state'] != 'complete':
            raise ValueError('this restore is not complete')
        project = install['project']
    email = os.environ.get('CLICKSEC_CHECK_EMAIL') or input('Email of a ClickSec account: ')
    password = os.environ.get('CLICKSEC_CHECK_PASSWORD') or getpass.getpass('Its password: ')
    checker = Checker(NewHost(project, args.folder.resolve() if install else Path('.')), email, password)
    if not install:
        args.file.write_text(json.dumps({'version': 1, 'content': fingerprint(checker.value('content'))}))
        print('recorded')
        return 0
    original = read_json(args.original) if args.original else None
    checks = compare(checker, install, original)
    failed = sum(item['result'] != 'pass' for item in checks)
    if args.result:
        args.result.write_text(json.dumps({'project': project, 'restoreSeconds': install['seconds'],
                                           'checks': checks}, indent=2) + '\n')
    print(str(len(checks) - failed) + ' of ' + str(len(checks)) + ' checks passed')
    return 1 if failed else 0


if __name__ == '__main__':
    try:
        sys.exit(main())
    except (ValueError, RuntimeError, OSError, KeyError) as error:
        print('FAILED: ' + str(error), file=sys.stderr)
        sys.exit(1)
