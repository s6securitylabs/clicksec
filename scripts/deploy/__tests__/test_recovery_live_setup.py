"""A server that was partly set up by hand: folders with settings, and containers that Compose did not make."""
import base64
import contextlib
import copy
import hashlib
import io
import json
import os
from pathlib import Path
import stat
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

DEPLOY = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(DEPLOY))

import recovery
import recovery_docker
import recovery_manifest
import recovery_new_host as new_host
import recovery_prove
import recovery_queue
import recovery_running as running
import recovery_scheduled as scheduled
from recovery_docker import READ_FOLDER, Deployment, made_by_compose
from recovery_events import DATA
from recovery_status import BackupStatus

COMPOSE = 'com.docker.compose.'
SERVICES = ('app', 'db', 'ch-server', 'rustfs', 'otel-collector', 'otel-collector-edge')
KEY = 'age1' + 'q' * 58


def identity(text):
    return 'sha256:' + hashlib.sha256(text.encode()).hexdigest()


def container(service, name=None, number='1', image='release', mounts=(), up=True, **labels):
    name = name or 'made-' + service + '-' + number
    return {'Id': name, 'Name': '/' + name, 'Image': identity(image), 'RestartCount': 0,
            'Config': {'Labels': {COMPOSE + 'project': 'made', COMPOSE + 'service': service,
                                  COMPOSE + 'container-number': number, COMPOSE + 'config-hash': 'hash of ' + service,
                                  COMPOSE + 'image': identity(image), **labels},
                       'Env': ['PASSWORD=hidden'], 'Entrypoint': None, 'Cmd': None, 'Image': image},
            'Mounts': list(mounts), 'State': {'Running': up, 'ExitCode': 0, 'OOMKilled': False}}


def volume(name, place):
    return {'Type': 'volume', 'Name': name, 'Destination': place, 'RW': True}


def bind(source, place='/run/extra', writable=False):
    return {'Type': 'bind', 'Source': str(source), 'Destination': place, 'RW': writable}


class Install:
    """A stand-in for Docker with one made-up install."""

    def __init__(self, folder):
        self.compose_file = folder / 'docker-compose.yml'
        self.compose_file.write_text('made up')
        self.made = {name: container(name) for name in SERVICES}
        self.made['app']['Mounts'].append(volume('keys', recovery_manifest.KEYSTORE))
        self.made['db']['Mounts'].append(volume('database', '/data/db'))
        self.made['ch-server']['Mounts'].append(volume('events', DATA))
        self.others, self.image_labels, self.calls, self.config_options = [], {}, [], []
        self.config = {'services': {name: {} for name in SERVICES}}
        self.config['services']['db']['command'] = ['mongod', '--replSet', 'rs']
        with patch.dict(os.environ, {'CLICKSEC_PROJECT': 'made', 'CLICKSEC_COMPOSE_FILES': str(self.compose_file)}):
            self.deployment = Deployment()
        self.deployment.helper = 'helper'
        self.deployment.docker = self.docker

    def docker(self, args, **_options):
        self.calls.append(args)
        found = [*self.made.values(), *self.others]
        if args[0] == 'ps':
            wanted = [part[7:] for part in args if part.startswith('volume=')]
            return '\n'.join(item['Id'] for item in found if not wanted or (
                item['State']['Running'] and any(mount.get('Name') in wanted for mount in item['Mounts']))).encode()
        if args[0] == 'inspect':
            return json.dumps([item for item in found if item['Id'] in args]).encode()
        if args[:2] == ['image', 'inspect']:
            return json.dumps([{'Id': args[2], 'RootFS': {'Layers': ['x']},
                                'Config': {'Labels': self.image_labels.get(args[2])}}]).encode()
        if args[0] == 'compose':
            self.config_options.append('--profile' in args)
            return json.dumps(self.config).encode()
        if args[0] == 'run' and 'node' in args:
            source = next(part for part in args if part.startswith('type=bind')).split('src=')[1].split(',')[0]
            script = args[args.index('-e') + 1].replace("'/source'", json.dumps(source))
            return subprocess.run(['node', '-e', script, *args[args.index('-e') + 2:]], check=True,
                                  stdout=subprocess.PIPE).stdout
        return b''

    def by_hand(self, name='by-hand', service='otel-collector-edge', **options):
        """Somebody ran `docker commit` on a container of Compose, and started that image."""
        original = self.made[service]
        labels = {key: value for key, value in original['Config']['Labels'].items()}
        self.image_labels[identity('committed ' + service)] = labels
        item = container(service, name=name, image='committed ' + service, **options)
        item['Config']['Labels'] = dict(labels)
        self.others.append(item)
        return item


class Case(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.folder = Path(folder.name).resolve()
        self.install = Install(self.folder)
        self.deployment = self.install.deployment
        self.extra = self.folder / 'extra'
        (self.extra / 'inner').mkdir(parents=True)
        (self.extra / 'feed.key').write_text('made-up key')
        (self.extra / 'inner' / 'empty').write_text('')
        (self.extra / 'feed.key').chmod(0o400)
        (self.extra / 'inner').chmod(0o710)
        self.extra.chmod(0o700)

    def problems(self):
        found = []
        self.deployment.describe(found.append)
        return found

    def refused(self, *words):
        """The first problem ends it, names what it is about, and shows no value."""
        with self.assertRaises(ValueError) as caught:
            self.deployment.describe()
        for word in words:
            self.assertIn(str(word), str(caught.exception))
        self.assertNotIn('hidden', str(caught.exception))
        self.assertNotIn('made-up key', str(caught.exception))


class ContainerTests(Case):
    def test_labels_that_only_the_image_has_do_not_count(self):
        made = container('app')
        self.assertTrue(made_by_compose(made, {}))
        for label in ('config-hash', 'container-number'):
            other = copy.deepcopy(made)
            del other['Config']['Labels'][COMPOSE + label]
            self.assertFalse(made_by_compose(other, {}), label)
        committed = self.install.by_hand()
        self.assertFalse(made_by_compose(committed, committed['Config']['Labels']))

    def test_a_service_that_runs_from_an_image_of_itself_counts(self):
        labels = self.install.made['app']['Config']['Labels']
        again = container('app', image='committed over the same name')
        self.assertTrue(made_by_compose(again, labels))
        # And a changed service has another hash than the image.
        again['Config']['Labels'][COMPOSE + 'config-hash'] = 'new'
        del again['Config']['Labels'][COMPOSE + 'image']
        self.assertTrue(made_by_compose(again, labels))

    def test_containers_started_by_hand_are_skipped_everywhere_and_named(self):
        inbox = self.folder / 'inbox'
        inbox.mkdir()
        self.install.by_hand('receiver', mounts=[bind(inbox, '/var/lib/inbox', writable=True)])
        self.install.by_hand('receiver-old', up=False)
        self.install.by_hand('second-app', service='app')
        self.install.by_hand('second-events', service='ch-server', mounts=[volume('wrong', DATA)])
        for item in self.install.others:
            item['State'].update(OOMKilled=True)
        self.install.others.reverse()  # The order in which Docker lists them must not matter.
        self.install.made = dict(reversed(self.install.made.items()))
        state = self.deployment.describe()
        self.assertEqual(set(state['services']), set(SERVICES))
        self.assertEqual(self.deployment.ids['otel-collector-edge'], 'made-otel-collector-edge-1')
        self.assertEqual([(item['name'], item['running']) for item in self.deployment.skipped],
                         [('receiver', True), ('receiver-old', False), ('second-app', True), ('second-events', True)])
        self.assertNotIn('receiver', json.dumps(state))
        self.assertEqual(self.deployment.app_image(), identity('release'))
        self.assertEqual(running.events_volume(self.deployment), 'events')
        self.assertEqual({item['reference'] for item in self.deployment.images(state).values()}, {'release'})
        self.assertEqual(self.deployment.killed_services(), [])
        host = new_host.NewHost('made', self.folder / 'new')
        host.docker = self.install.docker
        host.find_ids()
        self.assertEqual(host.ids, self.deployment.ids)

    def test_a_skipped_container_that_runs_on_one_of_our_volumes_is_refused(self):
        item = self.install.by_hand('receiver', mounts=[volume('events', '/looks')])
        self.refused('receiver', 'events')
        with self.assertRaisesRegex(ValueError, 'events .*outside this deployment: made-ch-server-1, receiver'):
            self.deployment.check_volume_users(['events'], [])
        item['State']['Running'] = False
        self.deployment.describe()

    def test_a_really_scaled_service_is_refused(self):
        self.install.others.append(container('otel-collector-edge', number='2'))
        self.refused('otel-collector-edge', 'made-otel-collector-edge-1', 'made-otel-collector-edge-2', 'scaled')

    def test_a_missing_service_is_not_replaced_by_one_started_by_hand(self):
        self.install.by_hand()
        del self.install.made['otel-collector-edge']
        self.refused('no container made by Compose', 'otel-collector-edge')

    def test_our_own_helper_is_not_named(self):
        self.install.by_hand('helper')['Config']['Labels']['org.clicksec.backup'] = 'made'
        self.deployment.describe()
        self.assertEqual(self.deployment.skipped, [])


class FolderTests(Case):
    def use(self, source=None, **options):
        self.install.made['app']['Mounts'] = [*self.install.made['app']['Mounts'][:1],
                                              bind(source or self.extra, **options)]

    def entries(self):
        return {entry['path']: entry for entry in json.loads(self.deployment.read_folder(self.extra))['folder']}

    def test_every_file_and_folder_is_read_with_owner_group_and_mode(self):
        (self.extra / '-odd name').write_text('x')
        found = self.entries()
        self.assertEqual(list(found), ['.', '-odd name', 'feed.key', 'inner', 'inner/empty'])
        self.assertEqual([found[name]['mode'] for name in ('.', 'feed.key', 'inner')], [0o700, 0o400, 0o710])
        self.assertEqual((found['.']['uid'], found['.']['gid']), (os.getuid(), os.getgid()))
        self.assertEqual(base64.b64decode(found['feed.key']['data']), b'made-up key')
        self.assertEqual(found['inner/empty']['data'], '')
        self.assertNotIn('data', found['inner'])

    def test_a_read_only_folder_is_described_without_its_contents(self):
        self.use()
        state = self.deployment.describe()
        mount = state['services']['app']['mounts'][0]
        self.assertEqual((mount['Source'], mount['folder']), (str(self.extra), True))
        self.assertNotIn('feed.key', json.dumps(state))
        recovery_manifest.validate_deployment(state)

    def test_what_cannot_be_copied_is_refused_with_the_service_and_the_path(self):
        self.use(writable=True)
        self.refused('the service app', self.extra, 'only a read-only folder')
        self.use()
        link = self.extra / 'inner' / 'link'
        link.symlink_to('empty')
        self.refused('the service app', self.extra, 'symbolic link: inner/link')
        link.unlink()
        os.mkfifo(link)
        self.refused('the service app', self.extra, 'special file: inner/link')
        link.unlink()
        self.use('/dev/zero')
        self.refused('the service app', '/dev/zero', 'device')
        self.use(self.folder / 'gone')
        self.refused('the service app', self.folder / 'gone', 'gone')
        self.install.made['app']['Mounts'][1] = {**bind('x'), 'Type': 'image'}
        self.refused('the service app', 'image', '/run/extra')

    def test_a_large_folder_is_refused(self):
        self.use()
        with patch.object(recovery_docker, 'FOLDER_ENTRIES', 3):
            self.refused('the service app', self.extra, 'more than 3 files and folders')
        with patch.object(recovery_docker, 'FOLDER_ENTRIES', 4):
            self.deployment.describe()
        with (self.extra / 'large').open('wb') as large:
            large.truncate(recovery_docker.FOLDER_MB * 2**20)
        self.refused('the service app', self.extra, 'more than 5 MB')

    def test_all_problems_are_found_at_once(self):
        self.use(writable=True)
        self.install.made['db']['Mounts'].append(bind('/dev/zero'))
        self.install.others.append(container('rustfs', number='2'))
        del self.install.made['otel-collector']
        found = self.problems()
        self.assertEqual(len(found), 4, found)
        for word in ('app', 'db', 'rustfs', 'otel-collector'):
            self.assertTrue(any(word in problem for problem in found), word)

    def copied(self, change=lambda: None):
        self.use()
        state = self.deployment.describe()
        change()
        manifest = {'configuration_files': {}, 'configuration_data': {}, 'configuration_access': {}, 'deployment': state}
        running.copy_settings(SimpleNamespace(deployment=self.deployment), state, manifest)
        return manifest

    def test_a_change_between_looking_and_copying_is_noticed(self):
        self.copied()
        other = self.extra / 'inner' / 'other'
        for change in (lambda: other.write_text(''), lambda: other.write_text('y'), lambda: other.chmod(0o400),
                       lambda: other.unlink()):
            with self.assertRaisesRegex(ValueError, 'the service app changed while they were copied: ' + str(self.extra)):
                self.copied(change)
        self.use(self.extra / 'feed.key')
        state = self.deployment.describe()
        (self.extra / 'feed.key').chmod(0o600)
        (self.extra / 'feed.key').write_text('other')
        with self.assertRaisesRegex(ValueError, 'changed while they were copied'):
            running.copy_settings(SimpleNamespace(deployment=self.deployment), state, {
                'configuration_files': {}, 'configuration_data': {}, 'configuration_access': {}})

    def test_a_folder_comes_back_with_owner_group_and_mode(self):
        link = self.folder / 'link'
        link.symlink_to(self.extra)  # Docker may name a folder by a link to it.
        original, self.extra = self.extra, link
        manifest = self.copied()
        root, target = self.folder / 'copy', self.folder / 'new'
        root.mkdir()
        target.mkdir()
        for name, data in manifest['configuration_data'].items():
            (root / name).write_bytes(base64.b64decode(data))
        host = new_host.NewHost('new', target)
        host.helper = 'helper'

        def docker(args, input=None):
            folder = next(part for part in args if part.startswith('type=bind')).split('src=')[1].split(',')[0]
            subprocess.run(['node', '-e', args[args.index('-e') + 1].replace("'/target'", json.dumps(folder))],
                           input=input, check=True)
        host.docker = docker
        source = manifest['configuration_aliases'][str(link)]
        new = target / 'settings' / 'configuration-1-extra'
        new_host.copy_settings(host, root, manifest, {source: new})

        def facts(folder):
            return {str(path.relative_to(folder)): (stat.S_IMODE(path.stat().st_mode), path.stat().st_uid,
                                                    path.stat().st_gid, path.is_file() and path.read_bytes())
                    for path in [folder, *folder.rglob('*')]}
        self.assertEqual(facts(new), facts(original))
        self.assertEqual(sorted(path.name for path in (target / 'original-settings').iterdir()),
                         ['configuration-0-docker-compose.yml', 'original-paths.json'])

    def test_a_proof_also_removes_a_folder_of_another_user(self):
        target = self.folder / 'proof'
        closed = target / 'settings' / 'configuration-1-extra'
        closed.mkdir(parents=True)
        (closed / 'one.key').write_text('made up')
        new_host.write_json(target / new_host.STATE, {'restoreId': 'mine', 'helper': 'the app image'})
        closed.chmod(0)  # Closed to this user, like a folder that belongs to somebody else.
        asked = []

        def docker(args, input=None):
            if args[0] == 'run':
                asked.append(args)
                closed.chmod(0o700)
            return b''
        host = new_host.NewHost('proof', target)
        host.docker = docker
        recovery_prove.remove(host)
        self.assertFalse(target.exists())
        self.assertEqual(len(asked), 1)
        self.assertIn('the app image', asked[0])

    def test_a_damaged_folder_is_refused(self):
        good = json.loads(self.deployment.read_folder(self.extra))
        recovery_manifest.folder_entries(json.dumps(good))
        for change in ({'path': '../out'}, {'path': '/out'}, {'path': 'a/../b'}, {'path': 'missing/file'},
                       {'path': 'inner'}, {'path': '.'}, {'mode': 0o10000}, {'uid': -1}, {'gid': None}, {'data': '*'}):
            bad = copy.deepcopy(good)
            bad['folder'][1].update(change)
            with self.subTest(change), self.assertRaisesRegex(ValueError, 'folder of settings .* damaged'):
                recovery_manifest.folder_entries(json.dumps(bad))
        for bad in (b'', b'[]', b'{"folder": []}', b'{"folder": [1]}'):
            with self.assertRaisesRegex(ValueError, 'damaged'):
                recovery_manifest.folder_entries(bad)

    def test_only_a_copy_with_a_folder_gets_the_new_number(self):
        self.assertEqual(recovery_manifest.version_for(4, self.deployment.describe()), 4)
        self.use()
        self.assertEqual([recovery_manifest.version_for(old, self.deployment.describe()) for old in (3, 4)], [5, 6])


class BackupByHandTests(Case):
    def test_it_holds_the_folder_and_names_what_it_left_out(self):
        self.install.made['app']['Mounts'].append(bind(self.extra))
        self.install.by_hand('receiver')
        deployment, output = self.deployment, self.folder / 'output'
        deployment.volume_bytes = lambda _volume: 1

        def archive(_volume, path):
            import tarfile
            with tarfile.open(path, 'w:gz') as target:
                data = b'{"keys": []}'
                member = tarfile.TarInfo('manifest.json')
                member.size = len(data)
                target.addfile(member, io.BytesIO(data))
            return 1
        deployment.archive_volume = archive
        said, contents = io.StringIO(), ({'database': None, 'events': None}, [])
        status = BackupStatus(self.folder / 'status' / 'status.json')
        with patch.object(recovery, 'record_contents', return_value=contents), contextlib.redirect_stderr(said), \
                patch.object(deployment, 'stop'), patch.object(deployment, 'start'), \
                patch.object(deployment, 'assert_stopped'), patch.object(deployment, 'check_volume_users'), \
                patch.object(deployment, 'check_helper'):
            root = recovery.backup_with_status(deployment, output, status)
            recovery.restore(deployment, root, check=True)
            manifest = recovery_manifest.validate_backup(root)
            self.assertEqual((manifest['version'], manifest['not_included'][0]['name']), (5, 'receiver'))
            self.assertEqual(json.loads(status.path.read_text())['notIncluded'], ['receiver'])
            self.assertIn('NOT INCLUDED: the container receiver', said.getvalue())
            (self.extra / 'inner' / 'empty').write_text('changed')
            with self.assertRaisesRegex(ValueError, 'differs from backup'):
                recovery.restore(deployment, root, check=True)


class CheckTests(Case):
    """What the check asks, with stand-ins for the helpers and the other machine."""

    def setUp(self):
        super().setUp()
        self.state = self.folder / 'state'
        self.lines = {'recovery_dump.cjs': {'check': 'ok', 'secretKeyIds': ['one']},
                      'recovery_pieces.cjs': {'sealed': 'x', 'keys': [{'id': 'one', 'usable': True}]}}
        self.other = {'freeBytes': 100 * running.GB, 'mayAddBytes': 60 * running.GB}
        self.used, self.free, self.grant, self.started, self.closed = 10, 50 * running.GB, '1', [], []
        self.connected = self.other_closed = 0
        self.part = {'uuid': 'u', 'name': 'n', 'hash': 'h', 'bytes': 7 * running.GB, 'active': True}

    def settings(self, problems=None, **changes):
        return running.Settings({'CLICKSEC_BACKUP_TO': 'backup@backups.example.com', 'CLICKSEC_BACKUP_PUBLIC_KEY': KEY,
                                 'CLICKSEC_BACKUP_STATE': str(self.state), **changes}, problems)

    def check(self, settings=None, problems=None, deployment='made', known=()):
        test = self

        class Helper:
            def __init__(self, _deployment, _alarm, script, volumes, *_args, writable=(), **_kwargs):
                test.assertEqual(writable, ())
                test.started.append((script, volumes))
                self.script = script

            def ask(self, _request):
                pass

            def line(self):
                value = test.lines[self.script]
                if isinstance(value, Exception):
                    raise value
                return value

            def close(self):
                test.closed.append(self.script)

        class Other:
            def __init__(self, _settings, _alarm):
                test.connected += 1
                if isinstance(test.other, Exception):
                    raise test.other
                self.greeting, self.known = test.other, set(known)

            def close(self):
                test.other_closed += 1
        volumes = ('keys', 'database', 'events')
        with patch.object(running, 'Worker', Helper), patch.object(running, 'OtherMachine', Other), \
                patch.object(running, 'disk_facts', side_effect=lambda *_: {
                    name: (self.used, self.free) for name in volumes}), \
                patch.object(running.recovery_events, 'tables', return_value={'t': '1'}), \
                patch.object(running.recovery_events, 'query', side_effect=lambda *_: self.grant), \
                patch.object(running.recovery_events, 'parts', return_value=[self.part]), \
                patch.object(recovery_queue, 'can_be_asked', return_value=True), \
                contextlib.redirect_stderr(io.StringIO()) as said:
            result = running.check_running(self.deployment if deployment else None, settings or self.settings(),
                                           [] if problems is None else problems)
        self.said = said.getvalue()
        return result

    def test_a_good_install_would_start_and_nothing_is_changed(self):
        self.install.by_hand('receiver')
        self.install.made['app']['Mounts'].append(bind(self.extra))
        before = sorted(self.folder.rglob('*'))
        result = self.check()
        self.assertEqual((result['problems'], result['wouldStart'], result['notIncluded']), ([], True, ['receiver']))
        self.assertEqual(sorted(self.folder.rglob('*')), before)
        self.assertEqual(len(self.closed), len(self.started))
        self.assertEqual((self.connected, self.other_closed), (1, 1))
        done = {args[0] for args in self.install.calls}
        self.assertEqual(done - {'ps', 'inspect', 'image', 'compose', 'run'}, set())
        self.assertEqual(result['mostToSendBytes'], 7 * running.GB + 20)

    def test_it_counts_only_what_the_other_machine_lacks(self):
        salt = self.settings().salt()
        self.assertEqual(self.check(known=[running.part_name(salt, self.part)])['mostToSendBytes'], 20)

    def test_it_goes_on_after_every_problem(self):
        self.install.made['app']['Mounts'].append(bind(self.extra, writable=True))
        self.install.made['kafka'] = container('kafka')
        self.install.config['services']['kafka'] = {}
        self.install.config['services']['db']['command'] = ['mongod']
        self.lines['recovery_dump.cjs'] = RuntimeError('the database has accounts of its own')
        self.lines['recovery_pieces.cjs'] = RuntimeError('encryption failed')
        self.free, self.grant, self.other = 1, '0', RuntimeError('the other machine: Permission denied (publickey).')
        self.state.mkdir()
        (self.state / 'piece-names.key').write_text('')
        problems = self.check()['problems']
        for text in ('may write into this folder', 'kafka', 'replica set', 'accounts of its own', 'encryption failed',
                     'CLICKSEC_BACKUP_MIN_FREE_GB', 'ALTER FREEZE', 'Permission denied', 'piece-names.key'):
            self.assertEqual(sum(text in problem for problem in problems), 1, (text, problems))
        self.assertEqual(len(problems), 9, problems)
        self.assertIn('the other machine: Permission denied (publickey).', problems)  # Not said twice.

    def test_the_other_machine_must_have_room(self):
        for name, left in (('freeBytes', 11 * running.GB), ('mayAddBytes', running.GB)):
            before, self.other = self.other, {**self.other, name: left}
            problems = self.check()['problems']
            self.assertEqual(len(problems), 1, problems)
            self.assertIn('the other machine', problems[0])
            self.other = before

    def test_a_missing_encryption_key_is_found(self):
        self.lines['recovery_pieces.cjs'] = {'keys': [{'id': 'one', 'usable': False}]}
        self.assertIn('not in the key store', ' '.join(self.check()['problems']))

    def test_wrong_settings_and_a_missing_compose_file_are_named_together(self):
        problems = []
        settings = self.settings(problems, CLICKSEC_BACKUP_TO='', CLICKSEC_BACKUP_MIN_FREE_GB='x')
        problems.append('missing file')
        result = self.check(settings, problems, deployment=None)
        self.assertEqual(len(result['problems']), 3)
        self.assertFalse(result['wouldStart'])
        self.assertEqual(self.connected, 0)
        with self.assertRaisesRegex(ValueError, 'CLICKSEC_BACKUP_TO.*; .*CLICKSEC_BACKUP_MIN_FREE_GB'):
            self.settings(CLICKSEC_BACKUP_TO='', CLICKSEC_BACKUP_MIN_FREE_GB='x')

    def test_a_service_of_a_profile_is_asked_for(self):
        self.install.made['clicksec-preview-runner'] = container('clicksec-preview-runner')
        problems = self.check()['problems']
        self.assertEqual(len(problems), 1)
        self.assertRegex(problems[0], 'clicksec-preview-runner.*COMPOSE_PROFILES')
        self.assertEqual(self.install.config_options, [False, True])

    def test_settings_that_do_not_fit_in_a_list_are_refused_early(self):
        with (self.folder / 'large').open('wb') as large:
            large.truncate(running.MOST_SETTINGS + 1)
        self.install.made['app']['Mounts'].append(bind(self.folder / 'large'))
        self.assertRegex(' '.join(self.check()['problems']), 'larger than 20 MB.*' + str(self.folder / 'large'))

    def test_the_command_gives_the_right_exit_code_and_makes_no_file(self):
        project = 'ph30-check-test'
        lock = Path('/tmp/clicksec-recovery-' + project + '.lock')
        self.addCleanup(lambda: lock.unlink(missing_ok=True))
        environment = {'CLICKSEC_PROJECT': project, 'CLICKSEC_COMPOSE_FILES': str(self.install.compose_file)}
        for problems in ([], ['something']):
            with patch.dict(os.environ, environment), patch.object(sys, 'argv', ['backup', '--check']), \
                    patch.object(scheduled, 'Settings', lambda problems: self.settings(problems)), \
                    patch.object(scheduled, 'check_running', return_value={
                        'wouldStart': not problems, 'problems': problems}), \
                    contextlib.redirect_stdout(io.StringIO()) as said, contextlib.redirect_stderr(io.StringIO()), \
                    self.assertRaises(SystemExit) as ended:
                scheduled.main()
            self.assertEqual(ended.exception.code, len(problems))
            self.assertEqual(json.loads(said.getvalue())['problems'], problems)
            self.assertFalse(lock.exists())
            self.assertFalse(self.state.exists())
        with recovery.lock(project), self.assertRaisesRegex(RuntimeError, 'another backup'), \
                recovery.lock(project, only_look=True):
            pass


if __name__ == '__main__':
    unittest.main()
