"""Copy untrusted proxy inputs, never extracted source or cached ziphashes.

Admission happens in the shipping stage: Go rehashes each archive against
tracked go.sum or cryptographically authenticated cached sumdb records.
"""
import hashlib
import json
from pathlib import Path
import shutil
import sys


def prepare(cache, output):
    cache, output = Path(cache), Path(output)
    output.mkdir(parents=True, exist_ok=False)
    manifest = []
    for source in sorted(cache.rglob('*')):
        if source.is_symlink() or not source.is_file():
            continue
        relative = source.relative_to(cache)
        if relative.parts[0] == 'sumdb':
            destination = output / relative
        elif source.parent.name == '@v' and (source.name == 'list' or source.suffix in ('.mod', '.info', '.zip')):
            destination = output / 'modules' / relative
        else:
            continue
        destination.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(source, destination)
        manifest.append({'path': str(destination.relative_to(output)),
                         'sha256': hashlib.sha256(destination.read_bytes()).hexdigest()})
    (output / 'manifest.json').write_text(json.dumps(manifest, indent=2) + '\n')


if __name__ == '__main__':
    prepare(*sys.argv[1:])
