#!/usr/bin/env python3
"""Keep encrypted ClickSec backups on another machine. Needs only Python 3.8 and SSH.

  receive FOLDER   the only thing the ClickSec server may start, through its SSH key.
                   It can add pieces and finish copies. It cannot read, change or delete.
  clear FOLDER     removes old copies. This machine runs it by its own clock.
  check FOLDER     reads every piece again. A damaged one is set aside, so that the server
                   sends it again if it still has that data.
  list FOLDER      shows the finished copies.
  give FOLDER      hands pieces to somebody who restores. Never allow it for the server's key.
  selftest FOLDER  tries everything this program needs from the disk. Run it before the first copy.

FOLDER/pieces/ab/abcd...   encrypted pieces, shared by all copies that need them
FOLDER/copies/TIME.json    one finished copy: which pieces it needs. TIME is this machine's.
FOLDER/incoming/           pieces that are still arriving
FOLDER/damaged/            pieces that changed on this disk
"""
import argparse
from datetime import datetime, timedelta, timezone
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import sys

PIECE = re.compile(r'[0-9a-f]{64}')
COPY = re.compile(r'\d{8}T\d{6}Z\.json')
TIME = '%Y%m%dT%H%M%SZ'
MB = 1024 * 1024
LARGEST_LIST = 64 * MB
LARGEST_BLOCK = 4 * MB


class Refused(Exception):
    """A reason that the ClickSec server may read."""


def now():
    return datetime.now(timezone.utc)


def sync_folder(path):
    handle = os.open(str(path), os.O_RDONLY)
    try:
        os.fsync(handle)
    finally:
        os.close(handle)


class Store:
    def __init__(self, folder):
        self.folder = Path(folder)
        self.pieces = self.folder / 'pieces'
        self.copies = self.folder / 'copies'
        self.incoming = self.folder / 'incoming'
        self.damaged = self.folder / 'damaged'

    def prepare(self):
        for path in (self.pieces, self.copies, self.incoming, self.damaged):
            path.mkdir(mode=0o770, parents=True, exist_ok=True)

    def lock(self):
        """Receiving and clearing never run at the same time."""
        handle = (self.folder / 'lock').open('a')
        try:
            fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            handle.close()
            raise Refused('the other machine is busy with another copy or with clearing') from None
        return handle

    def path(self, name):
        return self.pieces / name[:2] / name

    def all_pieces(self):
        for path in self.pieces.glob('??/*'):
            if PIECE.fullmatch(path.name):
                yield path

    def all_copies(self):
        """Finished copies, oldest first."""
        return sorted(path for path in self.copies.iterdir() if COPY.fullmatch(path.name))


def read_copy(path):
    """Return the names of the pieces that a copy needs."""
    value = json.loads(path.read_text())
    pieces = value.get('pieces') if isinstance(value, dict) else None
    if not isinstance(pieces, dict) or not all(PIECE.fullmatch(name) for name in pieces):
        raise ValueError('the list of pieces is damaged')
    return list(pieces)


def look_at(store, path):
    """Return the pieces of a copy and what is wrong with it, which is None for a whole copy.

    A list that cannot be read is one damaged copy. It must never stop the work on the others.
    A piece that was sent again has another checksum than in an old list, which is fine.
    """
    try:
        pieces = read_copy(path)
    except OSError as error:
        return None, 'its list cannot be read (' + reason_of(error) + ')'
    except ValueError:
        return None, 'its list cannot be read (the file has changed)'
    missing = sum(not store.path(name).is_file() for name in pieces)
    return pieces, str(missing) + ' pieces are missing' if missing else None


def made(path):
    return datetime.strptime(path.name[:-5], TIME).replace(tzinfo=timezone.utc)


# Receiving -----------------------------------------------------------------

def receive(store, source, target, limit_bytes, spare_bytes):
    """Answer one line of JSON for each request. Data follows its request at once."""
    def answer(**value):
        target.write(json.dumps(value).encode() + b'\n')
        target.flush()

    store.prepare()
    with store.lock():
        for path in store.incoming.iterdir():
            path.unlink()
        added = sum(path.stat().st_size for path in store.all_pieces()
                    if path.stat().st_mtime > now().timestamp() - 86400)
        answer(ok=True, version=1, freeBytes=free(store), mayAddBytes=max(0, limit_bytes - added),
               damagedCopies=damaged_copies(store))
        while True:
            line = source.readline(65536)
            if not line:
                return
            request = json.loads(line)
            action = request.get('do')
            if action == 'have':
                for path in store.all_pieces():
                    known = checksum(path)
                    if known:
                        target.write((path.name + ' ' + known + '\n').encode())
                target.write(b'\n')
                target.flush()
            elif action == 'put':
                size = put(store, source, request, limit_bytes - added, spare_bytes)
                added += size
                answer(ok=True, size=size)
            elif action == 'finish':
                copy = finish(store, source, request)
                answer(ok=True, copy=copy, damagedCopies=damaged_copies(store))
            else:
                raise Refused('unknown request')


def free(store):
    state = os.statvfs(str(store.folder))
    return state.f_bavail * state.f_frsize


def checksum(path):
    """The checksum stands beside the piece, so that asking for the list stays quick."""
    try:
        value = path.with_name(path.name + '.sha256').read_text().strip()
    except (OSError, ValueError):
        return None
    return value if PIECE.fullmatch(value) else None


def put(store, source, request, left, spare):
    """Take one piece. Its size is not known before, so it comes in blocks.

    Each block is its length in four bytes and then the data. A block of length 0
    ends the piece, and the checksum of everything follows as text.
    """
    name = request.get('name')
    if not (isinstance(name, str) and PIECE.fullmatch(name)):
        raise Refused('this piece has no proper name')
    final = store.path(name)
    if final.exists():
        raise Refused('this piece is already here and is never replaced')
    temporary = store.incoming / name
    digest = hashlib.sha256()
    size = 0
    with temporary.open('xb') as output:
        while True:
            length = int.from_bytes(exactly(source, 4), 'big')
            if not length:
                break
            if length > LARGEST_BLOCK:
                raise Refused('this block is too large')
            size += length
            if size > left:
                raise Refused('today more would be added than this machine allows for one day')
            if free(store) - length < spare:
                raise Refused('the disk of the other machine is nearly full')
            data = exactly(source, length)
            digest.update(data)
            output.write(data)
        output.flush()
        os.fsync(output.fileno())
    wanted = exactly(source, 64).decode('ascii', 'replace')
    if digest.hexdigest() != wanted or not size:
        raise Refused('a piece was damaged on the way')
    os.chmod(str(temporary), 0o440)
    final.parent.mkdir(mode=0o770, exist_ok=True)
    note = final.with_name(name + '.sha256')
    with note.open('w') as output:
        output.write(wanted + '\n')
        output.flush()
        os.fsync(output.fileno())
    os.replace(str(temporary), str(final))
    sync_folder(final.parent)
    return size


def exactly(source, size):
    data = source.read(size)
    if len(data) != size:
        raise Refused('the connection ended in the middle of a piece')
    return data


def finish(store, source, request):
    """Write the list of a copy last. Until then the copy does not exist."""
    size = request.get('size')
    if type(size) is not int or not 0 < size <= LARGEST_LIST:
        raise Refused('the list of pieces is too long')
    data = source.read(size)
    if len(data) != size:
        raise Refused('the connection ended in the middle of the list')
    value = json.loads(data)
    pieces = value.get('pieces')
    if not isinstance(pieces, dict) or not pieces:
        raise Refused('the list names no pieces')
    for name, wanted in pieces.items():
        if not PIECE.fullmatch(name) or not store.path(name).is_file():
            raise Refused('a piece that this copy needs is not here')
        if checksum(store.path(name)) != wanted:
            raise Refused('a piece that this copy needs has another checksum here')
    moment = now()
    copy = moment.strftime(TIME) + '.json'
    if (store.copies / copy).exists():
        raise Refused('a copy with this time is already here')
    temporary = store.incoming / 'list'
    with temporary.open('wb') as output:
        output.write(json.dumps({'pieces': pieces, 'about': value.get('about')}).encode())
        output.flush()
        os.fsync(output.fileno())
    os.chmod(str(temporary), 0o440)
    os.replace(str(temporary), str(store.copies / copy))
    sync_folder(store.copies)
    return copy[:-5]


# Giving back ---------------------------------------------------------------

def give(store, source, target):
    """Send what a restore asks for, one name on each line: a copy, "last" or a piece."""
    for line in source:
        name = line.decode('ascii', 'replace').strip()
        copies = store.all_copies()
        if PIECE.fullmatch(name):
            path = store.path(name)
        elif name == 'last' and copies:
            path = copies[-1]
        else:
            path = next((copy for copy in copies if copy.name == name + '.json'), None)
        if path is None or not path.is_file():
            raise Refused('this copy or piece is not here')
        with path.open('rb') as piece:
            target.write(json.dumps({'ok': True, 'file': path.name, 'sha256': checksum(path),
                                     'size': os.fstat(piece.fileno()).st_size}).encode() + b'\n')
            for data in iter(lambda: piece.read(MB), b''):
                target.write(data)
        target.flush()


# Clearing ------------------------------------------------------------------

def choose(copies, whole, moment, days, weeks):
    """Return the copies to keep: every one of the last days, and the first whole one of each week.

    The first copy of a week stays, because it is the one that somebody who took
    over the server later could not have touched. If it is damaged, the first whole
    one stays too. The damaged one waits, because its piece may be sent again.
    """
    keep, seen, seen_whole = set(), set(), set()
    for path in copies:
        age = moment - made(path)
        week = made(path).isocalendar()[:2]
        if age <= timedelta(days=days):
            keep.add(path)
        first = week not in seen or (path in whole and week not in seen_whole)
        if first and age <= timedelta(weeks=weeks, days=7):
            keep.add(path)
        seen.add(week)
        if path in whole:
            seen_whole.add(week)
    return keep


def clear(store, days, weeks, moment=None, log=print):
    moment = moment or now()
    with store.lock():
        copies = store.all_copies()
        state = {path: look_at(store, path) for path in copies}
        whole = [path for path in copies if state[path][1] is None]
        if not whole or moment - made(whole[-1]) > timedelta(hours=36):
            log('nothing was cleared: no whole copy arrived in the last 36 hours')
            return 1
        keep = choose(copies, set(whole), moment, days, weeks)
        # Without its list nobody knows which pieces a copy needs, so nothing may go.
        unknown = [path for path in copies if path in keep and state[path][0] is None]
        for path in unknown:
            log(path.name[:-5] + ' is DAMAGED: ' + state[path][1])
        if unknown:
            log('nothing was cleared: a copy that should stay has a list that cannot be read. New '
                'copies still arrive, but the disk fills up. Try "check" again. If the list stays '
                'unreadable, that copy cannot be restored: move '
                + ', '.join('copies/' + path.name for path in unknown)
                + ' out of this folder, and clearing goes on')
            return 1
        needed = {name for path in keep for name in state[path][0]}
        # The lists go first. If this is interrupted, some pieces are left over
        # and go next time. A copy that is still listed always has its pieces.
        gone = [path for path in copies if path not in keep]
        for path in gone:
            path.unlink()
        sync_folder(store.copies)
        # Pieces of an unfinished first copy wait here for the next try.
        recent = moment.timestamp() - 3 * 86400
        removed = freed = 0
        for path in list(store.all_pieces()):
            size, changed = path.stat().st_size, path.stat().st_mtime
            if path.name in needed or changed > recent:
                continue
            path.unlink()
            note = path.with_name(path.name + '.sha256')
            if note.exists():
                note.unlink()
            removed, freed = removed + 1, freed + size
        log('kept ' + str(len(keep)) + ' copies, cleared ' + str(len(gone)) + ' copies and '
            + str(removed) + ' pieces (' + str(freed // MB) + ' MB)')
    return 0


def damaged_copies(store):
    """Finished copies that lack a piece or whose list cannot be read.

    A piece that arrived again makes a copy whole. A list is never sent again.
    """
    return [path.name[:-5] for path in store.all_copies() if look_at(store, path)[1]]


def check(store, log=print):
    """Reading everything again finds a disk that has damaged a piece."""
    store.prepare()
    with store.lock():
        aside = 0
        for path in list(store.all_pieces()):
            digest = hashlib.sha256()
            try:
                with path.open('rb') as source:
                    for data in iter(lambda: source.read(MB), b''):
                        digest.update(data)
                good = digest.hexdigest() == checksum(path)
            except OSError:
                good = False  # The disk cannot read it, or its checksum is gone.
            if not good:
                os.replace(str(path), str(store.damaged / path.name))
                aside += 1
        if aside:
            log('set aside ' + str(aside) + ' damaged pieces; the next backup sends again what the '
                'server still has')
        worst = 0
        for path in store.all_copies():
            wrong = look_at(store, path)[1]
            log(path.name[:-5] + (' is DAMAGED: ' + wrong if wrong else ' is whole'))
            worst = worst or int(bool(wrong))
        if not worst:
            for path in store.damaged.iterdir():
                path.unlink()
    return worst


def selftest(store, size_gb, log=print):
    """Try what this program needs from the disk, on the real machine."""
    store.prepare()
    state = os.statvfs(str(store.folder))
    total = state.f_blocks * state.f_frsize / 1024 / MB
    log('this folder has %.1f GB in all, %.1f GB free' % (total, free(store) / 1024 / MB))
    failed = []

    def step(name, good):
        log(('ok      ' if good else 'FAILED  ') + name)
        if not good:
            failed.append(name)

    if size_gb:
        # A limit set on a container must count, and not the whole storage behind it.
        step('the size is about the %g GB you expect' % size_gb, abs(total - size_gb) <= size_gb * 0.1)
    name = 'selftest-' + str(os.getpid())
    first, last = store.incoming / name, store.pieces / name
    try:
        with store.lock():
            step('one program at a time: a second one is kept out', is_locked(store))
            data = os.urandom(8 * MB)
            before = free(store)
            with first.open('xb') as output:
                output.write(data)
                output.flush()
                os.fsync(output.fileno())
            os.chmod(str(first), 0o440)
            os.replace(str(first), str(last))
            sync_folder(store.pieces)
            step('a file can be moved from incoming to pieces in one step',
                 last.is_file() and not first.exists())
            step('what was written is read back the same', last.read_bytes() == data)
            step('the time of a file is right', abs(last.stat().st_mtime - now().timestamp()) < 60)
            # Other programs may write too, and some file systems count later, so only show it.
            log('        free space went down by %.1f MB after 8 MB' % ((before - free(store)) / MB))
            last.unlink()
            step('a file can be removed', not last.exists())
    except (OSError, Refused) as error:
        step('the disk refused: ' + str(error), False)
    finally:
        for path in (first, last):
            if path.exists():
                path.unlink()
    return int(bool(failed))


def is_locked(store):
    try:
        store.lock().close()
    except Refused:
        return True
    return False


def reason_of(error):
    """Only the general text of the system, such as "No space left on device"."""
    return os.strerror(error.errno) if getattr(error, 'errno', None) else type(error).__name__


def main():
    parser = argparse.ArgumentParser(description=__doc__,
                                     formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('action', choices=['receive', 'clear', 'check', 'list', 'give', 'selftest'])
    parser.add_argument('folder')
    parser.add_argument('--days', type=int, default=7, help='keep every copy of these days')
    parser.add_argument('--weeks', type=int, default=4, help='keep one copy a week for this long')
    parser.add_argument('--day-limit-gb', type=float, default=60,
                        help='the most that may be added in 24 hours')
    parser.add_argument('--spare-gb', type=float, default=5, help='always leave this much free')
    parser.add_argument('--size-gb', type=float, help='selftest: how large this disk should be')
    options = parser.parse_args()
    os.umask(0o007)
    store = Store(options.folder)
    if options.days < 1 or options.weeks < 0:
        parser.error('keep at least one day')
    try:
        if options.action == 'receive':
            receive(store, sys.stdin.buffer, sys.stdout.buffer,
                    int(options.day_limit_gb * 1024 * MB), int(options.spare_gb * 1024 * MB))
            return 0
        if options.action == 'give':
            give(store, sys.stdin.buffer, sys.stdout.buffer)
            return 0
        if options.action == 'clear':
            return clear(store, options.days, options.weeks)
        if options.action == 'check':
            return check(store)
        if options.action == 'selftest':
            return selftest(store, options.size_gb)
        for path in store.all_copies():
            pieces, wrong = look_at(store, path)
            print(path.name[:-5], 'is DAMAGED: ' + wrong if wrong else str(len(pieces)) + ' pieces')
        return 0
    except Refused as reason:
        if options.action in ('receive', 'give'):
            sys.stdout.write(json.dumps({'ok': False, 'why': str(reason)}) + '\n')
        else:
            print(reason, file=sys.stderr)
    except (OSError, ValueError, KeyError) as error:
        # Never send a path or the text of an error to the ClickSec server.
        if options.action in ('receive', 'give'):
            sys.stdout.write(json.dumps({'ok': False, 'why': 'could not do it: ' + reason_of(error)}) + '\n')
        else:
            print('failed: ' + str(error), file=sys.stderr)
    return 1


if __name__ == '__main__':
    sys.exit(main())
