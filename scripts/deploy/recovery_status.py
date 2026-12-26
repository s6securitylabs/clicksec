"""The small status file that tells ClickSec how the last backup went.

A backup may stop the app, so it cannot report through the API. The app can mount
the folder of this file read-only, so the file never holds a secret or a path.
"""
from datetime import datetime, timezone
import json
import os
from pathlib import Path

VERSION = 1


def now():
    return datetime.now(timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')


class BackupStatus:
    def __init__(self, path):
        self.path = Path(path)
        self.started = None
        self.last_good = None

    def running(self):
        self.last_good = self.previous_good()
        self.started = now()
        self.write('running', None, None)

    def ok(self, size_bytes, facts=None):
        finished = now()
        self.last_good = finished
        self.write('ok', finished, {'sizeBytes': size_bytes, **(facts or {})})

    def failed(self, stage, reason=None):
        # Only names that we chose. An error message could contain a path or secret.
        self.write('failed', now(), {'failedStep': stage, **({'reason': reason} if reason else {})})

    def was_killed(self):
        """A killed backup cannot say so itself."""
        try:
            before = json.loads(self.path.read_text())
            if before['state'] != 'running':
                return False
        except (OSError, ValueError, KeyError, TypeError):
            return False
        self.last_good, self.started = before.get('lastGoodAt'), before.get('startedAt')
        self.failed('unknown', 'killed')
        return True

    def previous_good(self):
        try:
            value = json.loads(self.path.read_text()).get('lastGoodAt')
        except (OSError, ValueError, AttributeError):
            return None
        return value if isinstance(value, str) else None

    def write(self, state, finished, extra):
        self.path.parent.mkdir(parents=True, exist_ok=True)
        # The app runs as another user, so this one folder must be readable.
        os.chmod(self.path.parent, 0o755)
        record = {'version': VERSION, 'state': state, 'startedAt': self.started,
                  'finishedAt': finished, 'lastGoodAt': self.last_good, **(extra or {})}
        temporary = self.path.with_name(self.path.name + '.tmp')
        temporary.write_text(json.dumps(record, indent=2) + '\n')
        os.chmod(temporary, 0o644)
        os.replace(temporary, self.path)
