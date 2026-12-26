#!/usr/bin/env python3
"""Prove that a copy can be restored: rebuild it, compare everything, remove it again.

usage: clicksec-prove-backup.sh restore@backups.example.com --key -
The private key comes through standard input here; --key also takes a private file.
Run it on a machine with Docker, the images of the same release, and free space for all
data. It builds a closed-off install that publishes no port and can reach nothing.
"""
import argparse
import json
import os
from pathlib import Path
import signal
import sys
import tempfile
import uuid

import recovery
import recovery_events
from recovery_copy import read_key
from recovery_manifest import read_json
from recovery_new_host import COMPOSE, LABEL, STATE, NewHost, restore_new_host


def remove(host):
    """Remove only what this run made."""
    path = host.target / STATE
    if path.is_file():
        state = read_json(path)
        label = LABEL + '=' + state['restoreId']
        host.helper = state['helper']  # To remove settings that belong to another user.
        for kind, command in (('container', ['rm', '-f', '-v']), ('volume', ['volume', 'rm'])):
            found = host.owned(kind, label)
            if found:
                host.docker([*command, *found])
        found = host.owned('network', 'com.docker.compose.project=' + host.project)
        if found:
            host.docker(['network', 'rm', *found])
    host.remove_target()


def main():
    os.umask(0o077)
    signal.signal(signal.SIGTERM, recovery.stop_on_signal)
    parser = argparse.ArgumentParser(description=__doc__,
                                     formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('source', help='restore@backups.example.com, or a folder with copies')
    parser.add_argument('--key', required=True, metavar='FILE',
                        help='file with the private key, or - for standard input. Never the key itself')
    parser.add_argument('--copy', default='last', help='which copy (default: the newest)')
    options = parser.parse_args()
    key = read_key(options.key)
    project = 'clicksec-proof-' + uuid.uuid4().hex[:8]
    host = NewHost(project, Path(tempfile.mkdtemp(prefix='clicksec-proof-')).resolve())
    try:
        with recovery.lock(project):
            state = restore_new_host(options.source, host.target, project, isolated=True,
                                     key=key, name=options.copy)
            host.use(COMPOSE)
            host.find_ids()
            count, newest = recovery_events.query(
                host.execute, 'SELECT count(), max(Timestamp) FROM default.otel_logs FORMAT TSV'
            ).strip().split('\t')
            print(json.dumps({'proved': True, 'copy': state['copy'],
                              'logsCompleteUpTo': state['logsCompleteUpTo'], 'logs': int(count),
                              'newestLog': newest, 'seconds': round(sum(state['seconds'].values()))}))
    finally:
        recovery.log('removing the test install')
        remove(host)


if __name__ == '__main__':
    try:
        main()
    except KeyboardInterrupt:
        recovery.log('NOT PROVED: stopped before it was finished')
        sys.exit(1)
    except (ValueError, RuntimeError, OSError, KeyError) as error:
        recovery.log('NOT PROVED: ' + str(error))
        sys.exit(1)
