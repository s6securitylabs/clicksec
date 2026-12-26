#!/usr/bin/env python3
"""Stands in for SSH to the other machine: starts the receiving program on this one.

STORE is its folder. BREAK_AFTER_KB cuts the connection, KB_PER_SECOND makes it slow,
and DISK_MB gives the other machine a small disk that really gets full.
"""
import os
from pathlib import Path
import subprocess
import sys
import time

receiver = Path(__file__).resolve().parents[2] / 'deploy' / 'clicksec-backup-receiver.py'
store = os.environ['STORE']
command = [sys.executable, '-B', str(receiver), 'receive', store, '--day-limit-gb', '40', '--spare-gb',
           os.environ.get('SPARE_GB', '1')]
if os.environ.get('DISK_MB'):
    # A copy of the folder on a disk of its own, with only this much space left. Afterwards
    # STORE.full tells whether the older copies there are still whole.
    used = sum(path.stat().st_blocks for path in Path(store).rglob('*')) * 512 // 2**20
    command = ['unshare', '-Urm', 'sh', '-c', 'mount -t tmpfs -o size=' + str(used + 1 + int(os.environ['DISK_MB']))
               + 'm none /mnt && cp -r "$1"/. /mnt/ && mount --bind /mnt "$1" && store=$1 && shift && "$@"; code=$?; '
               '"$1" -B "$3" check "$store" > "$store.full"; exit $code', 'sh', store, *command]
child = subprocess.Popen(command, stdin=subprocess.PIPE)
cut = float(os.environ.get('BREAK_AFTER_KB') or 'inf') * 1024
speed = float(os.environ.get('KB_PER_SECOND') or 'inf') * 1024
begin, passed = time.monotonic(), 0
while True:
    data = os.read(0, 65536)
    if not data:
        break
    passed += len(data)
    if passed > cut:
        child.kill()
        sys.exit('Connection to backups.example.com closed by remote host.')
    time.sleep(max(0, passed / speed - (time.monotonic() - begin)))
    try:
        child.stdin.write(data)
        child.stdin.flush()
    except OSError:
        break
try:
    child.stdin.close()
except OSError:
    pass
sys.exit(child.wait())
