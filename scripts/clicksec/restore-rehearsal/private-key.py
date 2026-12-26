#!/usr/bin/env python3
"""Look everywhere for the private key while real restores use it. For test keys only.

usage: private-key.py STORE PRIVATE_KEY_FILE WORK_FOLDER [search]
The images of the copy must be here. `search` only looks through an install that is still there.
"""
import fcntl
import json
import os
from pathlib import Path
import re
import signal
import subprocess
import sys
import tempfile
import threading
import time
from types import SimpleNamespace

HERE = Path(__file__).resolve().parent
DEPLOY = HERE.parents[1] / 'deploy'
sys.path.insert(0, str(DEPLOY))
sys.dont_write_bytecode = True
from recovery_copy import find_opener, read_key  # noqa: E402
from recovery_docker import Deployment  # noqa: E402
from recovery_running import Alarm, Worker  # noqa: E402

PROJECT = 'ph30-key'
PLANTED = b'store/'  # A path of ClickHouse, to see that the search works.
store, key_file, work = (Path(value).resolve() for value in sys.argv[1:4])
secret = re.search('AGE-SECRET-KEY-1[0-9A-Z]+', key_file.read_text())[0]
failed = []


def docker(*args, **options):
    return subprocess.run(['docker', *args], stdout=subprocess.PIPE, stderr=subprocess.STDOUT, **options).stdout.decode(errors='replace')


def expect(what, good, detail=''):
    print('  ' + ('ok: ' if good else 'FAILED: ') + what + (' (%s)' % detail if detail else ''), flush=True)
    if not good:
        failed.append(what)


class Watch:
    """Reads all processes, their settings, and all containers with their logs, again and again."""

    def __enter__(self):
        self.found, self.rounds, self.helpers, self.ended = set(), 0, 0, False
        self.thread = threading.Thread(target=self.run)
        self.thread.start()
        return self

    def look(self):
        for process in Path('/proc').glob('[0-9]*'):
            for name in ('cmdline', 'environ'):
                try:
                    if secret.encode() in (process / name).read_bytes():
                        self.found.add('process ' + name)
                except OSError:
                    pass
        for one in docker('ps', '-aq', '--filter', 'label=org.clicksec.backup=' + PROJECT).split():
            about = docker('inspect', one)
            self.helpers += '/private' in about
            for name, text in (('docker inspect', about), ('docker logs', docker('logs', one))):
                if secret in text:
                    self.found.add(name)
        self.rounds += 1

    def run(self):
        while not self.ended:
            self.look()
            time.sleep(0.1)

    def __exit__(self, *_):
        self.ended = True
        self.thread.join()


def parts_of(key, text):
    """Is even a small part of the key itself in this text?"""
    body = re.sub('.*AGE-SECRET-KEY-1', '', key, flags=re.S).strip()
    return any(body[at:at + 6] in text for at in range(len(body) - 5))


def refused(what, given, key, **options):
    """A real run that must end before any helper starts, without repeating what it was given."""
    for program, more in (('clicksec-restore.sh', ['--new-host', work / 'new']), ('clicksec-prove-backup.sh', [])):
        result = subprocess.run([DEPLOY / program, store, '--key', given, *more], stdout=subprocess.PIPE,
                                stderr=subprocess.STDOUT, env={**os.environ, 'CLICKSEC_PROJECT': PROJECT}, **options)
        text = result.stdout.decode()
        print('  %s: %s' % (program, text.strip()[:200]))
        expect('%s is refused, and no part of it is repeated' % what,
               result.returncode == 1 and bool(text) and not parts_of(key, text) and str(given) not in text.split())


def sealed_file(key):
    """The key as a secret store gives it: a sealed file in memory with mode 777."""
    number = os.memfd_create('key', os.MFD_CLOEXEC | os.MFD_ALLOW_SEALING)
    os.write(number, key.encode())
    os.lseek(number, 0, os.SEEK_SET)
    fcntl.fcntl(number, 1033, 0xf)  # F_ADD_SEALS
    return number


def helpers():
    return docker('ps', '-aq', '--filter', 'label=org.clicksec.backup=' + PROJECT).split()


def clean():
    for kind, remove in (('ps -aq', 'rm -f -v'), ('volume ls -q', 'volume rm'), ('network ls -q', 'network rm')):
        for one in docker(*kind.split(), '--filter', 'label=com.docker.compose.project=' + PROJECT).split():
            docker(*remove.split(), one)
    subprocess.run(['rm', '-rf', str(work / 'new')], check=True)


def restore(key, given, end=None, wrong=None, **options):
    """Run the real restore. `end` is a signal to send in the middle of unpacking."""
    with Watch() as watch, (work / 'said').open('w+') as said:
        process = subprocess.Popen(
            [DEPLOY / 'clicksec-restore.sh', store, '--key', given, '--new-host', work / 'new', '--isolated'],
            stdout=said, stderr=subprocess.STDOUT, start_new_session=True,
            env={**os.environ, 'CLICKSEC_PROJECT': PROJECT}, **options)
        if key:
            process.stdin.write(key.encode())
            process.stdin.flush()  # Not closed: the sender may keep its end open.
        if end:
            until = time.monotonic() + 90
            while 'copying the events' not in (work / 'said').read_text() and time.monotonic() < until:
                time.sleep(0.1)
            time.sleep(0.3)
            if end == signal.SIGINT:
                os.killpg(process.pid, end)  # As the terminal does it for Ctrl-C.
            else:
                process.kill()
        code = process.wait()
        if key:
            process.stdin.close()
        time.sleep(4 if end else 0)
        text = (work / 'said').read_text()
    print('  it ended with %s: %s' % (code, text.strip().splitlines()[-1][:160]))
    expect('the key was in no process, setting, docker inspect or log', not watch.found, ', '.join(watch.found)
           or '%d rounds, helpers seen %d times' % (watch.rounds, watch.helpers))
    expect('the watch really saw helpers', watch.helpers > 0)
    expect('no part of the key is in what the restore printed', not parts_of(wrong or secret, text))
    expect('no helper is left', not helpers())
    return code


def search():
    """Read every file of the restored install."""
    helper = find_opener(SimpleNamespace(docker=Deployment.docker.__get__(SimpleNamespace())))
    volumes = docker('volume', 'ls', '-q', '--filter', 'label=com.docker.compose.project=' + PROJECT).split()
    mounts = [part for name in volumes for part in ('--mount', 'type=volume,src=%s,dst=/look/%s,readonly' % (name, name))]
    # As a stream: a pipe in a volume would block a search file by file, and this is quicker.
    tar = subprocess.Popen(['docker', 'run', '--rm', '--log-driver', 'none', '--pull', 'never', '--network', 'none',
                            '--memory', '128m', '--user', '0:0', *mounts, '--entrypoint', 'tar', helper,
                            '-cf', '-', '-C', '/look', '.'], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    size, found, rest, planted = 0, False, b'', False
    while data := tar.stdout.read(4 * 2**20):
        size += len(data)
        found = found or secret.encode() in rest + data
        planted = planted or PLANTED in rest + data
        rest = data[-200:]
    expect('the search finds a text that is in the volumes', planted)
    expect('the key is in no file of the %d new volumes' % len(volumes), tar.wait() == 0 and not found,
           '%d MB read' % (size / 2**20))
    in_folder = [path for path in (work / 'new').rglob('*') if path.is_file() and secret.encode() in path.read_bytes()]
    expect('nor in a file of the new install folder', not in_folder)
    expect('nor in a log or a setting of the new containers', not any(
        secret in docker(what, one) for what in ('logs', 'inspect')
        for one in docker('ps', '-aq', '--filter', 'label=com.docker.compose.project=' + PROJECT).split()))
    left = [path for folder in Path(tempfile.gettempdir()).glob('clicksec-restore-*') for path in folder.rglob('*')
            if path.is_file() and secret.encode() in path.read_bytes()]
    expect('nor in a temporary folder, also after the restore that was killed', not left)


work.mkdir(parents=True, exist_ok=True)
print('commit ' + subprocess.run(['git', '-C', HERE, 'rev-parse', 'HEAD'], stdout=subprocess.PIPE, text=True).stdout.strip())
if sys.argv[4:] == ['search']:
    search()
    print('SOMETHING FAILED' if failed else 'EVERYTHING PASSED')
    sys.exit(bool(failed))
clean()
try:
    print('== the watch notices a key that is given wrongly')
    with Watch() as watch:
        subprocess.run(['sh', '-c', 'sleep 2', secret], env={**os.environ, 'WRONG': secret})
    expect('found as an argument and as a setting', watch.found >= {'process cmdline', 'process environ'})

    print('== key A alone at first; then B is added, and A is not made again')
    host = SimpleNamespace(project=PROJECT, docker=Deployment.docker.__get__(SimpleNamespace()))
    host.helper = find_opener(host)
    made = [docker('run', '--rm', '--log-driver', 'none', '--pull', 'never', '--network', 'none', '--memory', '64m',
                   '--entrypoint', '/opt/clicksec/bin/age-keygen', host.helper) for _ in range(3)]
    public = [re.search('age1[0-9a-z]+', text)[0] for text in made]
    private = [re.search('AGE-SECRET-KEY-1[0-9A-Z]+', text)[0] + '\n' for text in made]
    sealed = {}
    for when, recipients in (('before B', public[:1]), ('after B', public[:2])):
        sealer = Worker(host, Alarm(), 'recovery_pieces.cjs', {})
        sealer.ask({'do': 'settings', 'salt': 'x', 'recipients': recipients, 'known': []})
        sealer.ask({'do': 'seal', 'text': 'made-up contents'})
        sealed[when] = sealer.line()['sealed']
        sealer.close()
    for when, name, key, wanted in (
            ('before B', 'A', private[0], True), ('before B', 'B', private[1], False),
            ('after B', 'A', private[0], True), ('after B', 'B', private[1], True),
            ('after B', 'an unknown key', private[2], False)):
        opener = Worker(host, Alarm(), 'recovery_pieces.cjs', {}, private_key=key)
        opener.ask({'do': 'unseal', 'text': sealed[when]})
        try:
            opened = opener.line()['opened'] == 'made-up contents'
        except RuntimeError as error:
            opened = False
            expect('the error repeats no part of the key', not parts_of(key, str(error)), str(error))
        opener.close()
        expect('made %s: %s alone %s it' % (when, name, 'opens' if wanted else 'does not open'), opened == wanted)

    print("== the guide's command that checks the saved key, with a sealed file in memory")
    said = docker('run', '--rm', '-i', '--log-driver', 'none', '--pull', 'never', '--network', 'none', '--read-only',
                  '--entrypoint', '/opt/clicksec/bin/age-keygen', host.helper, '-y', stdin=sealed_file(private[0]))
    expect('it shows the public key', said.strip() == public[0], said.strip())

    print('== Ctrl-C in the middle, the key from a pipe that stays open')
    expect('it says that it failed', restore(key_file.read_text(), '-', signal.SIGINT, stdin=subprocess.PIPE) == 1)
    clean()
    print('== killed outright in the middle, the key from an open descriptor')
    with key_file.open() as opened:
        restore(None, '/dev/fd/%d' % opened.fileno(), signal.SIGKILL, stdin=subprocess.DEVNULL, pass_fds=[opened.fileno()])
    clean()
    print('== refused at once: a file that others can read, the key itself, and something else')
    (work / 'open-file').write_text(private[2])
    (work / 'open-file').chmod(0o644)
    refused('a file that others can read', work / 'open-file', private[2], stdin=subprocess.DEVNULL)
    refused('the key as an argument', private[2].strip(), private[2], stdin=subprocess.DEVNULL)
    refused('a damaged key', '-', private[2], input=private[2].strip()[:-1].encode())
    refused('a password', '-', 'made-up-password-for-this-test', input=b'made-up-password-for-this-test')
    print('== the wrong key, from a sealed file in memory')
    expect('it says that it failed', restore(None, '-', wrong=private[2], stdin=sealed_file(private[2])) == 1)
    clean()
    print('== a whole restore, the key from a sealed file in memory')
    expect('it is restored', restore(None, '-', stdin=sealed_file(key_file.read_text())) == 0)
    search()
finally:
    clean()
print('SOMETHING FAILED: ' + json.dumps(failed) if failed else 'EVERYTHING PASSED')
sys.exit(bool(failed))
