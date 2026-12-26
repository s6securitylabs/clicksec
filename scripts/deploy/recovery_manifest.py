"""Validate a complete recovery set before any deployment mutation."""
import base64
import hashlib
import json
from datetime import datetime
from pathlib import Path, PurePosixPath
import posixpath
import re
import tarfile

KEYSTORE = '/var/lib/clicksec/keystore'
# Version 3 is a backup by hand, 4 a copy of a running install. With a folder of settings in
# it, they are 5 and 6, so that older programs refuse them instead of restoring half of it.
WITH_FOLDERS = {3: 5, 4: 6}


def sha256(path):
    digest = hashlib.sha256()
    with path.open('rb') as source:
        for chunk in iter(lambda: source.read(1024 * 1024), b''):
            digest.update(chunk)
    return digest.hexdigest()


def safe_path(name):
    path = PurePosixPath(name)
    return not path.is_absolute() and '..' not in path.parts


def validate_archive(path):
    members = {}
    with tarfile.open(path, 'r:gz') as archive:
        for member in archive:
            name = posixpath.normpath(member.name)
            if not safe_path(member.name) or name in members:
                raise ValueError('unsafe archive path or duplicate member')
            members[name] = member
            if member.issym() or member.islnk():
                if PurePosixPath(member.linkname).is_absolute():
                    raise ValueError('unsafe archive link')
            elif not (member.isfile() or member.isdir() or member.isfifo()):
                raise ValueError('unsafe archive special file')

    lookup = dict(members)

    def inode(member, depth=0, building_index=False):
        if depth > 40:
            raise ValueError('unsafe archive link cycle')
        if not member.islnk():
            return member
        # Hard links clone the final inode, including a symlink or FIFO. Only
        # intermediate directory symlinks are dereferenced in the root-relative
        # target path; the final symlink's referent need not exist.
        raw_parts = member.linkname.split('/')
        # Keep raw symlink-aware confinement even when tar normalizes cancelled
        # components before looking up the archived inode. A trailing slash or
        # final dot still requires the remaining final component to be a directory.
        resolve(raw_parts, depth=depth + 1, follow_final=False,
                building_index=building_index)
        target_parts = posixpath.normpath(member.linkname).split('/')
        if raw_parts[-1] in ('', '.', '..'):
            target_parts.append('')
        target = '/'.join(resolve(target_parts, depth=depth + 1,
                                  follow_final=False, building_index=building_index,
                                  require_directory_parents=True))
        linked = lookup.get(target)
        if linked is None:
            if building_index:
                return None
            raise ValueError('archive hard link has no archived target inode')
        linked = inode(linked, depth + 1, building_index)
        if linked is not None and linked.isdir():
            raise ValueError('archive hard link targets a directory inode')
        return linked

    def resolve(parts, base=None, depth=0, follow_final=True, building_index=False,
                require_directory_parents=False):
        if depth > 40:
            raise ValueError('unsafe archive link cycle')
        result = list(base or [])
        for index, part in enumerate(parts):
            if part in ('', '.'):
                continue
            if part == '..':
                if not result:
                    raise ValueError('unsafe archive link escape')
                result.pop()
                continue
            key = '/'.join([*result, part])
            member = lookup.get(key)
            if member is not None and (follow_final or index != len(parts) - 1):
                member = inode(member, depth, building_index)
            if (member is not None and member.issym()
                    and (follow_final or index != len(parts) - 1)):
                # A hard link to this symlink carries the same link text, whose
                # relative meaning changes at the hard link's own parent.
                result = resolve(member.linkname.split('/'), result, depth + 1,
                                 building_index=building_index,
                                 require_directory_parents=require_directory_parents)
                if require_directory_parents and index != len(parts) - 1:
                    referent = lookup.get('/'.join(result))
                    if referent is not None:
                        referent = inode(referent, depth + 1, building_index)
                    if referent is not None and not referent.isdir():
                        raise ValueError('archive hard link traverses a non-directory inode')
            else:
                if (require_directory_parents and member is not None
                        and index != len(parts) - 1 and not member.isdir()):
                    raise ValueError('archive hard link traverses a non-directory inode')
                result.append(part)
        return result

    # Preserve lexical names as well as destinations under directory aliases.
    # Index parents without following the final inode. A hard-link alias may
    # itself clone a directory symlink, so resolve the index to a fixed point.
    for _ in range(41):
        destinations = {}
        for name, member in members.items():
            parts = name.split('/')
            parent = resolve(parts[:-1], building_index=True)
            destinations['/'.join([*parent, parts[-1]])] = member
        updated = {**members, **destinations}
        if updated == lookup:
            break
        lookup = updated
    else:
        raise ValueError('unsafe archive link cycle')

    for name, member in members.items():
        linked = inode(member) if member.islnk() else member
        if linked.issym():
            # Check each lexical link's own text even if a derived destination
            # masks its name. Cloned symlinks rebase at the hard link's parent.
            parent = resolve(name.split('/')[:-1])
            resolve(linked.linkname.split('/'), parent, depth=1)
        resolve(name.split('/'))


def volume_names(deployment):
    return {mount['Name'] for service in deployment['services'].values()
            for mount in service['mounts'] if mount['Type'] == 'volume'}


def read_json(path):
    def unique_keys(pairs):
        result = {}
        for key, value in pairs:
            if key in result:
                raise ValueError('duplicate recovery JSON key')
            result[key] = value
        return result

    def reject_constant(_value):
        raise ValueError('non-finite recovery JSON value')

    return json.loads(path.read_text(), object_pairs_hook=unique_keys,
                      parse_constant=reject_constant)


def valid_checksum(value):
    return isinstance(value, str) and re.fullmatch(r'[0-9a-f]{64}', value) is not None


def absolute_path(value):
    # Compare recorded paths without consulting the original host filesystem:
    # an off-guest backup must be verifiable without those files being present.
    return (isinstance(value, str) and value.startswith('/') and value != '/'
            and '\0' not in value and not value.startswith('//')
            and posixpath.normpath(value) == value)


def string_list(value):
    return isinstance(value, list) and all(isinstance(item, str) for item in value)


def folder_entries(data):
    """Read a copied folder of settings: [{path, mode, uid, gid, and data for a file}], parents first."""
    wrong = ValueError('a folder of settings in this backup is damaged')
    try:
        entries = json.loads(data)['folder']
        folders = set()
        for index, entry in enumerate(entries):
            path = entry['path']
            if (not isinstance(path, str) or '\0' in path or posixpath.normpath(path) != path
                    or path.startswith(('/', '../')) or path == '..' or (path == '.') != (index == 0)):
                raise wrong
            if index and (posixpath.dirname(path) or '.') not in folders:
                raise wrong
            if any(type(entry[key]) is not int or entry[key] < 0 for key in ('mode', 'uid', 'gid')) \
                    or entry['mode'] > 0o7777:
                raise wrong
            if 'data' in entry:
                base64.b64decode(entry['data'], validate=True)
            else:
                folders.add(path)
        if '.' not in folders or len({entry['path'] for entry in entries}) != len(entries):
            raise wrong
    except (KeyError, TypeError, ValueError):
        raise wrong from None
    return entries


def folder_sources(deployment):
    """The folders of the host that services use, as Docker names them."""
    return {mount['Source'] for service in deployment['services'].values()
            for mount in service['mounts'] if mount.get('folder')}


def version_for(version, deployment):
    return WITH_FOLDERS[version] if folder_sources(deployment) else version


def validate_deployment(deployment):
    if not isinstance(deployment, dict):
        raise ValueError('deployment metadata must be an object')
    project = deployment.get('project')
    if not isinstance(project, str) or not re.fullmatch(r'[a-z0-9][a-z0-9_-]*', project):
        raise ValueError('invalid deployment project metadata')
    if not isinstance(deployment.get('compose'), dict):
        raise ValueError('deployment Compose configuration required')
    services = deployment.get('services')
    if not isinstance(services, dict) or not services:
        raise ValueError('deployment services required')
    running = deployment.get('running')
    if (not string_list(running) or len(set(running)) != len(running)
            or not set(running) <= set(services)):
        raise ValueError('saved running services must be unique recorded services')
    for name, service in services.items():
        if (not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_.-]*', name)
                or not isinstance(service, dict)):
            raise ValueError('invalid deployment service metadata')
        image = service.get('image')
        if (not isinstance(image, str) or not re.fullmatch(r'sha256:[0-9a-f]{64}', image)
                or not string_list(service.get('environment'))):
            raise ValueError('deployment service image and environment required')
        for field in ('entrypoint', 'command'):
            if field not in service or (service[field] is not None and not string_list(service[field])):
                raise ValueError('invalid deployment service ' + field)
        mounts = service.get('mounts')
        if not isinstance(mounts, list):
            raise ValueError('deployment service mounts required')
        for mount in mounts:
            if (not isinstance(mount, dict)
                    or mount.get('Type') not in ('volume', 'bind', 'tmpfs')
                    or not isinstance(mount.get('Destination'), str)
                    or not mount['Destination'].startswith('/')
                    or '\0' in mount['Destination']
                    or not isinstance(mount.get('RW'), bool)):
                raise ValueError('invalid deployment service mount metadata')
            if mount['Type'] == 'volume':
                volume = mount.get('Name')
                if (not isinstance(volume, str)
                        or not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_.-]*', volume)):
                    raise ValueError('invalid deployment volume metadata')
            elif mount['Type'] == 'bind':
                if not absolute_path(mount.get('Source')):
                    raise ValueError('invalid configuration bind source')
                if 'sha256' in mount:
                    if not valid_checksum(mount['sha256']):
                        raise ValueError('invalid configuration bind checksum')
                elif mount['Source'] != '/dev/null':
                    raise ValueError('configuration file bind checksum required')
                if 'folder' in mount and (mount['folder'] is not True or mount['RW'] or 'sha256' not in mount):
                    raise ValueError('invalid configuration folder bind')


def validate_backup(root):
    path = root / 'manifest.json'
    if path.is_symlink() or not path.is_file():
        raise ValueError('complete version 2 or 3 manifest required; legacy backups are partial')
    manifest = read_json(path)
    if not isinstance(manifest, dict):
        raise ValueError('complete version 2 or 3 manifest must be an object')
    if type(manifest.get('version')) is not int or manifest['version'] not in (2, 3, 5):
        raise ValueError('complete version 2 or 3 manifest required')
    created = manifest.get('created')
    if not isinstance(created, str) or not re.fullmatch(r'[0-9]{8}T[0-9]{12}Z', created):
        raise ValueError('manifest creation timestamp required')
    try:
        datetime.strptime(created, '%Y%m%dT%H%M%S%fZ')
    except ValueError as error:
        raise ValueError('invalid manifest creation timestamp') from error
    validate_deployment(manifest.get('deployment'))
    volumes = manifest.get('volumes')
    if not isinstance(volumes, dict) or not all(isinstance(name, str) for name in volumes.values()):
        raise ValueError('backup volume map required')
    if set(volumes) != volume_names(manifest['deployment']):
        raise ValueError('backup volume coverage does not match deployment')
    if len(set(volumes.values())) != len(volumes):
        raise ValueError('duplicate volume archive')
    if any(not re.fullmatch(r'volume-[0-9]+\.tar\.gz', name) for name in volumes.values()):
        raise ValueError('unsafe backup volume filename')
    configurations = manifest.get('configuration_files')
    if not isinstance(configurations, dict) or not configurations:
        raise ValueError('configuration file map required')
    for source, name in configurations.items():
        if (not absolute_path(source) or not isinstance(name, str)
                or not re.fullmatch(r'configuration-[0-9]+', name)):
            raise ValueError('unsafe configuration source or backup filename')
    if len(set(configurations.values())) != len(configurations):
        raise ValueError('duplicate configuration copy')
    aliases = manifest.get('configuration_aliases', {})
    if not isinstance(aliases, dict):
        raise ValueError('configuration aliases must be an object')
    bind_sources = {mount['Source']
                    for service in manifest['deployment']['services'].values()
                    for mount in service['mounts']
                    if mount['Type'] == 'bind' and 'sha256' in mount}
    for source, target in aliases.items():
        if (not absolute_path(source) or not absolute_path(target)
                or source not in bind_sources or source in configurations
                or target not in configurations):
            raise ValueError('configuration alias must bind a recorded source to a protected copy')
    if manifest['version'] != 2:
        validate_new_host_facts(manifest)
    files = manifest.get('files')
    if not isinstance(files, dict):
        raise ValueError('backup files checksum map required')
    expected_files = set(volumes.values()) | set(configurations.values()) | {'deployment.json'}
    if set(files) != expected_files:
        raise ValueError('backup file coverage must include deployment and all configuration copies')
    for name, checksum in files.items():
        if not re.fullmatch(r'(volume-[0-9]+\.tar\.gz|configuration-[0-9]+|deployment\.json)', name):
            raise ValueError('unsafe backup filename')
        if not valid_checksum(checksum):
            raise ValueError('invalid backup checksum')
        path = root / name
        if path.is_symlink() or not path.is_file():
            raise ValueError('missing backup file or checksum')
        if sha256(path) != checksum:
            raise ValueError('backup checksum mismatch: ' + name)
    saved_deployment = read_json(root / 'deployment.json')
    # Object member order and whitespace may differ, but JSON value types and
    # all recorded identity/configuration fields must match exactly.
    if json.dumps(saved_deployment, sort_keys=True) != json.dumps(manifest['deployment'], sort_keys=True):
        raise ValueError('saved deployment copy does not match manifest deployment')
    for service in manifest['deployment']['services'].values():
        for mount in service['mounts']:
            if mount['Type'] != 'bind' or 'sha256' not in mount:
                continue
            source = aliases.get(mount['Source'], mount['Source'])
            name = configurations.get(source)
            if name is None or files[name] != mount['sha256']:
                raise ValueError('configuration bind source or checksum does not match protected copy')
            if mount.get('folder'):
                folder_entries((root / name).read_bytes())
    for name in volumes.values():
        validate_archive(root / name)
    if manifest['version'] != 2:
        validate_keys(root, manifest)
    return manifest


PIECE = re.compile(r'[0-9a-f]{64}')
PART = re.compile(r'store/[0-9a-f]{3}/[0-9a-f-]{36}/[^/]+_\d+_\d+_\d+(_\d+)?')


def validate_running(manifest, pieces):
    """Check the list of a copy that was made without stopping (version 4, or 6 with folders)."""
    if not isinstance(manifest, dict) or manifest.get('version') not in (4, WITH_FOLDERS[4]):
        raise ValueError('this copy was made by another version of ClickSec recovery')
    validate_deployment(manifest.get('deployment'))
    configurations = manifest['configuration_files']
    if (not configurations or not all(absolute_path(path) for path in configurations)
            or not all(re.fullmatch(r'configuration-[0-9]+', name) for name in configurations.values())
            or set(manifest['configuration_data']) != set(configurations.values())):
        raise ValueError('the settings files in this copy are not complete')
    aliases = manifest.get('configuration_aliases', {})
    for source in folder_sources(manifest['deployment']):
        name = configurations.get(aliases.get(source, source))
        if name is None:
            raise ValueError('the settings files in this copy are not complete')
        folder_entries(base64.b64decode(manifest['configuration_data'][name]))
    events, database, trees = manifest['events'], manifest['database'], manifest['trees']
    held = [events['volume'], database['volume'], *trees, *manifest['left_out']]
    if len(set(held)) != len(held) or set(held) != volume_names(manifest['deployment']):
        raise ValueError('this copy does not cover all volumes')
    if not all(PART.fullmatch(path) and '..' not in path.split('/') for path in events['parts']):
        raise ValueError('unsafe path in this copy')
    needed = [events['definitions'], *(part['piece'] for part in events['parts'].values()),
              *(piece for _name, piece in database['pieces']),
              *(piece for tree in trees.values() for piece in tree['pieces'])]
    if not all(PIECE.fullmatch(name) for name in needed) or not set(needed) <= pieces:
        raise ValueError('this copy does not name all its pieces')
    validate_new_host_facts({**manifest, 'volumes': dict.fromkeys(held),
                             'secret_key_ids': database['secretKeyIds']})


def validate_new_host_facts(manifest):
    """What a machine without the original install needs, since version 3."""
    services = set(manifest['deployment']['services'])
    images = manifest.get('images')
    if not isinstance(images, dict) or set(images) != services:
        raise ValueError('backup image records do not match its services')
    for image in images.values():
        if (not isinstance(image, dict) or not valid_checksum(image.get('layers'))
                or not all(isinstance(image.get(key), str)
                           for key in ('id', 'reference', 'version', 'revision'))):
            raise ValueError('invalid backup image record')
    sizes = manifest.get('volume_bytes')
    if (not isinstance(sizes, dict) or set(sizes) != set(manifest['volumes'])
            or any(type(size) is not int or size < 0 for size in sizes.values())):
        raise ValueError('backup volume sizes do not match its volumes')
    access = manifest.get('configuration_access')
    if (not isinstance(access, dict) or set(access) != set(manifest['configuration_files'])
            or any(not isinstance(item, list) or len(item) != 3
                   or any(type(value) is not int or value < 0 for value in item)
                   for item in access.values())):
        raise ValueError('backup settings file permissions are missing')
    for name in ('database', 'events'):
        contents = manifest.get('contents', {}).get(name)
        if contents is not None and not isinstance(contents, dict):
            raise ValueError('invalid backup contents record')
    if not string_list(manifest.get('secret_key_ids')):
        raise ValueError('backup must list the keys its stored secrets use')


def validate_keys(root, manifest):
    """Refuse a backup whose stored secrets could never be read again."""
    volume = next((mount['Name'] for mount in manifest['deployment']['services']
                   .get('app', {}).get('mounts', [])
                   if mount['Destination'] == KEYSTORE and mount['Type'] == 'volume'), None)
    if volume is None:
        if manifest['secret_key_ids']:
            raise ValueError('encryption keys are missing from the backup')
        return
    with tarfile.open(root / manifest['volumes'][volume], 'r:gz') as archive:
        members = {posixpath.normpath(member.name): member for member in archive}
        if 'manifest.json' not in members:
            raise ValueError('encryption keys are missing from the backup')
        records = json.load(archive.extractfile(members['manifest.json']))['keys']
    files = {name for name, member in members.items() if member.isfile() and member.size}
    usable = {key['id'] for key in records
              if key['privateFile'] in files and key['publicFile'] in files}
    needed = {key['id'] for key in records if key['state'] in ('active', 'pending', 'retired')}
    if not needed | set(manifest['secret_key_ids']) <= usable:
        raise ValueError('an encryption key that is still needed is missing from the backup')


def same_configuration(saved, current):
    # Running state is restored from the backup, not required to match: recovery
    # must work when the current deployment is stopped or unhealthy.
    return {k: v for k, v in saved.items() if k != 'running'} == {
        k: v for k, v in current.items() if k != 'running'}
