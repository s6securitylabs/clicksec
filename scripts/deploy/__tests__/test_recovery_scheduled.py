"""The nightly copy of a running install: what is decided without Docker."""
import contextlib
import fcntl
import io
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

DEPLOY = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(DEPLOY))

import recovery
import recovery_copy
import recovery_new_host
import recovery_queue
import recovery_running as running
import recovery_scheduled as scheduled
from recovery_docker import Deployment
from recovery_manifest import validate_running
from recovery_status import BackupStatus

KEY = 'age1' + 'q' * 58


def settings(**changes):
    return running.Settings({'CLICKSEC_BACKUP_TO': 'backup@backups.example.com',
                             'CLICKSEC_BACKUP_PUBLIC_KEY': KEY, **changes})


class SettingsTests(unittest.TestCase):
    def test_defaults(self):
        value = settings()
        self.assertEqual((value.min_free, value.max_extra), (10 * running.GB, 5 * running.GB))
        self.assertEqual(settings().max_speed, 10 * 2**20)
        self.assertEqual(settings(CLICKSEC_BACKUP_MAX_MB_PER_SECOND='0.5').max_speed, 2**19)

    def test_wrong_values_are_refused(self):
        for name, value in {
                'CLICKSEC_BACKUP_TO': '-oProxyCommand=x', 'CLICKSEC_BACKUP_PUBLIC_KEY': 'AGE-SECRET-KEY-1X',
                'CLICKSEC_BACKUP_MIN_FREE_GB': '0', 'CLICKSEC_BACKUP_MAX_EXTRA_GB': 'much'}.items():
            with self.subTest(name), self.assertRaisesRegex(ValueError, name):
                settings(**{name: value})

    def test_names_of_pieces_stay_the_same_between_nights(self):
        with tempfile.TemporaryDirectory() as folder:
            first = settings(CLICKSEC_BACKUP_STATE=folder).salt()
            self.assertEqual(settings(CLICKSEC_BACKUP_STATE=folder).salt(), first)
            # A changed key sends everything again, so that no copy needs two private keys.
            other = KEY.replace('qq', 'pp')
            both = settings(CLICKSEC_BACKUP_STATE=folder, CLICKSEC_BACKUP_PUBLIC_KEY=KEY + ' ' + other).salt()
            turned = settings(CLICKSEC_BACKUP_STATE=folder, CLICKSEC_BACKUP_PUBLIC_KEY=other + ' ' + KEY).salt()
            self.assertNotEqual(both, first)
            self.assertEqual(both, turned)
            path = Path(folder) / 'piece-names.key'
            self.assertEqual(path.stat().st_mode & 0o777, 0o600)
            path.write_text('')
            with self.assertRaisesRegex(ValueError, 'damaged'):
                settings(CLICKSEC_BACKUP_STATE=folder).salt()


class StatusTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.folder = Path(folder.name)
        self.status = BackupStatus(self.folder / 'status' / 'backup-status.json')
        self.facts = {'copy': '20260330T040000Z', 'logsCompleteUpTo': None, 'behind': ['otel-collector'],
                      'damagedCopies': [], 'mostExtraBytes': 5, 'sizeBytes': 7, 'notIncluded': ['by-hand']}

    def read(self):
        return json.loads(self.status.path.read_text())

    def run_backup(self, **behaviour):
        with patch.object(scheduled, 'backup_running', **behaviour):
            with contextlib.suppress(running.Stopped, RuntimeError), contextlib.redirect_stderr(io.StringIO()):
                scheduled.run(None, None, self.status)
        return self.read()

    def test_a_good_copy_says_what_it_holds(self):
        value = self.run_backup(return_value=self.facts)
        self.assertEqual((value['state'], value['sizeBytes'], value['behind']), ('ok', 7, ['otel-collector']))
        self.assertIsNone(value['logsCompleteUpTo'])
        self.assertEqual(value['notIncluded'], ['by-hand'])

    def test_a_backup_that_stopped_itself_says_why(self):
        good = self.run_backup(return_value=self.facts)['lastGoodAt']
        value = self.run_backup(side_effect=running.Stopped('disk nearly full', 'only 3 MB'))
        self.assertEqual((value['state'], value['reason'], value['lastGoodAt']), ('failed', 'disk nearly full', good))

    def test_other_errors_are_not_repeated_in_the_status(self):
        value = self.run_backup(side_effect=RuntimeError('secret /path'))
        self.assertNotIn('secret', json.dumps(value))

    def test_a_killed_backup_is_reported_by_the_clean_up(self):
        good = self.run_backup(return_value=self.facts)['lastGoodAt']
        self.status.running()
        later = BackupStatus(self.status.path)
        self.assertTrue(later.was_killed())
        self.assertEqual([self.read()[key] for key in ('state', 'reason', 'lastGoodAt')],
                         ['failed', 'killed', good])
        self.assertFalse(later.was_killed())

    def test_backups_made_by_hand_are_never_touched(self):
        by_hand = self.folder / 'clicksec-20260101T020000000000Z'
        by_hand.mkdir()
        (by_hand / 'manifest.json').write_text('{}')
        with patch.dict(os.environ, {'CLICKSEC_BACKUP_DIRECTORY': str(self.folder)}):
            self.run_backup(return_value=self.facts)
            self.run_backup(side_effect=RuntimeError('x'))
        self.assertEqual((by_hand / 'manifest.json').read_text(), '{}')


def metrics(queue, sent, other=0):
    return recovery_queue.read(
        'otelcol_exporter_queue_size{data_type="logs",exporter="clickhouse"} ' + str(queue) + '\n'
        'otelcol_exporter_queue_size{data_type="traces",exporter="clickhouse"} ' + str(other) + '\n'
        'otelcol_exporter_sent_log_records{exporter="clickhouse"} ' + str(sent) + '\n')


class QueueTests(unittest.TestCase):
    def drain(self, samples, deadline=100):
        self.time = 0

        def sleep(seconds):
            self.time += seconds
        samples = iter(samples)
        return recovery_queue.drain(lambda: next(samples), deadline, lambda: self.time, sleep)

    def test_nothing_waits(self):
        self.assertEqual(self.drain([metrics(0, 10)]), 0)
        self.assertEqual(self.time, 0)

    def test_an_empty_queue_is_enough(self):
        self.assertEqual(self.drain([metrics(4000, 0), metrics(900, 5), metrics(0, 7)]), 0)
        self.assertEqual(self.time, 1)

    def test_a_queue_that_never_empties_passes_when_enough_has_left(self):
        samples = [metrics(4000, 0), metrics(9000, 0), metrics(6000, 30), metrics(8000, 30), metrics(7000, 40)]
        self.assertEqual(self.drain(samples), 0)
        self.assertEqual(self.time, 2 + recovery_queue.LAST_BATCH)

    def test_clickhouse_is_behind(self):
        self.assertEqual(self.drain(iter(lambda: metrics(4e6, 9), None), deadline=30), 4000000)

    def test_a_restarted_collector_is_not_trusted(self):
        with self.assertRaisesRegex(RuntimeError, 'restarted'):
            self.drain([metrics(4000, 50), metrics(4000, 3)])

    def test_real_numbers_are_read(self):
        waiting, sent = metrics('2.295166e+06', 1439)
        self.assertEqual(waiting['clickhouse', 'logs'], 2295166)
        self.assertEqual(sent, {('clickhouse', 'logs'): 1439})


class ChoiceTests(unittest.TestCase):
    def state(self, **services):
        return {'services': {name: {'mounts': [
            {'Type': 'volume', 'Name': volume, 'Destination': path} for volume, path in mounts]}
            for name, mounts in services.items()}}

    def test_queues_are_left_out_and_unknown_volumes_are_copied(self):
        wanted, left_out = running.sort_volumes(self.state(
            app=[('keys', '/var/lib/clicksec/keystore'), ('new', '/something/new')],
            db=[('data', '/data/db'), ('config', '/data/configdb')],
            **{'otel-collector': [('queue', '/var/lib/clicksec/queues/gateway'), ('id', '/etc/otel/supervisor-data')]}))
        self.assertEqual(set(wanted.values()), {'keys', 'new', 'data', 'id'})
        self.assertEqual(set(left_out), {'config', 'queue'})

    def test_an_unknown_service_is_refused(self):
        with self.assertRaisesRegex(ValueError, 'kafka'):
            running.sort_volumes(self.state(kafka=[('k', '/var/lib/kafka/data')]))

    def test_small_days_go_together_and_large_ones_alone(self):
        batches = list(running.in_batches([('a', 1), ('b', 1), ('c', 90), ('d', 1), ('e', 1)], 10))
        self.assertEqual(batches, [['a', 'b'], ['c'], ['d', 'e']])
        self.assertEqual([len(batch) for batch in running.in_batches([(n, 0) for n in range(120)], 10)], [50, 50, 20])


class ListTests(unittest.TestCase):
    def test_a_path_that_leaves_the_folder_is_refused(self):
        piece = 'a' * 64
        manifest = {
            'version': 4, 'configuration_files': {'/x/.env': 'configuration-0'},
            'configuration_data': {'configuration-0': ''}, 'trees': {}, 'left_out': {},
            'deployment': {'project': 'x', 'compose': {}, 'running': [], 'services': {'db': {
                'image': 'sha256:' + 'b' * 64, 'environment': [], 'entrypoint': None, 'command': None,
                'mounts': [{'Type': 'volume', 'Name': name, 'Destination': '/' + name, 'RW': True}
                           for name in ('events', 'data')]}}},
            'events': {'volume': 'events', 'definitions': piece,
                       'parts': {'store/../etc/x_1_1_0': {'piece': piece}}},
            'database': {'volume': 'data', 'pieces': []}}
        with self.assertRaisesRegex(ValueError, 'unsafe path'):
            validate_running(manifest, {piece})
        manifest['events']['parts'] = {}
        with self.assertRaisesRegex(ValueError, 'does not name all'):
            validate_running(manifest, set())
        manifest['trees'] = {'other': {'pieces': []}}
        with self.assertRaisesRegex(ValueError, 'does not cover'):
            validate_running(manifest, {piece})


class WorkerTests(unittest.TestCase):
    def test_docker_keeps_no_log_of_what_a_worker_prints(self):
        """Docker's log would put a second copy of everything on the server's disk."""
        deployment = SimpleNamespace(project='x', helper='helper')
        with patch.object(running.subprocess, 'Popen') as start:
            running.Worker(deployment, running.Alarm(), 'script', {})
        self.assertEqual(start.call_args.args[0][:4], ['docker', 'run', '--log-driver', 'none'])


class ContainerLogTests(unittest.TestCase):
    """What a container prints here can be the data or a key, so Docker may not keep it."""

    def test_no_script_and_no_example_in_the_guide_forgets_it(self):
        guide = DEPLOY.parents[1] / 'docs' / 'clicksec' / 'recovery-operations.md'
        found = 0
        for path in (*DEPLOY.glob('recovery*.py'), guide):
            text = path.read_text().replace('\\\n', ' ')
            for start in re.finditer(r"docker(?: |', ')(?:run|create)\b(.*)", text):
                found += 1
                self.assertRegex(start[1], r'NO_LOG|--log-driver none', path.name)
        self.assertGreaterEqual(found, 3)


class PrivateKeyTests(unittest.TestCase):
    """How prove and restore take the private key. The key here is made up."""
    SECRET = 'AGE-SECRET-KEY-1' + 'Q' * 58
    FILE = '# created: 2026-01-31\n# public key: ' + KEY + '\n' + SECRET + '\n'
    PROGRAMS = (('clicksec-prove-backup.sh',), ('clicksec-restore.sh', '--new-host', 'new'))

    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.folder = Path(folder.name)
        self.file = self.folder / 'private'
        self.file.write_text(self.FILE)
        self.file.chmod(0o600)

    def pipe(self, text):
        reader, writer = os.pipe()
        self.addCleanup(os.close, reader)
        os.write(writer, text.encode())
        os.close(writer)
        return reader

    def sealed(self, text, at=0):
        """A sealed file in memory with mode 777, as a secret store gives it to a command."""
        number = os.memfd_create('key', os.MFD_CLOEXEC | os.MFD_ALLOW_SEALING)
        self.addCleanup(os.close, number)
        os.write(number, text.encode())
        os.lseek(number, at, os.SEEK_SET)
        fcntl.fcntl(number, 1033, 0xf)  # F_ADD_SEALS: no other seals, no change of size, no writing.
        self.assertEqual(os.fstat(number).st_mode & 0o777, 0o777)
        return number

    def refused(self, given, why):
        with self.assertRaisesRegex(ValueError, why) as caught:
            recovery_copy.read_key(given)
        self.assertNotIn('QQQ', str(caught.exception))

    def test_a_private_file_or_an_open_descriptor_is_read(self):
        for given in (self.file, '/dev/fd/%d' % self.pipe(self.FILE), '/proc/self/fd/%d' % self.pipe(self.FILE)):
            self.assertEqual(recovery_copy.read_key(given), self.SECRET + '\n')

    def test_a_sealed_file_in_memory_is_read(self):
        for at in (0, len(self.FILE)):
            self.assertEqual(recovery_copy.read_key('/dev/fd/%d' % self.sealed(self.FILE, at)), self.SECRET + '\n')

    def test_a_named_file_on_standard_input_must_be_private_too(self):
        self.file.chmod(0o644)
        for program in self.PROGRAMS:
            with self.file.open() as opened:
                result = subprocess.run([DEPLOY / program[0], self.folder, '--key', '-', *program[1:]],
                                        cwd=self.folder, stdin=opened, text=True, stdout=subprocess.PIPE,
                                        stderr=subprocess.STDOUT, timeout=30)
            self.assertEqual(result.returncode, 1)
            self.assertIn('others can read', result.stdout)
            self.assertNotIn('QQQ', result.stdout)

    def test_a_file_can_hold_an_old_and_a_new_key(self):
        other = self.SECRET.replace('QQ', 'PP')
        self.file.write_text(self.FILE + other)
        self.assertEqual(recovery_copy.read_key(self.file), self.SECRET + '\n' + other + '\n')

    def test_a_sender_that_never_closes_the_input_does_not_block_it(self):
        reader, writer = os.pipe()
        self.addCleanup(os.close, reader)
        self.addCleanup(os.close, writer)
        os.write(writer, self.FILE.encode())
        self.assertEqual(recovery_copy.read_key('/dev/fd/%d' % reader), self.SECRET + '\n')

    def test_it_says_that_it_waits_for_the_rest(self):
        reader, writer = os.pipe()
        self.addCleanup(os.close, reader)
        os.write(writer, self.SECRET.encode())  # Without the end of the line.
        timer = recovery_copy.threading.Timer
        with patch.object(recovery_copy.threading, 'Timer', lambda _seconds, *rest: timer(0.05, *rest)), \
                patch.object(recovery_copy, 'log', side_effect=lambda _text: os.close(writer)) as said:
            self.assertEqual(recovery_copy.read_key('/dev/fd/%d' % reader), self.SECRET + '\n')
        said.assert_called_once()
        self.assertNotIn('QQQ', said.call_args.args[0])

    def test_a_file_that_others_can_read_is_refused(self):
        for mode in (0o640, 0o604, 0o620):
            self.file.chmod(mode)
            self.refused(self.file, 'others can read')
            with self.file.open() as opened:
                self.refused('/dev/fd/%d' % opened.fileno(), 'others can read')

    def test_the_key_as_an_argument_is_refused(self):
        self.refused(self.SECRET, 'Make a new key')
        self.refused(self.SECRET.lower(), 'Make a new key')

    def test_anything_else_is_refused_without_repeating_it(self):
        self.refused(self.folder / 'missing', 'could not be read')
        self.refused('/dev/fd/987', 'could not be read')
        for text in ('', KEY, self.SECRET + 'QQQ', self.SECRET + ' QQQ', 'password: QQQ\n' + self.SECRET):
            self.refused('/dev/fd/%d' % self.pipe(text), 'not a private key')

    def test_a_key_typed_in_a_terminal_is_refused(self):
        main, terminal = os.openpty()
        self.addCleanup(os.close, main)
        self.addCleanup(os.close, terminal)
        self.refused('/dev/fd/%d' % terminal, 'would be shown')

    def test_both_programs_take_it_and_only_the_helper_gets_it(self):
        """A stand-in for Docker notes what each call was given, as an argument, a setting or input."""
        store = self.folder / 'store'
        (store / 'copies').mkdir(parents=True)
        (store / 'pieces').mkdir()
        (store / 'copies' / '20260131T020000Z.json').write_text(json.dumps({'about': 'c2VhbGVk', 'pieces': []}))
        docker = self.folder / 'docker'
        docker.write_text("""#!/bin/sh
{ echo "$@"; env; } >> "$NOTES/seen"
case "$1 $2" in
  'image ls') echo image ;;
  'image inspect') echo '[{"Id": "image"}]' ;;
  *) case "$*" in *recovery_pieces*) head -1 >> "$NOTES/input"; echo 'no luck' >&2; exit 1 ;; esac ;;
esac
""")
        docker.chmod(0o755)
        for program in self.PROGRAMS:
            for given, options in (('-', {'input': self.FILE}), ('-', {'stdin': self.sealed(self.FILE)}),
                                   (str(self.file), {'stdin': subprocess.DEVNULL}),
                                   ('/dev/fd/%d', {'stdin': subprocess.DEVNULL})):
                with self.subTest(program=program[0], given=given):
                    if '%' in given:
                        number = self.pipe(self.FILE)
                        given, options = given % number, {**options, 'pass_fds': [number]}
                    for name in ('seen', 'input'):
                        (self.folder / name).write_text('')
                    result = subprocess.run(
                        [DEPLOY / program[0], store, '--key', given, *program[1:]], cwd=self.folder, text=True,
                        stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=30, **options,
                        env={'PATH': str(self.folder) + ':' + os.environ['PATH'], 'NOTES': str(self.folder),
                             'TMPDIR': str(self.folder), 'HOME': str(self.folder),
                             'CLICKSEC_PROJECT': 'ph30-key-test', 'PYTHONDONTWRITEBYTECODE': '1'})
                    self.assertEqual(result.returncode, 1, result.stdout)
                    self.assertIn('no luck', result.stdout)
                    self.assertEqual(json.loads((self.folder / 'input').read_text()),
                                     {'do': 'private key', 'key': self.SECRET + '\n'})
                    self.assertIn('--tmpfs /private:', (self.folder / 'seen').read_text())
                    for text in (result.stdout, (self.folder / 'seen').read_text()):
                        self.assertNotIn('SECRET', text)
                    left = [path for path in self.folder.rglob('*') if path.is_file() and path != self.file
                            and path.name != 'input' and 'SECRET' in path.read_text(errors='replace')]
                    self.assertEqual(left, [])


class KilledTests(unittest.TestCase):
    """Nothing that was killed for lack of memory may end without a word."""

    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.folder = Path(folder.name)
        path = patch.dict(os.environ, {'PATH': folder.name + ':' + os.environ['PATH']})
        path.start()
        self.addCleanup(path.stop)
        self.deployment = Deployment.__new__(Deployment)
        self.deployment.helper, self.deployment.project = 'helper', 'x'
        self.deployment.ids = {'db': 'db'}

    def docker(self, script):
        """A stand-in for Docker."""
        (self.folder / 'docker').write_text('#!/bin/sh\n' + script)
        (self.folder / 'docker').chmod(0o755)

    def test_every_kind_of_helper_says_that_it_was_killed(self):
        self.docker('exit 137\n')
        deployment = self.deployment
        for step in (lambda: deployment.volume_bytes('events'),
                     lambda: deployment.archive_volume('events', self.folder / 'archive'),
                     lambda: deployment.extract_volume('events', self.folder / 'archive'),
                     lambda: deployment.execute('db', ['mongosh']),
                     lambda: running.Worker(deployment, running.Alarm(), 'recovery_dump.cjs', {}).line()):
            with self.assertRaisesRegex(RuntimeError, '137.*lack of memory'):
                step()

    def test_a_full_disk_is_not_called_lack_of_memory(self):
        self.docker('exit 2\n')
        with self.assertRaisesRegex(RuntimeError, 'free disk space'):
            self.deployment.extract_volume('events', self.folder / 'archive')

    def test_a_killed_service_is_named(self):
        def container(service, code=0, memory=False, again=0):
            return {'Config': {'Labels': {'com.docker.compose.service': service}}, 'RestartCount': again,
                    'State': {'ExitCode': code, 'OOMKilled': memory}}
        with patch.object(Deployment, 'containers', return_value=[
                container('db', 137, True), container('app', 137), container('rustfs', again=3), container('ch-server')]):
            lines = self.deployment.killed_services()
        self.assertEqual(len(lines), 3)
        self.assertRegex(lines[0], 'db was killed for lack of memory')
        self.assertRegex(lines[1], 'app was killed .*137')
        self.assertRegex(lines[2], 'rustfs ended by itself.* 3 times')

    def test_a_service_that_recovery_stopped_itself_is_not_called_killed(self):
        """A backup by hand: docker stop ended the slow app with 137, then something else fails."""
        self.docker("""case "$1" in
  ps) echo app; echo db ;;
  inspect) cat "$0.states" ;;
esac
""")
        def states(database_killed):
            (self.folder / 'docker.states').write_text(json.dumps([
                {'Config': {'Labels': {'com.docker.compose.service': service, 'com.docker.compose.config-hash': 'h',
                                       'com.docker.compose.container-number': '1'}},
                 'State': {'ExitCode': code, 'OOMKilled': killed}} for service, code, killed in (
                     ('app', 137, False), ('db', 137 if database_killed else 0, database_killed))]))
        states(database_killed=False)
        self.deployment.ids['app'] = 'app'
        self.assertEqual(len(self.deployment.killed_services()), 1)  # Before we stop it, it counts.
        service = {'mounts': [], 'environment': []}
        state = {'services': {'app': service, 'db': service}, 'running': ['app', 'db']}
        for database_killed in (False, True):
            states(database_killed)
            said = io.StringIO()
            with patch.object(recovery, 'record_contents', side_effect=RuntimeError('something else')), \
                    patch.object(self.deployment, 'images', return_value={}), \
                    patch.object(self.deployment, 'configuration_files', return_value=set()), \
                    patch.object(self.deployment, 'start') as start, \
                    patch.object(recovery.recovery_events, 'start_merges'), contextlib.redirect_stderr(said), \
                    patch.object(recovery.recovery_database, 'hold_expiry', side_effect=ValueError), \
                    self.assertRaisesRegex(RuntimeError, 'something else'):
                recovery.copy_everything(self.deployment, self.folder, state, [], ['app', 'db'], 'now',
                                         recovery.Progress())
            start.assert_called_once()
            self.assertNotIn('service app', said.getvalue())
            self.assertEqual('service db was killed for lack of memory' in said.getvalue(), database_killed)

    def test_restore_says_when_this_host_has_too_little_memory(self):
        database = {'command': ['mongod', '--wiredTigerCacheSizeGB', '3']}
        for services, warns in (([database], False), ([database, {'mem_limit': str(2**50)}], True),
                                ([{'command': ['mongod', '--wiredTigerCacheSizeGB', '900000']}], True)):
            said = io.StringIO()
            with contextlib.redirect_stderr(said), patch.object(
                    recovery_new_host.Path, 'read_text', return_value='MemAvailable:   8000000 kB'):
                recovery_new_host.check_memory(services)
            self.assertEqual('CAREFUL' in said.getvalue(), warns)

    def test_a_restore_names_the_killed_database(self):
        said = io.StringIO()
        host = recovery_new_host.NewHost('x', self.folder / 'new')
        with patch.object(recovery_new_host, 'choose_images', return_value={'app': 'a'}), \
                patch.object(recovery_new_host, 'build_definition', return_value=({'services': {}}, {}, {})), \
                patch.object(recovery_new_host, 'refuse_existing'), patch.object(recovery_new_host, 'check_ports'), \
                patch.object(recovery_new_host, 'check_space'), \
                patch.object(recovery_new_host, 'copy_settings', side_effect=RuntimeError('MongoNetworkError')), \
                patch.object(host, 'single_node', return_value=False), \
                patch.object(host, 'killed_services', return_value=['the service db was killed for lack of memory']), \
                contextlib.redirect_stderr(said), self.assertRaisesRegex(RuntimeError, 'MongoNetworkError'):
            encrypted = SimpleNamespace(name='copy', manifest={
                'version': 4, 'created': 'now', 'deployment': {}, 'logs': {'complete_up_to': None}})
            recovery_new_host.build(host, self.folder, encrypted, True, (), None, False, False)
        self.assertIn('the service db was killed for lack of memory', said.getvalue())

    def test_the_folder_of_a_killed_restore_is_named(self):
        said = io.StringIO()
        (self.folder / 'clicksec-restore-old').mkdir()
        with patch.object(tempfile, 'tempdir', str(self.folder)), contextlib.redirect_stderr(said), \
                patch.object(recovery_new_host, 'EncryptedCopy', side_effect=ValueError('stop here')), \
                self.assertRaisesRegex(ValueError, 'stop here'):
            recovery_new_host.restore_new_host('store', self.folder / 'new', 'x', key='key')
        self.assertIn(str(self.folder / 'clicksec-restore-old'), said.getvalue())


class DamagedPieceTests(unittest.TestCase):
    """A damaged piece stops the unpacking first. The message must still name the damage."""

    def send(self, checksum, fails):
        class Worker:
            def ask(self, _request):
                pass

            def write(self, _data):
                if fails:
                    raise RuntimeError('reading the data failed: EPIPE')

            def line(self):
                return {'unpacked': True}

        copy = recovery_copy.EncryptedCopy.__new__(recovery_copy.EncryptedCopy)
        copy.giver = SimpleNamespace(ask=lambda name: (name, 6, checksum),
                                     blocks=lambda size: iter([b'abc', b'def']))
        copy.send('piece', Worker(), {})

    def test_damage_and_other_problems_are_told_apart(self):
        good = hashlib.sha256(b'abcdef').hexdigest()
        self.send(good, fails=False)
        for fails in (False, True):
            with self.assertRaisesRegex(RuntimeError, 'is damaged; use another copy'):
                self.send('0' * 64, fails)
        with self.assertRaisesRegex(RuntimeError, 'could not be unpacked: .*EPIPE'):
            self.send(good, fails=True)


if __name__ == '__main__':
    unittest.main()
