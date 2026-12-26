#!/usr/bin/env python3
"""Collect stopped-image notices and project pinned metadata for offline matching.

This reads license files beneath fixed documentation roots only. It never starts
an image, reads image environment/configuration, or invokes a registry scanner.
The PURL projection is an input to a real matcher, not a vulnerability result.
"""
import argparse
import hashlib
import json
from pathlib import Path, PurePosixPath
import re
import subprocess
import tarfile
from urllib.parse import quote
import uuid

IMAGE_ID = re.compile(r'sha256:[0-9a-f]{64}\Z')
ROOTS = ('/usr/share/doc', '/usr/share/licenses', '/usr/share/common-licenses', '/licenses',
         '/app/node_modules', '/app/packages/api/node_modules', '/app/packages/app/node_modules',
         '/app/packages/common-utils/node_modules')
LICENSE_NAME = re.compile(r'(?:licen[sc]e|notice|copying|copyright)(?:[._-][A-Za-z0-9_-]+)*', re.I)
COMMON = re.compile(r'(?:GPL|LGPL|GFDL|Apache|Artistic|BSD|MPL|CC0|Expat|MIT)(?:[-.][A-Za-z0-9]+)*')
LIMIT = 16 * 1024 * 1024


def sha256(content):
    return hashlib.sha256(content).hexdigest()


def allowed_notice(root, member):
    path = PurePosixPath(member)
    if root not in ROOTS or path.is_absolute() or '..' in path.parts or not path.parts:
        return False
    if path.parts[0] != PurePosixPath(root).name:
        return False
    if any(p.startswith('.') or re.fullmatch(r'(?:secrets?|credentials?|private|auth|cookies?|keystore)', p, re.I) for p in path.parts):
        return False
    return bool(LICENSE_NAME.fullmatch(path.name) or
                (root == '/usr/share/common-licenses' and COMMON.fullmatch(path.name)))


def read_notices(stream, root):
    notices, links = [], []
    with tarfile.open(fileobj=stream, mode='r|') as archive:
        for member in archive:
            if not allowed_notice(root, member.name):
                continue
            path = str(PurePosixPath(root).parent / member.name)
            if member.issym() or member.islnk():
                links.append({'path': path, 'target': member.linkname, 'status': 'UNRESOLVED_LINK'})
                continue
            if not member.isfile():
                continue
            if member.size > LIMIT:
                raise ValueError('license file exceeds explicit bound')
            with archive.extractfile(member) as source:
                content = source.read(LIMIT + 1)
            if len(content) != member.size or len(content) > LIMIT:
                raise ValueError('license file length mismatch')
            # Retain exact bytes in content-addressed files; no lossy license text.
            notices.append({'path': path, 'sha256': sha256(content), 'bytes': len(content), 'content': content})
    return notices, links


def collect_image_notices(image_id, destination):
    if not IMAGE_ID.fullmatch(image_id):
        raise ValueError('an exact local image ID is required')
    destination = Path(destination)
    destination.mkdir(parents=True, exist_ok=False, mode=0o700)
    receipts = []
    def docker(args, required=True):
        r = subprocess.run(['docker', *args], stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        receipts.append({'command': ['docker', *args], 'exit': r.returncode,
                         'stdout': r.stdout.decode(), 'stderr': r.stderr.decode()})
        if required and r.returncode:
            raise RuntimeError('local Docker metadata operation failed')
        return r
    container = None
    result = {'imageId': image_id, 'method': 'stopped-network-none-documentation-only-copy',
              'licenseTexts': [], 'unresolvedLinks': [], 'receipts': receipts,
              'status': 'COLLECTING', 'containerRemoved': False,
              'anonymousVolumesRemoved': False, 'cleanupStatus': 'NOT_REQUIRED'}
    try:
        identity = docker(['image', 'inspect', '--format', '{{.Id}} {{.Os}}/{{.Architecture}}', image_id])
        if identity.stdout.decode().strip() != image_id + ' linux/amd64':
            raise ValueError('local image identity/platform mismatch')
        container = docker(['create', '--pull', 'never', '--network', 'none', '--read-only',
                            '--name', 'clicksec-notices-' + uuid.uuid4().hex,
                            '--entrypoint', '/bin/true', image_id]).stdout.decode().strip()
        if not re.fullmatch('[0-9a-f]{64}', container):
            raise ValueError('invalid owned container ID')
        result['containerId'] = container
        mounts = docker(['inspect', '--format', '{{range .Mounts}}{{if eq .Type "volume"}}{{println .Name}}{{end}}{{end}}', container])
        result['anonymousVolumes'] = mounts.stdout.decode().split()
        for root in ROOTS:
            command = ['docker', 'cp', container + ':' + root, '-']
            error_name = root.strip('/').replace('/', '-') + '.stderr'
            with (destination / error_name).open('wb') as error:
                process = subprocess.Popen(command, stdout=subprocess.PIPE, stderr=error)
                result['activeChild'] = {'pid': process.pid, 'command': command}
                (destination / 'ownership.json').write_text(json.dumps(result, indent=2) + '\n')
                parse_failure = None
                try:
                    try:
                        notices, links = read_notices(process.stdout, root)
                    except tarfile.ReadError:
                        notices, links = [], []
                        if process.wait() == 0:
                            raise ValueError('successful copy returned invalid tar metadata')
                except Exception as failure:
                    parse_failure = {'type': type(failure).__name__, 'message': str(failure)}
                    raise
                finally:
                    if process.poll() is None:
                        # Consume only archive transport; remaining bytes are not inspected.
                        for _ in iter(lambda: process.stdout.read(1024 * 1024), b''):
                            pass
                    code = process.wait()
                    process.stdout.close()
                    receipt = {'command': command, 'pid': process.pid, 'exit': code,
                               'stderrFile': error_name}
                    if parse_failure:
                        receipt['parseFailure'] = parse_failure
                    receipts.append(receipt)
                    result.pop('activeChild', None)
                if code:
                    result.setdefault('missingRoots', []).append(root)
                    continue
            for notice in notices:
                content = notice.pop('content')
                file = destination / (notice['sha256'] + '.license')
                if not file.exists():
                    file.write_bytes(content)
                result['licenseTexts'].append(notice)
            result['unresolvedLinks'].extend(links)
        result['status'] = 'COLLECTED_WITH_EXPLICIT_GAPS'
    except Exception as failure:
        result['status'] = 'COLLECTION_FAILED'
        result['collectionFailure'] = {'type': type(failure).__name__, 'message': str(failure)}
        raise
    finally:
        try:
            if container and re.fullmatch('[0-9a-f]{64}', container):
                result['cleanupStatus'] = 'IN_PROGRESS'
                docker(['rm', '-v', container])
                result['containerRemoved'] = True
                if 'anonymousVolumes' not in result:
                    raise RuntimeError('owned anonymous volumes were not inventoried')
                checks = []
                result['volumeCleanupChecks'] = checks
                for volume in result.get('anonymousVolumes', []):
                    inspected = docker(['volume', 'inspect', '--format', '{{.Name}}', volume], required=False)
                    # A daemon/permission failure is not evidence of removal. Accept
                    # only a complete missing-volume diagnostic naming this volume.
                    absent = inspected.returncode != 0 and not inspected.stdout.strip() and inspected.stderr.decode().strip() in (
                        f'Error response from daemon: get {volume}: no such volume',
                        f'Error response from daemon: No such volume: {volume}',
                        f'Error: No such volume: {volume}',
                    )
                    checks.append({'name': volume, 'status': 'REMOVED' if absent else
                                   ('PRESENT' if inspected.returncode == 0 else 'UNKNOWN'),
                                   'receiptIndex': len(receipts) - 1})
                result['anonymousVolumesRemoved'] = all(check['status'] == 'REMOVED' for check in checks)
                if not result['anonymousVolumesRemoved']:
                    raise RuntimeError('owned anonymous volume removal could not be verified')
                result['cleanupStatus'] = 'COMPLETE'
        except Exception as failure:
            result['cleanupStatus'] = 'FAILED'
            result['cleanupFailure'] = {'type': type(failure).__name__, 'message': str(failure)}
            if result['status'] != 'COLLECTION_FAILED':
                result['status'] = 'CLEANUP_FAILED'
                raise
            # Preserve the collection exception when cleanup also fails.
        finally:
            (destination / 'notices.json').write_text(json.dumps(result, indent=2) + '\n')
    return result


def go_modules(binary):
    """Use actual encoded module versions, including replacement versions."""
    modules = []
    for line in binary['buildInfo'].splitlines():
        fields = line.strip().split('\t')
        if len(fields) >= 3 and fields[0] in ('dep', 'mod'):
            modules.append({'name': fields[1], 'version': fields[2]})
        elif len(fields) >= 3 and fields[0] == '=>':
            if not modules:
                raise ValueError('Go replacement without original module')
            modules[-1]['replaced'] = dict(modules[-1])
            modules[-1].update(name=fields[1], version=fields[2])
    toolchain = binary.get('toolchain', '')
    if re.fullmatch(r'go\d+\.\d+\.\d+', toolchain):
        modules.append({'name': 'stdlib', 'version': toolchain[2:]})
    return modules


def inventory_purls(image):
    rows, omitted = [], []
    def add(kind, package, path, namespace=None, qualifiers=None):
        name, version = package.get('name'), package.get('version')
        if not isinstance(name, str) or not isinstance(version, str) or not name or not version or version == '(devel)':
            omitted.append({'path': path, 'name': name, 'version': version, 'reason': 'no exact released name/version'})
            return
        if re.search(r'[\x00-\x20\x7f]', name + version):
            raise ValueError('unsafe package name/version')
        url = 'pkg:' + kind + '/' + (namespace + '/' if namespace else '') + quote(name, safe='/') + '@' + quote(version, safe='')
        if qualifiers:
            url += '?' + '&'.join(k + '=' + quote(v, safe='') for k, v in sorted(qualifiers.items()))
        rows.append({'purl': url, 'path': path})
    for package in image['nodePackages']:
        add('npm', package, package['path'])
    for metadata in image['osPackages']:
        kind = 'apk' if metadata['path'] == 'lib/apk/db/installed' else 'deb'
        for package in metadata['packages']:
            if kind == 'deb' and package.get('status') != 'install ok installed':
                continue
            add(kind, package, metadata['path'], 'alpine' if kind == 'apk' else 'ubuntu',
                {'arch': package['architecture']} if package.get('architecture') else None)
    for binary in image['goBinaries']:
        for package in go_modules(binary):
            add('golang', package, binary['path'])
    return {'imageId': image['imageId'], 'rows': rows, 'omitted': omitted,
            'uniquePurls': sorted({r['purl'] for r in rows}),
            'limits': 'Pinned package metadata projection only; no CPE guesses, call reachability, embedded C++/Node libraries, or new vulnerability data.'}


def read_inventory(path):
    path = Path(path)
    if path.name != 'dependency-inventory.json' or path.is_symlink() or not path.is_file():
        raise ValueError('only a regular dependency-inventory.json is allowed')
    if any(parent.is_symlink() for parent in path.parents) or path.stat().st_size > 128 * 1024 * 1024:
        raise ValueError('inventory path or size refused before content read')
    return json.loads(path.read_text())


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest='operation', required=True)
    collect = sub.add_parser('notices')
    collect.add_argument('image_id')
    collect.add_argument('destination', type=Path)
    project = sub.add_parser('purls')
    project.add_argument('inventory', type=Path)
    project.add_argument('destination', type=Path)
    args = parser.parse_args()
    if args.operation == 'notices':
        result = collect_image_notices(args.image_id, args.destination)
        print(json.dumps({'imageId': result['imageId'], 'licenseTexts': len(result['licenseTexts']),
                          'unresolvedLinks': len(result['unresolvedLinks']), 'containerRemoved': result['containerRemoved']}))
    else:
        inventory = read_inventory(args.inventory)
        args.destination.mkdir(mode=0o700, parents=True, exist_ok=False)
        for image in inventory['imageInventories']:
            result = inventory_purls(image)
            stem = image['imageId'][7:]
            (args.destination / (stem + '.json')).write_text(json.dumps(result, indent=2) + '\n')
            (args.destination / (stem + '.purls')).write_text('\n'.join(result['uniquePurls']) + '\n')
            print(json.dumps({'imageId': image['imageId'], 'rows': len(result['rows']),
                              'uniquePurls': len(result['uniquePurls']), 'omitted': len(result['omitted'])}))


if __name__ == '__main__':
    main()
