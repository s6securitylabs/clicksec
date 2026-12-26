#!/usr/bin/env python3
"""Copy a running ClickSec to another machine. Nothing is stopped.

Meant for a timer: see "Back up every night" in docs/clicksec/recovery-operations.md.
It never touches backups that somebody made with clicksec-backup.sh.
"""
import argparse
import json
import os
import signal
import sys

import recovery
from recovery_docker import Deployment
from recovery_running import Guard, Alarm, Settings, Stopped, backup_running, check_running, events_volume
from recovery_status import BackupStatus


def status_file(settings):
    return BackupStatus(os.environ.get('CLICKSEC_BACKUP_STATUS_FILE')
                        or settings.state / 'status' / 'backup-status.json')


def run(deployment, settings, status):
    progress = recovery.Progress()
    status.running()
    try:
        facts = backup_running(deployment, settings, progress)
    except BaseException as error:
        try:
            status.failed(progress.step, error.code if isinstance(error, Stopped) else None)
        except OSError:
            recovery.log('the status file could not be updated either')
        raise
    status.ok(facts['sizeBytes'], {key: facts[key] for key in (
        'copy', 'logsCompleteUpTo', 'behind', 'damagedCopies', 'mostExtraBytes', 'notIncluded')})
    return facts


def clean(deployment, settings, status):
    """After a backup was killed: let go of what it held, and say that it failed."""
    deployment.check_helper()
    # Starting the guard cleans up. Free space does not matter for that.
    settings.min_free = 0
    Guard(deployment, Alarm(), settings, events_volume(deployment)).close(finished=True)
    if status.was_killed():
        recovery.log('the last backup was killed; the status file now says that it failed')


def check():
    """Returns the exit code: 0 only if a copy would start."""
    problems, deployment = [], None
    settings = Settings(problems=problems)
    try:
        deployment = Deployment()
        # Look and let go: the timer may start a backup meanwhile, and this must not stop it.
        with recovery.lock(deployment.project, only_look=True):
            pass
    except (RuntimeError, OSError, ValueError) as error:
        problems.append(str(error))
    result = check_running(deployment, settings, problems)
    for problem in result['problems']:
        recovery.log('PROBLEM: ' + problem)
    recovery.log('a copy would start now; nothing was copied or changed' if result['wouldStart'] else
                 'a copy would NOT get to its end: ' + str(len(result['problems']))
                 + ' problems; nothing was copied or changed')
    print(json.dumps(result))
    return 0 if result['wouldStart'] else 1


def main():
    os.umask(0o077)
    signal.signal(signal.SIGTERM, recovery.stop_on_signal)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--clean', action='store_true',
                        help='only clean up after a backup that was killed')
    parser.add_argument('--check', action='store_true',
                        help='only check whether a copy would start, and name every problem; change nothing')
    options = parser.parse_args()
    if options.check and options.clean:
        parser.error('use --check or --clean')
    if options.check:
        sys.exit(check())
    settings = Settings()
    status = status_file(settings)
    deployment = Deployment()
    with recovery.lock(deployment.project):
        if options.clean:
            clean(deployment, settings, status)
        else:
            print(json.dumps(run(deployment, settings, status)))


if __name__ == '__main__':
    try:
        main()
    except KeyboardInterrupt:
        recovery.log('FAILED: stopped before it was finished')
        sys.exit(1)
    except (ValueError, RuntimeError, OSError, KeyError) as error:
        recovery.log('FAILED: ' + str(error))
        sys.exit(1)
