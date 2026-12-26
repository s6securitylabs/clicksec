#!/usr/bin/env bash
# Break things on purpose and check that recovery refuses or cleans up.
# usage: failures.sh WORK_FOLDER   after: KEEP=1 KEEP_RUNNING=1 rehearse.sh WORK_FOLDER ...
set -euo pipefail
work=$(realpath "$1")
here=$(dirname "$(realpath "$0")") deploy=$(realpath "$here/../../deploy")
name=${NAME:-ph30} original=$name-original restored=$name-restored project=$name-broken
backup=$(find "$work/backups" -maxdepth 1 -name 'clicksec-*' | head -1)
bad=$work/bad
mkdir -p "$bad"
resources() { for kind in 'ps -aq' 'volume ls -q' 'network ls -q'; do docker $kind --filter "label=com.docker.compose.project=$1"; done; }
remove() {
  docker ps -aq --filter "label=com.docker.compose.project=$1" | xargs -r docker rm -f -v >/dev/null
  docker volume ls -q --filter "label=com.docker.compose.project=$1" | xargs -r docker volume rm >/dev/null
  docker network ls -q --filter "label=com.docker.compose.project=$1" | xargs -r docker network rm >/dev/null
}
trap 'remove $project; remove $original; remove $restored' EXIT
restore() { local p=$1; shift; CLICKSEC_PROJECT=$p "$deploy"/clicksec-restore.sh "$@"; }
# Run a command that must fail with this message.
refuses() {
  local message=$1 log; shift
  if log=$("$@" 2>&1); then echo "NOT REFUSED: $message"; echo "$log"; return 1; fi
  grep -m1 "FAILED.*$message" <<< "$log" || { echo "WRONG REASON, expected: $message"; echo "$log"; return 1; }
}
nothing_left() { [ -z "$(resources "$1")" ] || { echo "$1 left something behind"; return 1; }; }

echo '== damaged, incomplete and wrong backups are refused before anything is made'
for case in damaged absent nokey release; do cp -al "$backup" "$bad/$case"; done
python3 - "$bad" <<'PY'
import hashlib, json, sys, tarfile
from pathlib import Path
bad = Path(sys.argv[1])
def edit(folder, change):
    path = folder / 'manifest.json'
    value = json.loads(path.read_text())
    change(value)
    path.unlink()  # the copy shares its files with the good backup
    path.write_text(json.dumps(value))
manifest = json.loads((bad / 'nokey/manifest.json').read_text())
events = manifest['volumes'][next(n for n in manifest['volumes'] if n.endswith('ch_data'))]
keys = manifest['volumes'][next(n for n in manifest['volumes'] if n.endswith('pipeline_keys'))]
data = bytearray((bad / 'damaged' / events).read_bytes())
data[len(data) // 2] ^= 1
(bad / 'damaged' / events).unlink()
(bad / 'damaged' / events).write_bytes(data)
(bad / 'absent' / events).unlink()
path = bad / 'nokey' / keys
with tarfile.open(path) as old:
    items = [(m, old.extractfile(m).read() if m.isfile() else None) for m in old]
path.unlink()
import io
with tarfile.open(path, 'w:gz') as new:
    for member, content in items:
        if not member.name.endswith('.key'):
            new.addfile(member, io.BytesIO(content) if content is not None else None)
edit(bad / 'nokey', lambda m: m['files'].update({keys: hashlib.sha256(path.read_bytes()).hexdigest()}))
edit(bad / 'release', lambda m: m['images']['app'].update(
    id='sha256:' + '0' * 64, layers='0' * 64, version='9.9.9', revision='f' * 40))
PY
# These only read, so they can run side by side.
jobs=()
check() { refuses "$2" restore "$project-$1" "$bad/$1" --new-host "$work/broken-$1" & jobs+=($!); }
check damaged 'checksum mismatch'
check absent 'missing backup file'
check nokey 'encryption key.*missing'
check release 'wrong release for app: the backup needs .* 9.9.9'
for job in "${jobs[@]}"; do wait "$job"; done
for case in damaged absent nokey release; do nothing_left "$project-$case"; [ ! -e "$work/broken-$case" ]; done

echo '== a finished install is never overwritten'
refuses 'already has containers' restore "$restored" "$backup" --new-host "$work/restored"
refuses 'finished install' restore "$restored" "$backup" --new-host "$work/restored" --discard-unfinished
remove "$restored"

echo '== a restore that is killed half-way starts nothing, and can be started over'
CLICKSEC_PROJECT=$project setsid "$deploy"/clicksec-restore.sh "$backup" --new-host "$work/half" --isolated 2> "$work/half.log" &
killed=$!
until [ "$(grep -c 'restoring volume' "$work/half.log")" -ge 3 ]; do kill -0 $killed; sleep 0.05; done
kill -KILL -- -$killed; wait $killed || true
sed -n 's/.*"state": /state after the kill: /p' "$work/half/restore.json"
[ -z "$(docker ps -aq --filter "label=com.docker.compose.project=$project")" ] && echo 'no ClickSec container exists'
docker ps -q --filter "volume=${project}_ref_ch_data" | xargs -r docker rm -f -v >/dev/null
refuses 'discard-unfinished' restore "$project" "$backup" --new-host "$work/half" --isolated

echo '== a disk that fills up during a restore'
# The real error, by giving the events a volume of only 5 MB.
mkdir "$bad/bin"
cat > "$bad/bin/docker" <<SHIM
#!/usr/bin/env bash
if [ "\$1 \$2" = 'volume create' ] && [[ "\${!#}" == *ch_data ]]; then
  exec $(command -v docker) volume create --opt type=tmpfs --opt device=tmpfs --opt o=size=5m "\${@:3}"
fi
exec $(command -v docker) "\$@"
SHIM
chmod +x "$bad/bin/docker"
PATH=$bad/bin:$PATH refuses 'could not write all of volume .*ch_data; check the free disk space' restore "$project" "$backup" --new-host "$work/half" --isolated --discard-unfinished
sed -n 's/.*"state": /state: /p' "$work/half/restore.json"
[ -z "$(docker ps -aq --filter "label=com.docker.compose.project=$project")" ] && echo 'no ClickSec container exists'

echo '== after both failures, starting over succeeds'
restore "$project" "$backup" --new-host "$work/half" --isolated --discard-unfinished 2>&1 | grep -E 'removing|DIFFERENT|restore complete'
remove "$project"

echo '== a disk that is or becomes too full during a backup'
mv "$work/original-moved-away" "$work/original"
docker start "$(docker ps -aq --filter "label=com.docker.compose.project=$original" --filter label=com.docker.compose.service=rustfs)" >/dev/null
export CLICKSEC_COMPOSE_FILES=$work/original/docker-compose.yml:$work/original/docker-compose.reference.yml:$work/original/docker-compose.rehearsal.yml
export CLICKSEC_PROJECT=$original CLICKSEC_BACKUP_STATUS_FILE=$work/status-test/backup-status.json
export deploy work
running() { docker ps -q --filter "label=com.docker.compose.project=$original" --filter label=com.docker.compose.service=rustfs; }
refuses 'not enough free space' unshare -Urm bash -c 'mount -t tmpfs -o size=5m none "$work/bad" && "$deploy"/clicksec-backup.sh "$work/bad"'
# Enough space at the start, but something else fills the disk while the data is copied.
refuses 'No space left' unshare -Urm bash -c '
  mount -t tmpfs -o size=1200m none "$work/bad"
  ( until ls "$work"/bad/*.partial/volume-0.tar.gz >/dev/null 2>&1; do sleep 0.02; done
    cat /dev/zero > "$work/bad/other" 2>/dev/null || true ) &
  "$deploy"/clicksec-backup.sh "$work/bad"; code=$?
  ls -d "$work"/bad/clicksec-* 2>/dev/null && echo "an unfinished backup was left"
  exit $code'
cat "$CLICKSEC_BACKUP_STATUS_FILE"
[ -n "$(running)" ] && echo 'what ran before the backup runs again'
echo '== all failure cases behaved'
