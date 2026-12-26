"""Recovery safety tests: refusals must precede stopping or changing any data."""
import hashlib
import io
import json
import copy
import os
import stat
from pathlib import Path
import sys
import tarfile
import tempfile
import subprocess
import uuid
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from recovery import backup, lock, restore
from recovery_manifest import validate_archive, validate_backup
from recovery_docker import Deployment


class FakeDeployment:
    project = 'clicksec'
    events = []
    fail_stop = False
    fail_start = False
    running_after_stop = False
    changed_identity = False
    skipped = ()

    def killed_services(self):
        return []

    def __init__(self, root):
        self.root = root
        self.events = []
        self.started_services = None
        self.files = [root / 'compose.yml', root / 'reference.yml']
        self.configuration = root / 'runtime-configuration'
        for path in [*self.files, root / '.env', self.configuration]:
            path.write_bytes(('synthetic configuration for ' + path.name).encode())
        names = ['app', 'ch-server', 'db', 'otel-collector', 'otel-collector-edge', 'rustfs']
        self.state = {
            'project': self.project,
            'compose': {'name': self.project, 'services': {name: {'image': name} for name in names}},
            'services': {name: {
                'image': 'sha256:' + hashlib.sha256(name.encode()).hexdigest(),
                'environment': ['KEY=original'], 'entrypoint': None, 'command': ['synthetic'],
                'mounts': [],
            } for name in names},
            'running': names,
        }
        self.state['services']['app']['mounts'] = [
            {'Type': 'volume', 'Name': 'clicksec_data', 'Destination': '/data', 'RW': True},
            {'Type': 'bind', 'Source': str(self.configuration.resolve()),
             'Destination': '/run/configuration', 'RW': False,
             'sha256': hashlib.sha256(self.configuration.read_bytes()).hexdigest()},
            {'Type': 'bind', 'Source': '/dev/null', 'Destination': '/dev/null', 'RW': False},
        ]

    def describe(self):
        state = copy.deepcopy(self.state)
        if self.changed_identity:
            state['services']['app']['environment'] = ['KEY=changed']
        return state

    def stop(self, services):
        self.events.append('stop')
        if self.fail_stop:
            raise RuntimeError('stop failed')

    def assert_stopped(self, services):
        self.events.append('assert_stopped')
        if self.running_after_stop:
            raise RuntimeError('still running')

    def extract_volume(self, volume, archive):
        self.events.append('overwrite')

    def start(self, services):
        self.events.append('start')
        self.started_services = list(services)
        if self.fail_start:
            raise RuntimeError('start failed')

    def check_volume_users(self, volumes, services):
        self.events.append('check_volume_users')

    def check_helper(self):
        self.events.append('check_helper')

    def images(self, state):
        return {name: {'id': value['image'], 'layers': 'a' * 64, 'reference': name + ':test',
                       'version': '1.0.0', 'revision': 'b' * 40}
                for name, value in state['services'].items()}

    def volume_bytes(self, volume):
        return 1024

    def service_environment(self, state, service):
        return {}

    def execute(self, service, command, environment=None, stdin=None):
        self.events.append('execute')
        return b''

    def execute_beside(self, service, command, environment=None):
        return b''

    # The real required-configuration rule, so these tests exercise it.
    configuration_files = Deployment.configuration_files
    single_node = staticmethod(Deployment.single_node)

    def configuration_sha256(self, source):
        return hashlib.sha256(source.read_bytes()).hexdigest()

    def copy_configuration(self, source, destination):
        destination.write_bytes(source.read_bytes())


CONTENTS = {'database': {'users': {'rows': 1, 'hash': 'one'}},
            'events': {'default.otel_logs': {'rows': 2, 'hash': '3', 'definition': '4'}}}


class RecoveryTests(unittest.TestCase):
    def setUp(self):
        for name, value in [('recovery_database.contents', CONTENTS['database']),
                            ('recovery_database.stored_secrets', []),
                            ('recovery_database.hold_expiry', None),
                            ('recovery_events.stop_merges', None),
                            ('recovery_events.contents', CONTENTS['events'])]:
            patcher = patch(name, return_value=value)
            patcher.start()
            self.addCleanup(patcher.stop)
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.deployment = FakeDeployment(self.root)
        self.archive = self.root / 'volume-0.tar.gz'
        self.write_tar(self.archive, [('event', b'original telemetry')])
        paths = [*self.deployment.files, self.root / '.env', self.deployment.configuration]
        configurations = {}
        for index, source in enumerate(sorted(paths)):
            name = 'configuration-' + str(index)
            (self.root / name).write_bytes(source.read_bytes())
            configurations[str(source.resolve())] = name
        self.manifest = {'version': 2, 'created': '20261007T230000123456Z',
                         'deployment': self.deployment.describe(),
                         'volumes': {'clicksec_data': self.archive.name},
                         'configuration_files': configurations, 'files': {}}
        self.saved_names = [self.archive.name, 'deployment.json', *configurations.values()]
        self.save_deployment_copy()
        self.save_manifest()

    def write_tar(self, path, entries):
        with tarfile.open(path, 'w:gz') as tar:
            for name, data in entries:
                member = tarfile.TarInfo(name)
                member.size = len(data)
                tar.addfile(member, io.BytesIO(data))

    def save_manifest(self):
        self.manifest['files'] = {
            name: hashlib.sha256((self.root / name).read_bytes()).hexdigest()
            for name in self.saved_names if (self.root / name).is_file()
        }
        self.write_manifest()

    def write_manifest(self):
        (self.root / 'manifest.json').write_text(json.dumps(self.manifest))

    def save_deployment_copy(self):
        (self.root / 'deployment.json').write_text(json.dumps(self.manifest['deployment'], indent=2) + '\n')

    def run_restore(self, check=False):
        return restore(self.deployment, self.root, check=check)

    def refuse_before_any_effect(self, message=None):
        for check in (False, True):
            with self.subTest(check=check):
                self.deployment.events = []
                if message is None:
                    with self.assertRaises(ValueError):
                        self.run_restore(check=check)
                else:
                    with self.assertRaisesRegex(ValueError, message):
                        self.run_restore(check=check)
                self.assertEqual(self.deployment.events, [], 'refusal must precede even Docker helper inspection')

    def test_corruption_refuses_before_stop_or_overwrite(self):
        self.archive.write_bytes(b'corrupt')
        with self.assertRaisesRegex(ValueError, 'checksum'):
            self.run_restore()
        self.assertEqual(self.deployment.events, [])

    def test_identity_or_credentials_mismatch_refuses_before_stop(self):
        self.deployment.changed_identity = True
        with self.assertRaisesRegex(ValueError, 'configuration'):
            self.run_restore()
        self.assertNotIn('stop', self.deployment.events)

    def test_failed_stop_never_overwrites(self):
        self.deployment.fail_stop = True
        with self.assertRaisesRegex(RuntimeError, 'stop failed'):
            self.run_restore()
        self.assertNotIn('overwrite', self.deployment.events)

    def test_successful_stop_command_with_running_writer_never_overwrites(self):
        self.deployment.running_after_stop = True
        with self.assertRaisesRegex(RuntimeError, 'still running'):
            self.run_restore()
        self.assertNotIn('overwrite', self.deployment.events)

    def test_restore_orders_quiescence_before_writes_and_start(self):
        self.run_restore()
        self.assertLess(self.deployment.events.index('assert_stopped'), self.deployment.events.index('overwrite'))
        self.assertLess(self.deployment.events.index('overwrite'), self.deployment.events.index('start'))

    def test_check_is_read_only(self):
        self.run_restore(check=True)
        self.assertNotIn('stop', self.deployment.events)
        self.assertNotIn('overwrite', self.deployment.events)

    def test_saved_running_set_is_restored_even_when_current_services_are_stopped(self):
        self.deployment.state['running'] = []
        self.run_restore()
        self.assertEqual(self.deployment.started_services, self.manifest['deployment']['running'])

    def test_empty_saved_running_set_does_not_start_previously_stopped_services(self):
        self.manifest['deployment']['running'] = []
        self.save_deployment_copy()
        self.save_manifest()
        self.run_restore()
        self.assertEqual(self.deployment.started_services, [])

    def test_producer_shaped_configuration_and_deployment_copies_are_admitted(self):
        saved = validate_backup(self.root)
        self.assertEqual(saved, self.manifest)
        self.assertEqual(len(saved['configuration_files']), 4)
        self.assertEqual(json.loads((self.root / 'deployment.json').read_text()), saved['deployment'])

    def test_missing_configuration_map_refuses_both_restore_modes(self):
        del self.manifest['configuration_files']
        self.write_manifest()
        self.refuse_before_any_effect('configuration')

    def test_configuration_map_must_be_an_object(self):
        self.manifest['configuration_files'] = []
        self.write_manifest()
        self.refuse_before_any_effect('configuration')

    def test_configuration_copy_must_have_an_explicit_checksum(self):
        name = next(iter(self.manifest['configuration_files'].values()))
        del self.manifest['files'][name]
        self.write_manifest()
        self.refuse_before_any_effect('file|checksum|coverage')

    def test_configuration_copy_missing_from_disk_refuses_both_restore_modes(self):
        name = next(iter(self.manifest['configuration_files'].values()))
        (self.root / name).unlink()
        self.refuse_before_any_effect('file|configuration')

    def test_duplicate_configuration_copy_alias_refuses(self):
        values = list(self.manifest['configuration_files'])
        self.manifest['configuration_files'][values[1]] = self.manifest['configuration_files'][values[0]]
        self.write_manifest()
        self.refuse_before_any_effect('duplicate|configuration')

    def test_recorded_alias_binding_validates_without_resolving_original_host_paths(self):
        canonical = str(self.deployment.configuration.resolve())
        alias = '/unavailable-original-host/runtime-link'
        self.manifest['deployment']['services']['app']['mounts'][1]['Source'] = alias
        self.manifest['configuration_aliases'] = {alias: canonical}
        self.save_deployment_copy()
        self.save_manifest()
        with patch('recovery_manifest.Path.resolve', side_effect=AssertionError('original host resolution forbidden')):
            self.assertEqual(validate_backup(self.root), self.manifest)

    def test_alias_metadata_cannot_override_a_direct_copy_or_name_unrecorded_sources(self):
        original = copy.deepcopy(self.manifest)
        canonical = str(self.deployment.configuration.resolve())
        for aliases in ([], None, {canonical: canonical}, {'/unrecorded/source': canonical},
                        {'relative': canonical}, {'/unrecorded/source': '../configuration'},
                        {'/unrecorded/source': '/missing/protected/copy'}):
            with self.subTest(aliases=aliases):
                self.manifest = copy.deepcopy(original)
                self.manifest['configuration_aliases'] = aliases
                self.write_manifest()
                self.refuse_before_any_effect('configuration|alias')

    def test_alias_binding_still_requires_the_recorded_bind_file_checksum(self):
        canonical = str(self.deployment.configuration.resolve())
        alias = '/unavailable-original-host/runtime-link'
        self.manifest['deployment']['services']['app']['mounts'][1]['Source'] = alias
        self.manifest['configuration_aliases'] = {alias: str(self.deployment.files[0].resolve())}
        self.save_deployment_copy()
        self.save_manifest()
        self.refuse_before_any_effect('configuration|bind')

    def test_configuration_source_keys_must_be_safe_absolute_normalized_paths(self):
        original = copy.deepcopy(self.manifest)
        source, name = next(iter(self.manifest['configuration_files'].items()))
        for key in ('relative', '', '/a/../b', '/a/./b', '//a/b', '/a/b/', '/a\x00b'):
            with self.subTest(key=repr(key)):
                self.manifest = copy.deepcopy(original)
                del self.manifest['configuration_files'][source]
                self.manifest['configuration_files'][key] = name
                self.write_manifest()
                self.refuse_before_any_effect('configuration')

    def test_configuration_copy_names_cannot_point_to_archives_or_outside_backup(self):
        original = copy.deepcopy(self.manifest)
        source = next(iter(self.manifest['configuration_files']))
        for name in ('../configuration-0', '/configuration-0', 'volume-0.tar.gz', 'deployment.json', '', 'configuration-0/x'):
            with self.subTest(name=name):
                self.manifest = copy.deepcopy(original)
                self.manifest['configuration_files'][source] = name
                self.write_manifest()
                self.refuse_before_any_effect('configuration')

    def test_unreferenced_configuration_checksum_entry_refuses(self):
        self.manifest['configuration_files'].pop(next(iter(self.manifest['configuration_files'])))
        self.write_manifest()
        self.refuse_before_any_effect('coverage|configuration')

    def test_missing_checksum_bound_deployment_copy_refuses(self):
        del self.manifest['files']['deployment.json']
        self.write_manifest()
        self.refuse_before_any_effect('deployment|coverage')

    def test_deployment_copy_missing_from_disk_refuses(self):
        (self.root / 'deployment.json').unlink()
        self.refuse_before_any_effect('file|deployment')

    def test_deployment_copy_with_different_identity_refuses_even_with_valid_checksum(self):
        altered = copy.deepcopy(self.manifest['deployment'])
        altered['project'] = 'different-owner'
        (self.root / 'deployment.json').write_text(json.dumps(altered))
        self.save_manifest()
        self.refuse_before_any_effect('deployment')

    def test_deployment_copy_semantic_equality_does_not_require_json_byte_layout(self):
        (self.root / 'deployment.json').write_text(json.dumps(self.manifest['deployment'], sort_keys=True, separators=(',', ':')))
        self.save_manifest()
        self.assertEqual(validate_backup(self.root), self.manifest)

    def test_non_object_manifest_refuses_as_value_error(self):
        (self.root / 'manifest.json').write_text('[]')
        self.refuse_before_any_effect('manifest')

    def test_metadata_shape_refuses_missing_or_wrong_required_types(self):
        original = copy.deepcopy(self.manifest)
        cases = [
            ('version', True), ('created', None), ('created', 'not-a-time'),
            ('volumes', []), ('files', []), ('deployment', []),
        ]
        for field, value in cases:
            with self.subTest(field=field, value=value):
                self.manifest = copy.deepcopy(original)
                self.manifest[field] = value
                self.write_manifest()
                self.refuse_before_any_effect()

    def test_deployment_shape_refuses_before_any_docker_inspection(self):
        original = copy.deepcopy(self.manifest)
        for field, value in [('project', ''), ('compose', []), ('services', []), ('running', 'app')]:
            with self.subTest(field=field):
                self.manifest = copy.deepcopy(original)
                self.manifest['deployment'][field] = value
                self.save_deployment_copy()
                self.save_manifest()
                self.refuse_before_any_effect('deployment|running')

    def test_service_record_shape_refuses_malformed_mounts_and_environment(self):
        original = copy.deepcopy(self.manifest)
        for field, value in [('image', None), ('environment', [] + [False]), ('mounts', {}), ('entrypoint', 3), ('command', {})]:
            with self.subTest(field=field):
                self.manifest = copy.deepcopy(original)
                self.manifest['deployment']['services']['app'][field] = value
                self.save_deployment_copy()
                self.save_manifest()
                self.refuse_before_any_effect('deployment|service')

    def test_bind_file_copy_must_match_recorded_source_and_hash(self):
        source = str(self.deployment.configuration.resolve())
        del self.manifest['configuration_files'][source]
        self.write_manifest()
        self.refuse_before_any_effect('configuration|coverage')

    def test_bind_file_hash_mismatch_refuses_even_when_copy_checksum_was_updated(self):
        source = str(self.deployment.configuration.resolve())
        name = self.manifest['configuration_files'][source]
        (self.root / name).write_bytes(b'different configuration')
        self.save_manifest()
        self.refuse_before_any_effect('configuration|bind')

    def test_conflicting_hashes_for_shared_bind_source_refuse(self):
        bind = copy.deepcopy(self.manifest['deployment']['services']['app']['mounts'][1])
        bind['sha256'] = 'f' * 64
        self.manifest['deployment']['services']['db']['mounts'].append(bind)
        self.save_deployment_copy()
        self.save_manifest()
        self.refuse_before_any_effect('configuration|bind')

    def test_bind_without_file_hash_is_only_admitted_for_dev_null(self):
        self.manifest['deployment']['services']['app']['mounts'][2]['Source'] = '/unprotected/configuration'
        self.save_deployment_copy()
        self.save_manifest()
        self.refuse_before_any_effect('bind|configuration')

    def test_duplicate_or_foreign_running_services_refuse_before_any_effect(self):
        original = copy.deepcopy(self.manifest)
        for running in (['app', 'app'], ['foreign-writer'], [False], None):
            with self.subTest(running=running):
                self.manifest = copy.deepcopy(original)
                self.manifest['deployment']['running'] = running
                self.save_deployment_copy()
                self.save_manifest()
                self.refuse_before_any_effect('running')

    def test_duplicate_json_keys_in_configuration_map_are_refused(self):
        source, name = next(iter(self.manifest['configuration_files'].items()))
        text = json.dumps(self.manifest)
        pair = json.dumps(source) + ': ' + json.dumps(name)
        (self.root / 'manifest.json').write_text(text.replace(pair, pair + ', ' + pair, 1))
        self.refuse_before_any_effect('duplicate')

    def test_duplicate_json_keys_in_saved_deployment_are_refused(self):
        text = json.dumps(self.manifest['deployment'])
        pair = '"project": "clicksec"'
        (self.root / 'deployment.json').write_text(text.replace(pair, pair + ', ' + pair, 1))
        self.save_manifest()
        self.refuse_before_any_effect('duplicate')

    def test_malformed_checksum_values_are_refused_as_value_error(self):
        original = copy.deepcopy(self.manifest)
        for value in (None, 3, 'f' * 63, 'F' * 64, 'not-a-checksum'):
            with self.subTest(value=value):
                self.manifest = copy.deepcopy(original)
                self.manifest['files']['deployment.json'] = value
                self.write_manifest()
                self.refuse_before_any_effect('checksum')

    def test_symlinked_configuration_and_deployment_copies_refuse(self):
        for name in ('configuration-0', 'deployment.json'):
            with self.subTest(name=name):
                target = self.root / (name + '-owned-target')
                source = self.root / name
                source.rename(target)
                source.symlink_to(target)
                self.refuse_before_any_effect('file')
                source.unlink()
                target.rename(source)

    def test_restart_failure_is_not_success(self):
        self.deployment.fail_start = True
        with self.assertRaisesRegex(RuntimeError, 'start failed'):
            self.run_restore()

    def test_missing_volume_coverage_refuses(self):
        self.manifest['volumes'] = {}
        self.save_manifest()
        with self.assertRaisesRegex(ValueError, 'volume'):
            self.run_restore()
        self.assertNotIn('stop', self.deployment.events)

    def test_legacy_partial_backup_refuses(self):
        (self.root / 'manifest.json').unlink()
        (self.root / 'MANIFEST').write_text('gateway_incarnation=old')
        with self.assertRaisesRegex(ValueError, 'version 2'):
            self.run_restore()
        self.assertEqual(self.deployment.events, [])

    def test_archive_traversal_refuses_even_with_valid_checksum(self):
        for name in ('../../outside', '/etc/passwd'):
            with self.subTest(name=name):
                self.write_tar(self.archive, [(name, b'bad')])
                self.save_manifest()
                with self.assertRaisesRegex(ValueError, 'unsafe'):
                    self.run_restore()
                self.assertNotIn('stop', self.deployment.events)

    def test_symlink_escape_refuses(self):
        with tarfile.open(self.archive, 'w:gz') as tar:
            member = tarfile.TarInfo('escape')
            member.type = tarfile.SYMTYPE
            member.linkname = '../../outside'
            tar.addfile(member)
        with self.assertRaisesRegex(ValueError, 'unsafe'):
            validate_archive(self.archive)

    def test_symlink_chain_cannot_hide_parent_escape(self):
        with tarfile.open(self.archive, 'w:gz') as tar:
            for name, target in [('a', '.'), ('b', 'a/../outside')]:
                member = tarfile.TarInfo(name)
                member.type = tarfile.SYMTYPE
                member.linkname = target
                tar.addfile(member)
        with self.assertRaisesRegex(ValueError, 'unsafe'):
            validate_archive(self.archive)

    def test_supervisor_log_fifo_is_recoverable(self):
        with tarfile.open(self.archive, 'w:gz') as tar:
            member = tarfile.TarInfo('agent.log')
            member.type = tarfile.FIFOTYPE
            tar.addfile(member)
        validate_archive(self.archive)

    def write_typed_archive(self, entries):
        with tarfile.open(self.archive, 'w:gz') as archive:
            for name, kind, value in entries:
                member = tarfile.TarInfo(name)
                member.type = kind
                member.mode = 0o755 if kind == tarfile.DIRTYPE else 0o600
                if kind == tarfile.REGTYPE:
                    member.size = len(value)
                    archive.addfile(member, io.BytesIO(value))
                else:
                    if value is not None:
                        member.linkname = value
                    archive.addfile(member)
        self.save_manifest()

    def test_archive_derived_destination_cannot_mask_lexical_symlink_escape(self):
        self.write_typed_archive([
            ('escape', tarfile.SYMTYPE, '../../outside'),
            ('dir', tarfile.SYMTYPE, '.'),
            ('dir/escape', tarfile.REGTYPE, b'telemetry'),
        ])
        with self.assertRaisesRegex(ValueError, 'unsafe archive link escape'):
            validate_archive(self.archive)
        self.refuse_before_any_effect('unsafe archive link escape')

    def test_archive_derived_destination_cannot_mask_hardlink_symlink_rebase_escape(self):
        for target in ('nested/symlink', 'nested/first'):
            with self.subTest(target=target):
                self.write_typed_archive([
                    ('nested/symlink', tarfile.SYMTYPE, '../outside'),
                    ('nested/first', tarfile.LNKTYPE, 'nested/symlink'),
                    ('escape', tarfile.LNKTYPE, target),
                    ('dir', tarfile.SYMTYPE, '.'),
                    ('dir/escape', tarfile.REGTYPE, b'telemetry'),
                ])
                with self.assertRaisesRegex(ValueError, 'unsafe archive link escape'):
                    validate_archive(self.archive)
                self.refuse_before_any_effect('unsafe archive link escape')

    def test_archive_containment_fix_keeps_gnu_tar_valid_extraction_forms(self):
        cases = [
            ('safe-masked-symlink', [
                ('link', tarfile.SYMTYPE, 'absent'),
                ('dir', tarfile.SYMTYPE, '.'),
                ('dir/link', tarfile.REGTYPE, b'telemetry'),
            ], 'link', None),
            ('safe-masked-hardlink-symlink', [
                ('symlink', tarfile.SYMTYPE, 'absent'),
                ('link', tarfile.LNKTYPE, 'symlink'),
                ('dir', tarfile.SYMTYPE, '.'),
                ('dir/link', tarfile.REGTYPE, b'telemetry'),
            ], 'link', None),
            ('safe-rebased-symlink-alias', [
                ('nested', tarfile.DIRTYPE, None),
                ('nested/symlink', tarfile.SYMTYPE, '../absent'),
                ('other', tarfile.DIRTYPE, None),
                ('other/alias', tarfile.LNKTYPE, 'nested/symlink'),
            ], 'other/alias', 'nested/symlink'),
            ('derived-replaces-directory', [
                ('directory', tarfile.DIRTYPE, None),
                ('directory/target', tarfile.DIRTYPE, None),
                ('sym', tarfile.SYMTYPE, 'directory'),
                ('sym/target', tarfile.REGTYPE, b'telemetry'),
                ('alias', tarfile.LNKTYPE, 'directory/target'),
            ], 'alias', 'directory/target'),
            ('symlink-parent-normalization', [
                ('event', tarfile.REGTYPE, b'telemetry'),
                ('sym', tarfile.SYMTYPE, 'event'),
                ('alias', tarfile.LNKTYPE, 'sym/../event'),
            ], 'alias', 'event'),
            ('absent-parent-normalization', [
                ('event', tarfile.REGTYPE, b'telemetry'),
                ('alias', tarfile.LNKTYPE, 'absent-directory/../event'),
            ], 'alias', 'event'),
        ]
        for label, entries, destination, same_inode in cases:
            with self.subTest(form=label):
                self.write_typed_archive(entries)
                validate_archive(self.archive)
                output = self.root / label
                output.mkdir(mode=0o700)
                result = subprocess.run(['tar', '-xzpf', str(self.archive), '-C', str(output)],
                                        stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                        timeout=5)
                self.assertEqual(result.returncode, 0, result.stderr.decode())
                if same_inode is not None:
                    self.assertEqual((output / destination).lstat().st_ino,
                                     (output / same_inode).lstat().st_ino)
                if label == 'safe-rebased-symlink-alias':
                    self.assertEqual(os.readlink(output / destination), '../absent')
                else:
                    self.assertEqual((output / destination).read_bytes(), b'telemetry')

    def test_archive_hardlink_missing_inode_refuses_before_any_effect(self):
        self.write_typed_archive([('event', tarfile.LNKTYPE, 'absent')])
        self.refuse_before_any_effect('hard link')

    def test_archive_hardlink_missing_chain_inode_refuses_before_any_effect(self):
        self.write_typed_archive([
            ('event', tarfile.LNKTYPE, 'alias'),
            ('alias', tarfile.LNKTYPE, 'absent'),
        ])
        self.refuse_before_any_effect('hard link')

    def test_archive_hardlink_directory_inode_refuses_before_any_effect(self):
        self.write_typed_archive([
            ('directory', tarfile.DIRTYPE, None),
            ('event', tarfile.LNKTYPE, 'directory'),
        ])
        self.refuse_before_any_effect('hard link')

    def test_archive_hardlink_implicit_directory_refuses_before_any_effect(self):
        self.write_typed_archive([
            ('directory/original', tarfile.REGTYPE, b'telemetry'),
            ('event', tarfile.LNKTYPE, 'directory'),
        ])
        self.refuse_before_any_effect('hard link')

    def test_archive_hardlink_empty_target_refuses_before_any_effect(self):
        self.write_typed_archive([('event', tarfile.LNKTYPE, '')])
        self.refuse_before_any_effect('hard link')

    def test_archive_hardlink_non_directory_target_parent_refuses_before_any_effect(self):
        self.write_typed_archive([
            ('event', tarfile.REGTYPE, b'telemetry'),
            ('event/child', tarfile.REGTYPE, b'unextractable child'),
            ('alias', tarfile.LNKTYPE, 'event/child'),
        ])
        self.refuse_before_any_effect('hard link')

    def test_archive_hardlink_final_cycle_symlink_parent_regular_inode_refuses(self):
        for referent_type in (tarfile.REGTYPE, tarfile.FIFOTYPE):
            with self.subTest(referent_type=referent_type):
                self.write_typed_archive([
                    ('event', referent_type, b'telemetry' if referent_type == tarfile.REGTYPE else None),
                    ('event/child', tarfile.REGTYPE, b'unextractable child'),
                    ('sym', tarfile.SYMTYPE, 'event'),
                    ('alias', tarfile.LNKTYPE, 'sym/child'),
                ])
                self.refuse_before_any_effect('hard link')

    def test_archive_hardlink_final_cycle_symlink_parent_chain_refuses(self):
        self.write_typed_archive([
            ('event', tarfile.REGTYPE, b'telemetry'),
            ('event/child', tarfile.REGTYPE, b'unextractable child'),
            ('first', tarfile.SYMTYPE, 'event'),
            ('second', tarfile.SYMTYPE, 'first'),
            ('alias', tarfile.LNKTYPE, 'second/child'),
        ])
        self.refuse_before_any_effect('hard link')

    def test_archive_hardlink_final_cycle_symlink_trailing_directory_component_refuses(self):
        for target in ('sym/', 'sym//', 'sym/.', 'sym/./'):
            with self.subTest(target=target):
                self.write_typed_archive([
                    ('event', tarfile.REGTYPE, b'telemetry'),
                    ('sym', tarfile.SYMTYPE, 'event'),
                    ('alias', tarfile.LNKTYPE, target),
                ])
                self.refuse_before_any_effect('hard link')

    def test_archive_hardlink_final_cycle_parent_normalization_keeps_gnu_valid_form(self):
        self.write_typed_archive([
            ('event', tarfile.REGTYPE, b'telemetry'),
            ('sym', tarfile.SYMTYPE, 'event'),
            ('alias', tarfile.LNKTYPE, 'sym/../event'),
        ])
        # The parent's original GNU tar receipt establishes actual exit 0 for
        # this spelling. Do not turn its POSIX traversal differences into a new
        # blanket source restriction or claim universal helper compatibility.
        validate_archive(self.archive)

    def test_archive_hardlink_final_cycle_derived_alias_can_replace_lexical_directory(self):
        self.write_typed_archive([
            ('directory', tarfile.DIRTYPE, None),
            ('directory/target', tarfile.DIRTYPE, None),
            ('sym', tarfile.SYMTYPE, 'directory'),
            ('sym/target', tarfile.REGTYPE, b'telemetry'),
            ('alias', tarfile.LNKTYPE, 'directory/target'),
        ])
        # The parent's tiny GNU tar probe exits 0: this canonical destination
        # legitimately replaces the empty directory with the regular inode.
        validate_archive(self.archive)

    def test_archive_hardlink_final_cycle_absent_parent_normalization_is_admitted(self):
        self.write_typed_archive([
            ('event', tarfile.REGTYPE, b'telemetry'),
            ('alias', tarfile.LNKTYPE, 'absent-directory/../event'),
        ])
        # GNU tar normalizes these components without requiring this cancelled
        # parent to have existed. The real helper's normalization remains UNRUN.
        validate_archive(self.archive)

    def test_archive_hardlink_cycle_refuses_before_any_effect(self):
        self.write_typed_archive([
            ('first', tarfile.LNKTYPE, 'second'),
            ('second', tarfile.LNKTYPE, 'first'),
        ])
        self.refuse_before_any_effect('cycle')

    def test_archive_hardlink_symlink_inode_alias_cannot_escape_at_new_parent(self):
        self.write_typed_archive([
            ('nested/symlink', tarfile.SYMTYPE, '../event'),
            ('alias', tarfile.LNKTYPE, 'nested/symlink'),
        ])
        self.refuse_before_any_effect('unsafe')

    def test_archive_hardlink_symlink_inode_chain_cannot_escape_at_new_parent(self):
        self.write_typed_archive([
            ('nested/symlink', tarfile.SYMTYPE, '../event'),
            ('nested/first', tarfile.LNKTYPE, 'nested/symlink'),
            ('alias', tarfile.LNKTYPE, 'nested/first'),
        ])
        self.refuse_before_any_effect('unsafe')

    def test_archive_hardlink_regular_inode_and_chain_are_admitted(self):
        self.write_typed_archive([
            ('event', tarfile.REGTYPE, b'telemetry'),
            ('first', tarfile.LNKTYPE, './event'),
            ('nested/second', tarfile.LNKTYPE, 'first'),
        ])
        self.assertEqual(validate_backup(self.root), self.manifest)
        self.run_restore(check=True)
        self.run_restore()

    def test_archive_hardlink_complete_forward_graph_is_admitted(self):
        # Membership proof does not promise that every helper tar implementation
        # can extract each possible forward-link ordering.
        self.write_typed_archive([
            ('first', tarfile.LNKTYPE, 'second'),
            ('second', tarfile.LNKTYPE, 'event'),
            ('event', tarfile.REGTYPE, b'telemetry'),
        ])
        validate_archive(self.archive)

    def test_archive_hardlink_root_relative_target_is_not_link_parent_relative(self):
        self.write_typed_archive([
            ('event', tarfile.REGTYPE, b'telemetry'),
            ('nested/event', tarfile.REGTYPE, b'different telemetry'),
            ('nested/alias', tarfile.LNKTYPE, './event'),
        ])
        validate_archive(self.archive)

    def test_archive_hardlink_safe_parent_normalization_is_admitted(self):
        self.write_typed_archive([
            ('nested', tarfile.DIRTYPE, None),
            ('event', tarfile.REGTYPE, b'telemetry'),
            ('alias', tarfile.LNKTYPE, 'nested/../event'),
        ])
        validate_archive(self.archive)

    def test_archive_hardlink_dangling_symlink_inode_does_not_require_referent(self):
        self.write_typed_archive([
            ('symlink', tarfile.SYMTYPE, 'absent'),
            ('alias', tarfile.LNKTYPE, 'symlink'),
            ('second', tarfile.LNKTYPE, 'alias'),
        ])
        self.assertEqual(validate_backup(self.root), self.manifest)
        self.run_restore(check=True)
        self.run_restore()

    def test_archive_hardlink_symlink_inode_with_non_directory_referent_is_admitted(self):
        self.write_typed_archive([
            ('event', tarfile.REGTYPE, b'telemetry'),
            ('symlink', tarfile.SYMTYPE, 'event/absent'),
            ('alias', tarfile.LNKTYPE, 'symlink'),
        ])
        validate_archive(self.archive)

    def test_archive_hardlink_symlink_inode_rebases_from_safe_alias_parent(self):
        self.write_typed_archive([
            ('nested/symlink', tarfile.SYMTYPE, '../absent'),
            ('other/alias', tarfile.LNKTYPE, 'nested/symlink'),
        ])
        validate_archive(self.archive)

    def test_archive_hardlink_target_through_symlink_parent_is_admitted(self):
        self.write_typed_archive([
            ('directory', tarfile.DIRTYPE, None),
            ('directory/event', tarfile.REGTYPE, b'telemetry'),
            ('symlink', tarfile.SYMTYPE, 'directory'),
            ('alias', tarfile.LNKTYPE, 'symlink/event'),
        ])
        validate_archive(self.archive)

    def test_archive_hardlink_member_beneath_symlink_parent_accepts_both_target_spellings(self):
        for target in ('symlink/event', 'directory/event'):
            with self.subTest(target=target):
                self.write_typed_archive([
                    ('directory', tarfile.DIRTYPE, None),
                    ('symlink', tarfile.SYMTYPE, 'directory'),
                    ('symlink/event', tarfile.REGTYPE, b'telemetry'),
                    ('alias', tarfile.LNKTYPE, target),
                ])
                validate_archive(self.archive)

    def test_archive_hardlink_symlink_inode_beneath_alias_parent_is_admitted(self):
        self.write_typed_archive([
            ('directory', tarfile.DIRTYPE, None),
            ('parent', tarfile.SYMTYPE, 'directory'),
            ('parent/symlink', tarfile.SYMTYPE, '../absent'),
            ('other/alias', tarfile.LNKTYPE, 'directory/symlink'),
        ])
        validate_archive(self.archive)

    def test_archive_hardlink_fifo_inode_is_admitted(self):
        self.write_typed_archive([
            ('agent.log', tarfile.FIFOTYPE, None),
            ('alias.log', tarfile.LNKTYPE, 'agent.log'),
            ('second.log', tarfile.LNKTYPE, 'alias.log'),
        ])
        self.assertEqual(validate_backup(self.root), self.manifest)
        self.run_restore(check=True)
        self.run_restore()

    def test_archive_hardlink_ordered_regular_symlink_fifo_extract_to_same_inodes(self):
        self.write_typed_archive([
            ('event', tarfile.REGTYPE, b'telemetry'),
            ('event.alias', tarfile.LNKTYPE, 'event'),
            ('symlink', tarfile.SYMTYPE, 'absent'),
            ('symlink.alias', tarfile.LNKTYPE, 'symlink'),
            ('agent.log', tarfile.FIFOTYPE, None),
            ('agent.alias.log', tarfile.LNKTYPE, 'agent.log'),
        ])
        validate_archive(self.archive)
        output = self.root / 'tiny-host-tar-output'
        output.mkdir(mode=0o700)
        result = subprocess.run(['tar', '-xzpf', str(self.archive), '-C', str(output)],
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                timeout=5)
        self.assertEqual(result.returncode, 0, result.stderr.decode())
        for original, alias, kind in [('event', 'event.alias', stat.S_IFREG),
                                      ('symlink', 'symlink.alias', stat.S_IFLNK),
                                      ('agent.log', 'agent.alias.log', stat.S_IFIFO)]:
            with self.subTest(original=original):
                first = (output / original).lstat()
                second = (output / alias).lstat()
                self.assertEqual(first.st_ino, second.st_ino)
                self.assertEqual(stat.S_IFMT(second.st_mode), kind)
        self.assertEqual((output / 'event.alias').read_bytes(), b'telemetry')
        self.assertEqual(os.readlink(output / 'symlink.alias'), 'absent')

    def test_device_nodes_are_refused(self):
        with tarfile.open(self.archive, 'w:gz') as tar:
            member = tarfile.TarInfo('device')
            member.type = tarfile.CHRTYPE
            tar.addfile(member)
        with self.assertRaisesRegex(ValueError, 'special'):
            validate_archive(self.archive)

    def test_manifest_archive_path_escape_refuses(self):
        self.manifest['volumes']['clicksec_data'] = '../outside.tar.gz'
        self.save_manifest()
        with self.assertRaises(ValueError):
            validate_backup(self.root)


class BackupFailureTests(unittest.TestCase):
    setUp = RecoveryTests.setUp
    write_tar = RecoveryTests.write_tar
    save_manifest = RecoveryTests.save_manifest
    write_manifest = RecoveryTests.write_manifest
    save_deployment_copy = RecoveryTests.save_deployment_copy
    run_restore = RecoveryTests.run_restore
    refuse_before_any_effect = RecoveryTests.refuse_before_any_effect

    def test_producer_backup_roundtrip_preserves_complete_configuration_and_running_set(self):
        def archive_volume(volume, archive):
            self.assertEqual(volume, 'clicksec_data')
            self.deployment.events.append('archive_volume')
            self.write_tar(archive, [('event', b'original telemetry')])
            return 18

        self.deployment.archive_volume = archive_volume
        previous = Path.cwd()
        try:
            os.chdir(self.root)
            result = backup(self.deployment, self.root / 'output')
        finally:
            os.chdir(previous)
        saved = validate_backup(result)
        self.assertEqual(saved['deployment'], self.deployment.describe())
        self.assertEqual(set(saved['configuration_files']), {
            str(path.resolve()) for path in [*self.deployment.files, self.root / '.env', self.deployment.configuration]
        })
        self.assertEqual(set(saved['files']), {
            'deployment.json', *saved['configuration_files'].values(), *saved['volumes'].values()
        })
        self.deployment.events = []
        restore(self.deployment, result, check=True)
        self.assertNotIn('stop', self.deployment.events)
        self.deployment.events = []
        restore(self.deployment, result)
        self.assertEqual(self.deployment.started_services, saved['deployment']['running'])
        self.assertLess(self.deployment.events.index('assert_stopped'), self.deployment.events.index('overwrite'))
        copy_name = saved['configuration_files'][str(self.deployment.configuration.resolve())]
        (result / copy_name).write_bytes(b'corrupted synthetic configuration')
        for check in (False, True):
            with self.subTest(check=check):
                self.deployment.events = []
                with self.assertRaisesRegex(ValueError, 'checksum'):
                    restore(self.deployment, result, check=check)
                self.assertEqual(self.deployment.events, [])

    def test_producer_records_symlink_spelling_and_off_guest_check_restore_keep_original_identity(self):
        alias = self.root / 'runtime-alias'
        alias.symlink_to(self.deployment.configuration)
        self.deployment.state['services']['app']['mounts'][1]['Source'] = str(alias)
        def archive_volume(_volume, archive):
            self.write_tar(archive, [('event', b'original telemetry')])
            return 18
        self.deployment.archive_volume = archive_volume
        previous = Path.cwd()
        try:
            os.chdir(self.root)
            result = backup(self.deployment, self.root / 'alias-output')
        finally:
            os.chdir(previous)
        saved = validate_backup(result)
        self.assertEqual(saved['configuration_aliases'], {
            str(alias): str(self.deployment.configuration.resolve())
        })
        self.assertNotIn(str(alias), saved['configuration_files'])
        self.assertEqual(saved['deployment'], self.deployment.describe())
        self.deployment.events = []
        restore(self.deployment, result, check=True)
        self.assertNotIn('stop', self.deployment.events)
        self.deployment.events = []
        restore(self.deployment, result)
        self.assertEqual(self.deployment.started_services, saved['deployment']['running'])
        self.assertLess(self.deployment.events.index('assert_stopped'), self.deployment.events.index('overwrite'))

    def test_too_little_space_is_refused_before_anything_is_stopped(self):
        self.deployment.files = []
        self.addCleanup(os.chdir, Path.cwd())
        os.chdir(self.root)
        volumes = len(self.manifest['volumes'])
        for free, refused in ((1024 * volumes * 11 // 10 - 1, True), (2**40, False)):
            self.deployment.events = []
            usage = type('Usage', (), {'free': free})
            self.deployment.archive_volume = lambda *_: (_ for _ in ()).throw(RuntimeError('copying'))
            with patch('recovery.shutil.disk_usage', return_value=usage), \
                    self.assertRaisesRegex(Exception, 'Nothing was stopped' if refused else 'copying'):
                backup(self.deployment, self.root / 'output')
            self.assertEqual('stop' in self.deployment.events, not refused)
            self.assertEqual(list((self.root / 'output').iterdir()), [])

    def test_failed_count_lets_the_event_database_merge_again(self):
        self.deployment.files = []
        self.addCleanup(os.chdir, Path.cwd())
        os.chdir(self.root)
        with patch('recovery_events.contents', side_effect=RuntimeError('out of memory')), \
                patch('recovery_events.start_merges') as start_merges, \
                patch('recovery_database.hold_expiry') as hold_expiry, \
                self.assertRaisesRegex(RuntimeError, 'out of memory'):
            backup(self.deployment, self.root / 'output')
        start_merges.assert_called_once()
        self.assertEqual([call.kwargs for call in hold_expiry.call_args_list], [{}, {'hold': False}])
        self.assertEqual(self.deployment.events[-1], 'start')

    def test_copy_failure_recovers_original_running_services_and_has_no_complete_manifest(self):
        self.deployment.files = []
        def failed_copy(volume, archive):
            raise RuntimeError('copy failed')
        self.deployment.archive_volume = failed_copy
        previous = Path.cwd()
        try:
            os.chdir(self.root)
            with self.assertRaisesRegex(RuntimeError, 'copy failed'):
                backup(self.deployment, self.root / 'output')
        finally:
            os.chdir(previous)
        self.assertIn('start', self.deployment.events)
        self.assertEqual(list((self.root / 'output').rglob('manifest.json')), [])

    def test_backup_refuses_configuration_changed_during_copy(self):
        protected = self.root / 'rotating-secret'
        protected.write_bytes(b'old credential')
        source_hash = hashlib.sha256(protected.read_bytes()).hexdigest()
        self.deployment.files = [protected]
        original_describe = self.deployment.describe

        def describe():
            state = original_describe()
            state['services']['app']['mounts'].append({
                'Type': 'bind',
                'Source': str(protected.resolve()),
                'Destination': '/run/clicksec/rotating-secret',
                'RW': False,
                'sha256': source_hash,
            })
            return state

        def copy_configuration(source, destination):
            destination.write_bytes(b'new credential' if source == protected else source.read_bytes())

        def archive_volume(_volume, archive):
            self.deployment.events.append('archive_volume')
            self.write_tar(archive, [('event', b'original telemetry')])
            return 18

        self.deployment.describe = describe
        self.deployment.copy_configuration = copy_configuration
        self.deployment.archive_volume = archive_volume
        previous = Path.cwd()
        try:
            os.chdir(self.root)
            with self.assertRaisesRegex(ValueError, 'changed while it was copied'):
                backup(self.deployment, self.root / 'output')
        finally:
            os.chdir(previous)

        self.assertNotIn('stop', self.deployment.events)
        self.assertNotIn('archive_volume', self.deployment.events)
        self.assertEqual(list((self.root / 'output').rglob('manifest.json')), [])

    def test_backup_uses_deployment_copy_for_runtime_owned_configuration(self):
        protected = self.root / 'runtime-secret'
        protected.write_bytes(b'protected preview credential')
        protected.chmod(0)
        self.deployment.files = [protected]

        def copy_configuration(source, destination):
            if source == protected.resolve():
                self.deployment.events.append('copy_configuration')
                destination.write_bytes(b'protected preview credential')
            else:
                destination.write_bytes(source.read_bytes())

        def archive_volume(volume, archive):
            self.write_tar(archive, [('event', b'original telemetry')])
            return 18

        self.deployment.copy_configuration = copy_configuration
        self.deployment.configuration_sha256 = lambda source: hashlib.sha256(
            b'protected preview credential' if source == protected.resolve() else source.read_bytes(),
        ).hexdigest()
        self.deployment.archive_volume = archive_volume
        previous = Path.cwd()
        try:
            os.chdir(self.root)
            result = backup(self.deployment, self.root / 'output')
        finally:
            os.chdir(previous)

        self.assertIn('copy_configuration', self.deployment.events)
        manifest = json.loads((result / 'manifest.json').read_text())
        saved = result / manifest['configuration_files'][str(protected.resolve())]
        self.assertEqual(saved.read_bytes(), b'protected preview credential')



class LockTests(unittest.TestCase):
    def test_same_project_is_locked_across_working_directories(self):
        project = 'recovery-test-' + uuid.uuid4().hex
        module_path = str(Path(__file__).resolve().parents[1])
        with tempfile.TemporaryDirectory() as other, lock(project):
            code = 'import sys;sys.path.insert(0,sys.argv[1]);from recovery import lock;with_lock=lock(sys.argv[2]);with_lock.__enter__()'
            result = subprocess.run([sys.executable, '-c', code, module_path, project],
                                    cwd=other, capture_output=True)
            self.assertNotEqual(result.returncode, 0, 'a second checkout acquired the same deployment')

    def test_invalid_project_refuses_before_creating_lock(self):
        with self.assertRaises(ValueError):
            with lock('../../outside'):
                pass


class StartupTests(unittest.TestCase):
    def test_databases_are_healthy_before_app_and_collectors_start(self):
        deployment = Deployment.__new__(Deployment)
        deployment.ids = {s: s for s in ['db', 'ch-server', 'rustfs', 'app', 'otel-collector', 'otel-collector-edge']}
        checked = set()

        def docker(args):
            if args[0] == 'start':
                if any(s in args for s in ['app', 'otel-collector', 'otel-collector-edge']):
                    self.assertTrue({'db', 'ch-server', 'rustfs'} <= checked,
                                    'collector migration must wait for healthy databases')
                if 'otel-collector' in args or 'otel-collector-edge' in args:
                    self.assertIn('app', checked)
            if args[0] == 'inspect':
                checked.update(args[1:])
                return json.dumps([{'State': {'Running': True, 'Health': {'Status': 'healthy'}}}
                                   for _ in args[1:]]).encode()
            return b''

        deployment.docker = docker
        deployment.start(list(deployment.ids))


class ConfigurationFileTests(unittest.TestCase):
    def test_reference_env_is_the_compose_project_env_from_any_working_directory(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            project, elsewhere = root / 'project', root / 'elsewhere'
            project.mkdir()
            elsewhere.mkdir()
            for name in ('docker-compose.yml', 'docker-compose.reference.yml', '.env'):
                (project / name).write_text(name)
            (elsewhere / '.env').write_text('unrelated')
            deployment = Deployment.__new__(Deployment)
            deployment.files = [project / 'docker-compose.yml', project / 'docker-compose.reference.yml']
            state = {'compose': {'services': {'app': {'environment': {}}}}}
            previous = Path.cwd()
            try:
                os.chdir(elsewhere)
                required = deployment.configuration_files(state)
            finally:
                os.chdir(previous)
            self.assertEqual(required, {
                (project / 'docker-compose.yml').resolve(),
                (project / 'docker-compose.reference.yml').resolve(),
                (project / '.env').resolve(),
            })


class HelperTests(unittest.TestCase):
    def test_default_helper_is_carried_by_the_release_bundle(self):
        deployment = Deployment.__new__(Deployment)
        deployment.containers = lambda: []
        calls = []

        def docker(args):
            calls.append(args)
            return json.dumps([{'Id': 'sha256:app'}]).encode()

        deployment.docker = docker
        with patch.dict(os.environ, {}, clear=True):
            deployment.check_helper()

        self.assertEqual(calls, [['image', 'inspect', 'clicksec-reference/app:local']])
        self.assertEqual(deployment.helper, 'sha256:app')


class HelperLogTests(unittest.TestCase):
    def test_docker_keeps_no_log_of_what_a_helper_prints(self):
        """The output of a helper is the data itself, with the key store in it."""
        deployment = Deployment.__new__(Deployment)
        deployment.helper = 'helper'
        with tempfile.TemporaryDirectory() as temporary:
            tools = Path(temporary)
            (tools / 'docker').write_text('#!/bin/sh\necho "$@" >> "$0.calls"\necho 1 2 3 4\n')
            (tools / 'docker').chmod(0o755)
            with patch.dict(os.environ, {'PATH': temporary + ':/usr/bin:/bin'}):
                deployment.volume_bytes('volume')
                deployment.archive_volume('volume', tools / 'archive')
            calls = (tools / 'docker.calls').read_text().splitlines()
        self.assertEqual(len(calls), 2)
        for call in calls:
            self.assertTrue(call.startswith('run --log-driver none '), call)


if __name__ == '__main__':
    unittest.main()
