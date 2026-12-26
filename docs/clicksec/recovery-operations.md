# Back up and restore ClickSec

| You want to                                    | Use                                         |
| ---------------------------------------------- | ------------------------------------------- |
| Copy ClickSec every night, without stopping it | [Back up every night](#back-up-every-night) |
| Make one backup by hand, which stops ClickSec  | [Make a backup](#make-a-backup)             |
| Rebuild ClickSec on a machine that has none    | `clicksec-restore.sh … --new-host FOLDER`   |
| Put the same install back to an earlier moment | `clicksec-restore.sh …`                     |
| Try a backup of real data without any risk     | The [rehearsal](#rehearse-with-real-data)   |

All commands need Python 3 and Docker, and run from the ClickSec source folder.
The backup and in-place restore cover the reference deployment and the packaged
single-node install. `--new-host` covers the reference deployment only.

## What a backup holds

| Part                                                         | Secret?                                   |
| ------------------------------------------------------------ | ----------------------------------------- |
| Settings: Compose files, `.env`, mounted files               | **Yes**: passwords and tokens             |
| Encryption keys                                              | **Yes**: they open every stored password  |
| Application database: accounts, sources, detections, cases   | **Yes**: password hashes and tokens       |
| Collector identities and undelivered logs                    | **Yes**: they can pose as your collectors |
| ClickHouse and RustFS: your logs                             | Confidential                              |
| Counts and hashes of every table, and which release it needs | Private, but no values                    |

**Folders with settings.** A service may use a folder of the server if it is
mounted read-only, for example a folder with keys for a feed. The backup copies
its files and puts them back with owner, group and mode. Each folder may hold up
to 1,000 files and folders and 5 MB. The backup refuses a folder that a service
may write to, and a folder with a symbolic link or a special file in it. It
names the service and the path.

**Containers that Compose did not make.** An image can carry the labels of this
install, for example after `docker commit`. A container that somebody started by
hand from such an image is **not** in the backup, and neither are its settings
and folders. The backup names it in its output and in the status file. It
refuses to run if such a container is running and uses a volume of ClickSec. A
service with more than one container made by Compose is always refused.

It does **not** hold the release images. Keep those with it: see
[Portable release images](#portable-release-images).

The files are not encrypted, and the checksums find damage but not tampering.
Keep every backup on another machine with limited access, and send it only over
an encrypted connection.

## Make a backup

```bash
export CLICKSEC_BACKUP_DIRECTORY=/mnt/backups/clicksec
bash scripts/deploy/clicksec-backup.sh
```

**ClickSec takes in no logs while the data is copied.** In a test with 340 MB of
data the gateway refused logs for 65 seconds, and a large install takes longer:
see [What was measured](#what-was-measured). Senders that keep trying, as the
ClickSec Linux agent is set to do, deliver when it is back. **Senders that do
not try again lose those logs**: 297 of 488 in the test. The backup holds every
log the gateway accepted before it stopped, and none after.

The command stops the app and collectors, counts and hashes everything, stops
the databases, copies every volume, and starts what was running before. It then
reads the backup again to check it, and prints its folder. A backup that fails
is removed, and only a complete one gets its final name.

It refuses to start, and stops nothing, if the destination has less free space
than the full data and a tenth more.

| Setting                                                    | Default                                                                            |
| ---------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `CLICKSEC_BACKUP_DIRECTORY`                                | None. You can also give the folder on the command line                             |
| `CLICKSEC_BACKUP_STATUS_FILE`                              | `status/backup-status.json` in that folder                                         |
| `CLICKSEC_PROJECT`                                         | `clicksec`                                                                         |
| `CLICKSEC_COMPOSE_FILES`                                   | `docker-compose.yml:docker-compose.reference.yml`. List every file you deploy with |
| `CLICKSEC_CLICKHOUSE_USER`, `CLICKSEC_CLICKHOUSE_PASSWORD` | `default`, and the password the ClickHouse container was started with               |

**If the machine or the command is killed outright, ClickSec stays stopped.**
Start it as you normally do, and delete the folder ending in `.partial`. This
cannot happen with the nightly copy, which never stops anything.

**A helper from an older version.** Before this version, Docker kept a log of
the helper that packs the volumes, unencrypted, for as long as that container
existed. It normally disappears by itself, also when the backup was killed. If
Docker or the machine failed during a backup, look once whether one stayed:

```bash
docker ps -a --no-trunc --format '{{.ID}} {{.Status}} {{.Command}}' |
  grep -F 'tar -cf - -C /data .'
```

This should show nothing while no backup runs. Remove what it shows with
`docker rm -f ID`. That deletes the log too, and never the volume with your
data.

**The status file** says how the last backup went. It holds no secret:

```json
{
  "version": 1,
  "state": "ok",
  "startedAt": "2026-01-31T02:00:00Z",
  "finishedAt": "2026-01-31T02:10:00Z",
  "lastGoodAt": "2026-01-31T02:10:00Z",
  "sizeBytes": 123456789
}
```

`state` is `running`, `ok` or `failed`. A failure adds `failedStep` and keeps
the older `lastGoodAt`. The app will read this file, so its folder is readable
by everyone. Never put a backup in that folder.

## Back up every night

`clicksec-scheduled-backup.sh` copies ClickSec to another machine **while it
runs**. No log is refused, and nobody is signed out. The ClickSec server keeps
no copy. Everything is encrypted before it leaves, and the first copy is large
while later ones send only what is new. How it works and why:
[a backup that stops nothing](backup-without-stopping.md).

**It is off until you install the timer.** It does not replace a backup by hand
before an upgrade, and it never touches backups that you made by hand. It does
not support the packaged single-node install.

**Versions.** Tested on ClickHouse 26.5.7 with MongoDB 5.0.32, and on ClickHouse
26.8.2 with MongoDB 8.0.30. A copy goes back into the database versions it came
from, and the restore refuses any other images. So keep the images of the old
release for as long as you keep its copies. To move to newer versions, restore
first and then upgrade. MongoDB can only go up one main version at a time.

### The keys

The copies are encrypted with an [age](https://age-encryption.org) key pair. The
ClickSec server holds only the **public** half, so somebody who takes over that
server cannot read older copies. **Without the private half no copy can ever be
opened.** Keep it in your secret store, and never on the ClickSec server, on the
machine with the copies, in this repository or in a ticket.

**Make the pair** on a trusted machine with Docker and the app image. It must
not be one of those two machines. Send the private half straight into your
secret store. Replace the last line with the command that saves its standard
input there:

```bash
docker run --rm --log-driver none --pull never --network none --read-only \
  --entrypoint /opt/clicksec/bin/age-keygen IMAGE_OF_THE_APP |
  YOUR_COMMAND_THAT_SAVES_STANDARD_INPUT
```

- `IMAGE_OF_THE_APP` is the app image of a release, named by its digest and not
  by a tag, so that nobody can put another program in its place. If the machine
  has none, get it first: check and load the release bundle as described in
  [Portable release images](#portable-release-images), and use the `id`
  (`sha256:...`) of the app image in its `manifest.json`. Or, if your release is
  in a registry, `docker pull REGISTRY/APP@sha256:...` with the digest from the
  release record, and use that same name.
- **`--log-driver none` must stay.** Without it, Docker also writes the private
  key to a log file on this machine.
- The screen shows only one line, `Public key: age1...`. That is the public
  half. It goes on the ClickSec server, in `CLICKSEC_BACKUP_PUBLIC_KEY`.
- The private half is the line that begins with `AGE-SECRET-KEY-1`. It passes
  through the pipe only: it is in no file, no container layer and no shell
  history. If saving it fails, make a new pair.
- If your secret store has only a web page, leave the pipe out, and copy the key
  from the screen. Then close that terminal, and empty the clipboard.

**Check what was saved.** In all examples below, `WITH_KEY_ON_STDIN` stands for
the command of your secret store that starts another command and gives it the
key on its standard input, as one whole line. The key is never printed. This
must show the same public key:

```bash
WITH_KEY_ON_STDIN \
  docker run --rm -i --log-driver none --pull never --network none --read-only \
  --entrypoint /opt/clicksec/bin/age-keygen IMAGE_OF_THE_APP -y
```

**Change the key** once a year if your rules ask for it, and at once if somebody
may have seen the private half:

1. Make a new pair, and save the private half beside the old one. Do not replace
   the old one.
2. Put the new public key in `/etc/clicksec/backup.env` instead of the old one.
   The next backup sends everything once more, as large as the first copy. The
   other machine holds both sets until the old copies are cleared, so it needs
   space for them, and `--day-limit-gb` must allow it.
3. Prove the new copy with the new key.
4. Keep the old private key as long as the oldest copy that needs it. With seven
   daily and four weekly copies that is about five weeks. On the other machine,
   `clicksec-backup-receiver.py list /srv/clicksec-backups` shows which copies
   are left. Then delete the old key.

If somebody may have both the old private key and the copies, a new key does not
protect those copies. Then treat what is in them as known, and change the
passwords and secrets that ClickSec held.

### Set up the machine that keeps the copies

It needs Linux, an SSH server, Python 3.8 or newer, the right time, and enough
space: about the size of the data for the first copy, and what is new or merged
each night for the seven daily and four weekly copies. All of it is one file
system.

1. Make a user, a folder, and a place for the program. As root:

   ```bash
   useradd --system --create-home --shell /bin/sh clicksec-backup
   install -d -m 700 -o clicksec-backup -g clicksec-backup /srv/clicksec-backups
   install -m 755 clicksec-backup-receiver.py /usr/local/bin/clicksec-backup-receiver.py
   ```

2. **Check that the disk can do what the program needs**, before the first copy.
   Give the size you expect, so that a wrong limit is found:

   ```bash
   runuser -u clicksec-backup -- /usr/local/bin/clicksec-backup-receiver.py \
     selftest /srv/clicksec-backups --size-gb 200
   ```

   On ZFS, leave `sync` at `standard`. With `sync=disabled`, a power cut can
   lose a copy that was reported as finished.

3. Allow two SSH keys, in `/home/clicksec-backup/.ssh/authorized_keys`. The
   first is for the ClickSec server and can only add. The second is for the
   person who restores. **Never put the second one on the ClickSec server.**

   ```text
   restrict,command="/usr/local/bin/clicksec-backup-receiver.py receive /srv/clicksec-backups --day-limit-gb 60" ssh-ed25519 AAAA... clicksec-server
   restrict,command="/usr/local/bin/clicksec-backup-receiver.py give /srv/clicksec-backups" ssh-ed25519 AAAA... restore
   ```

   The file and its folder must belong to root, so that nobody who gets into the
   account can change it: `chown -R root:clicksec-backup`, folder mode 750, file
   mode 640. One day may add at most `--day-limit-gb`. It must be larger than
   the first copy.

4. Let this machine clear old copies and check all pieces by its own clock. Make
   `/etc/systemd/system/clicksec-backup-clear.service`:

   ```ini
   [Unit]
   Description=Clear old ClickSec copies and check the others

   [Service]
   Type=oneshot
   User=clicksec-backup
   # The check runs also when nothing was cleared. $$ is how systemd writes $.
   ExecStart=/bin/sh -c '\
     /usr/local/bin/clicksec-backup-receiver.py clear /srv/clicksec-backups --days 7 --weeks 4; \
     cleared=$$?; \
     /usr/local/bin/clicksec-backup-receiver.py check /srv/clicksec-backups && exit $$cleared'
   ```

   and `/etc/systemd/system/clicksec-backup-clear.timer`, some hours after the
   backup:

   ```ini
   [Unit]
   Description=Clear old ClickSec copies every day

   [Timer]
   OnCalendar=*-*-* 09:00:00
   Persistent=true

   [Install]
   WantedBy=timers.target
   ```

   Then:
   `systemctl daemon-reload && systemctl enable --now clicksec-backup-clear.timer`.
   The service shows as failed when `check` finds damage, and when `clear`
   removes nothing. That happens in two cases:

   - No whole copy arrived in the last 36 hours.
   - The list of a copy that should stay cannot be read. Its name is in
     `journalctl -u clicksec-backup-clear`. New copies still arrive, but the
     disk fills up. Look at the disk and run `check` again. If the list stays
     unreadable, that copy cannot be restored. Move its file out of `copies/`,
     and clearing goes on.

### Set up the ClickSec server

It needs Docker, Python 3 and an SSH client.

1. Make an SSH key and connect once, to accept the key of the other machine.
   Compare it with what that machine shows
   (`ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub`):

   ```bash
   install -d -m 700 /etc/clicksec
   ssh-keygen -t ed25519 -N '' -f /etc/clicksec/backup_key
   ssh -T -i /etc/clicksec/backup_key clicksec-backup@backups.example.com </dev/null
   ```

   One line that begins with `{"ok": true` is right.

2. Make `/etc/clicksec/backup.env`, readable for root only:

   ```bash
   CLICKSEC_PROJECT=clicksec
   CLICKSEC_COMPOSE_FILES=/opt/clicksec/docker-compose.yml:/opt/clicksec/docker-compose.reference.yml
   CLICKSEC_BACKUP_TO=clicksec-backup@backups.example.com
   CLICKSEC_BACKUP_SSH="ssh -i /etc/clicksec/backup_key"
   CLICKSEC_BACKUP_PUBLIC_KEY=age1...
   ```

3. Make `/etc/systemd/system/clicksec-backup.service`, with your own paths:

   ```ini
   [Unit]
   Description=Copy ClickSec to another machine, without stopping it
   Requires=docker.service
   After=docker.service network-online.target
   Wants=network-online.target

   [Service]
   Type=oneshot
   WorkingDirectory=/opt/clicksec
   EnvironmentFile=/etc/clicksec/backup.env
   ExecStart=/opt/clicksec/scripts/deploy/clicksec-scheduled-backup.sh
   # Also after it was killed: let go of held data and correct the status file.
   ExecStopPost=/opt/clicksec/scripts/deploy/clicksec-scheduled-backup.sh --clean
   KillMode=mixed
   TimeoutStartSec=12h
   TimeoutStopSec=2min
   Nice=10
   ```

4. Make `/etc/systemd/system/clicksec-backup.timer`, at a quiet hour:

   ```ini
   [Unit]
   Description=Copy ClickSec to another machine every night

   [Timer]
   OnCalendar=*-*-* 03:00:00
   RandomizedDelaySec=5min

   [Install]
   WantedBy=timers.target
   ```

5. Check whether a copy would start:

   ```bash
   cd /opt/clicksec
   set -a; . /etc/clicksec/backup.env; set +a
   scripts/deploy/clicksec-scheduled-backup.sh --check; echo "exit code $?"
   ```

   Run it as the same user as the service. It looks at the containers, volumes
   and settings, asks both databases, tries the encryption, logs in to the other
   machine and compares the free space on both sides. It copies nothing and
   stops nothing. Each line with `PROBLEM` names something to correct, and one
   run shows all that it finds. **The exit code is 0 only if a copy would
   start.** `NOT INCLUDED` names containers that the copy leaves out.

   The size it names is an upper limit. On its first login ever, the program on
   the other machine makes its empty folders and its lock file, as it does for
   every login.

6. Run it once by hand and look at the result:

   ```bash
   systemctl daemon-reload
   systemctl start clicksec-backup.service
   journalctl -u clicksec-backup.service
   ```

**Before you turn the timer on,** go through this list:

- [ ] The private key is in the secret store, and reading it back shows the
      public key that is in `/etc/clicksec/backup.env`.
- [ ] The private key is not on the ClickSec server or on the machine with the
      copies.
- [ ] `selftest` passed on the other machine, and the timer that clears old
      copies runs there.
- [ ] The first backup by hand ended with `state` `ok`, and nobody noticed it.
- [ ] A copy [was proven](#prove-that-a-copy-can-be-restored) **with the key
      fetched from the secret store**.

Only then: `systemctl enable --now clicksec-backup.timer`.

**Memory for the gateway.** The gateway Collector protects itself with a fixed
limit: it begins to refuse logs at about 1 GB. In a container or on a server
with less than about 2 GB for it, it can be killed before that. This figure is
calculated, not tested.

**When ClickHouse does not answer.** The gateway keeps accepted logs in a queue
on its disk and tries again. **A gateway with a managed writer gives up a batch
after 10 minutes without ClickHouse, and those logs are lost.** The gateway of
the reference install without a managed writer goes on trying. The nightly copy
never stops ClickHouse. Keep the 10 minutes in mind when you stop or restart it
for another reason.

| Setting                              | Default                    | Use                                                                    |
| ------------------------------------ | -------------------------- | ---------------------------------------------------------------------- |
| `CLICKSEC_BACKUP_TO`                 | None                       | The user and machine for the copies                                    |
| `CLICKSEC_BACKUP_SSH`                | `ssh`                      | The SSH command, for example with a key                                |
| `CLICKSEC_BACKUP_PUBLIC_KEY`         | None                       | One or more age public keys                                            |
| `CLICKSEC_BACKUP_MIN_FREE_GB`        | 10                         | If less is free on this server, the backup stops itself                |
| `CLICKSEC_BACKUP_MAX_EXTRA_GB`       | 5                          | The most extra space the backup may hold on this server                |
| `CLICKSEC_BACKUP_MAX_MB_PER_SECOND`  | 10                         | How fast to send, in MB a second. See below                            |
| `CLICKSEC_BACKUP_QUEUE_WAIT_SECONDS` | 180                        | How long to wait for logs that are on their way                        |
| `CLICKSEC_BACKUP_STATE`              | `/var/lib/clicksec-backup` | A folder for the status file and the secret behind the names of pieces |

**How fast to send.** The backup sends at most 10 MB a second, so that it leaves
the disk to ClickSec. A first copy of 30 GB then takes at least 51 minutes, and
a night with 5 GB at least 9 minutes. Reading, encrypting and your network can
make it longer. To see how long the last backup took, compare `startedAt` with
`finishedAt` in the status file. Change `CLICKSEC_BACKUP_MAX_MB_PER_SECOND` in
`/etc/clicksec/backup.env`; the next backup uses the new value.

- **Lower it**, for example to 5, if senders wait long for an answer or searches
  get slow while the backup runs.
- **Raise it**, for example to 20, if a backup takes more than a few hours and
  nobody notices it. Watch the first night after the change.

### See that last night's copy is good

The status file is `status/backup-status.json` in the state folder:

```json
{
  "version": 1,
  "state": "ok",
  "startedAt": "2026-01-02T03:00:04Z",
  "finishedAt": "2026-01-02T03:06:10Z",
  "lastGoodAt": "2026-01-02T03:06:10Z",
  "sizeBytes": 123456789,
  "copy": "20260102T030610Z",
  "logsCompleteUpTo": "2026-01-02T03:00:09Z",
  "behind": [],
  "damagedCopies": [],
  "mostExtraBytes": 4096,
  "notIncluded": []
}
```

- `state` must be `ok` and `lastGoodAt` from last night. `sizeBytes` is what was
  sent, not the size of the whole copy.
- The copy holds every log that ClickSec had accepted before `logsCompleteUpTo`,
  and some later ones. If it is `null`, the collectors in `behind` still had
  logs waiting, or could not be asked. The copy is good, but its newest logs may
  be missing.
- `damagedCopies` names older copies in which the other machine found damage.
  The next backup sends such a piece again if ClickSec still has the same data.
  Then the copy is whole again and the name goes away. A copy whose list cannot
  be read stays damaged, and the clearing on the other machine waits for you.
- `notIncluded` names containers that carry the labels of this install but were
  started by hand. They are not in the copy.
- `failed` comes with `failedStep` and sometimes a `reason`: `disk nearly full`,
  `too much extra space`, `disk guard ended` or `killed`. The journal says more.
  ClickSec keeps running after any failure, the older copies stay, and the next
  backup sends only what is still missing.

On the other machine, `clicksec-backup-receiver.py list` and `check` show the
copies.

### Prove that a copy can be restored

The other machine cannot open the copies, so only a restore proves one. **Do
this before you turn the timer on, once a month, and after each upgrade.** You
need a machine that is not the ClickSec server, with Docker, the images of the
same release, free space for all data, and the private key. Let the key come
straight from your secret store:

```bash
WITH_KEY_ON_STDIN \
  env CLICKSEC_BACKUP_SSH="ssh -i restore_key" scripts/deploy/clicksec-prove-backup.sh \
  clicksec-backup@backups.example.com --key -
```

**If reading the key needs an approval, get it first and then start.** The key
is read once, in the first moment, and kept in memory until the end. A long
restore does not need the secret store again, so the approval may run out
meanwhile. Each new start reads the key again, also one with `--check`.

`--key -` reads standard input. `--key` also takes an open descriptor such as
`/dev/fd/3`, or a file that only you can read (`chmod 600`). **Never give the
key itself as an argument or in the environment**: others on that machine could
see it. The program refuses that, and a file that others can read. The key goes
to the helper containers through their input and stays in their memory. It is
gone when they end, also after a failure or Ctrl-C.

If a restore or a proof is killed outright, a folder `/tmp/clicksec-restore-...`
stays behind. Only you can read it, and the key is not in it, but the settings
of the original install are, with their passwords. Remove it.

It rebuilds the newest copy as a closed-off install without published ports,
compares every table and all parts of the events with what was noted during the
backup, starts ClickSec, and removes everything again. The last line of a good
result begins with `{"proved": true`. If you did put the private key in a file,
remove that file afterwards.

**Memory for the restored database.** The new install keeps the memory settings
of the original. MongoDB needs the most while it builds its indexes at the end:
with a cache of 256 MB it used 628 MB when 1.6 GB of records were loaded, and
644 MB with 3.2 GB. A limit of 700 MB was too tight, 1,000 MB was enough. For
another cache size, plan the cache and a third more, and 500 MB on top: about
4.5 GB for a cache of 3 GB. That is an estimate. ClickHouse and the rest of
ClickSec come in addition. If something is killed for lack of memory, the
restore names it.

### Restore such a copy

Follow [Rebuild on a new host](#rebuild-on-a-new-host), but give the other
machine and the private key instead of a backup folder:

```bash
WITH_KEY_ON_STDIN \
  env CLICKSEC_BACKUP_SSH="ssh -i restore_key" scripts/deploy/clicksec-restore.sh \
  clicksec-backup@backups.example.com --key - --new-host /opt/clicksec-restored
```

If reading the key needs an approval, get it before you start. The restore reads
the key once, at the beginning.

`--copy 20260102T030610Z` uses an older one. If the other machine cannot be
reached over SSH, bring its folder here and give that folder instead. This kind
of copy cannot be put back in place over an existing install.

**What is missing afterwards.** Logs that ClickSec accepted after the copy are
not in it, and logs that waited in a collector are not either. Senders that keep
trying send again what they still have.

**Detections go on from the time that the database remembers.** At its first
run, each detection also looks at the time since the copy was made, but never
further back than 50 of its intervals, and at most 6 hours, or 24 hours if its
interval is 15 minutes or more. Earlier hours are not checked again. Logs from
the hours between the copy and the restore are mostly missing, so expect no
findings for them, and perhaps an alert from a detection that fires when logs
are missing. Findings and case changes from those hours are gone too.

## Rebuild on a new host

You need Docker with Compose, Python 3, this source folder, the images of the
**same release** and the backup.

1. **Stop the original install** if it still runs. Two copies with the same
   collector identities must never be connected to the same network.
2. Load the release images: see
   [Portable release images](#portable-release-images).
3. Check that the backup can be restored here. This changes nothing:

   ```bash
   bash scripts/deploy/clicksec-restore.sh /mnt/backups/clicksec/BACKUP \
     --new-host /srv/clicksec --check
   ```

4. Run it again without `--check`.
5. [Check the copy](#check-a-restored-install).

The restore creates new volumes, networks and containers. It starts only the
databases first and compares every table with the counts and hashes in the
backup. The app starts only if all are equal.

| Option                                   | Use                                                                                   |
| ---------------------------------------- | ------------------------------------------------------------------------------------- |
| `--publish app:8080=127.0.0.1:18080`     | Publish only these ports. Repeat it for more. Without it, the original ports are used |
| `--address https://clicksec.example.com` | The web address people will use, if it changed                                        |
| `--isolated`                             | No published ports, and no way out of its network                                     |
| `--discard-unfinished`                   | Remove what a failed restore left, then start over                                    |

It stops before changing anything if:

- a file is damaged, or an encryption key that is still needed is missing;
- the images are from another release. It names the one you need;
- the project already has containers, volumes or networks here, or the folder is
  not empty. It never writes over an install;
- a port is in use, or there is too little disk space.

If a restore stops half-way, correct the cause and run it again with
`--discard-unfinished`. That removes only what that restore made, and refuses to
touch a finished install.

**Copies and older programs.** This version restores all copies made by earlier
versions from version 3 on. A copy with a folder of settings in it has a new
number, 5 or 6. Older programs refuse it: they say that it was made by another
version, or that they need version 2 or 3. Use the programs of this version or a
later one.

**Containers that were started by hand** are not in a backup, so the restore
does not bring them back. It names them. Start them again yourself.

**Afterwards.** The new install runs from `docker-compose.restored.json` in its
folder, which contains secrets. To back it up, set `CLICKSEC_COMPOSE_FILES` to
that file. The original Compose files and `.env` are in `original-settings`,
with their old places in `original-paths.json`; use them at the next upgrade to
go back to the normal files. A folder with settings is in `settings`, under the
name that `original-paths.json` gives for it. Events that passed their expiry
date since the backup are deleted soon after the start, as they would have been
on the original.

## Check a restored install

```bash
bash scripts/deploy/clicksec-check-restore.sh compare /srv/clicksec --result result.json
```

It asks for the email and password of an account that existed before the backup.
Each line says `PASS` or `FAIL`:

- the original password works, and all accounts are the same;
- team settings, sources, saved searches, dashboards, detections and cases are
  the same in every field;
- every encrypted secret can be decrypted;
- every event table has the same count and hash;
- the collectors in the install reconnect with their old identity, without a new
  record or enrolment token;
- a new log arrives. This adds one record from the service `restore-check`;
- a detection runs on its own schedule. This needs one enabled detection.

The result holds names of tables and fields, counts and times, but no contents.
Then open the web page and follow the
[release walk-through](release-walkthrough.md).

## Put the same install back in place

**This overwrites all current data, and everything since the backup is lost.**
Make a new backup first. The original containers, settings and images must still
be there.

```bash
bash scripts/deploy/clicksec-restore.sh /mnt/backups/clicksec/BACKUP --check
bash scripts/deploy/clicksec-restore.sh /mnt/backups/clicksec/BACKUP
```

It refuses if the settings, images or mounts differ from the backup. If it fails
half-way, services stay stopped: correct the cause and run the whole restore
again. Run no other deployment command at the same time. Backups made before
version 3 can only be restored this way, and backups with a `MANIFEST` file not
at all.

## Rehearse with real data

This proves that a backup of the real install works, on the same server, while
the live install keeps running. The copy cannot send anything: its networks have
no way out, so no message, email or webhook can leave, and it cannot reach the
live collectors or be reached by them. Real data never leaves the server. Report
only the output of steps 4, 7, 8 and 9.

**You need**

- a time when ClickSec may be stopped. Step 4 stops it while the data is copied;
- free disk space of about **2.2 times** the data: up to 1.1 for the backup and
  1.1 for the copy. Step 2 shows the size of the data;
- free memory for a second ClickSec: at least 2 GB, and more if the live one
  uses more. Step 2 shows what it uses now;
- the email and password of an account that exists on live.

**Steps**, in the source folder of the installed release, with `BACKUPS` and
`COPY` as folders that do not hold anything yet:

1. Set the names. List every Compose file the live install is deployed with, or
   the backup refuses or misses settings:

   ```bash
   export CLICKSEC_PROJECT=clicksec
   export CLICKSEC_COMPOSE_FILES=docker-compose.yml:docker-compose.reference.yml
   BACKUPS=/srv/rehearsal/backups COPY=/srv/rehearsal/copy
   ```

2. Look at the size of the data, the free disk and the memory in use. Stop here
   if there is too little:

   ```bash
   docker system df -v | grep "${CLICKSEC_PROJECT}_"
   df -h /var/lib/docker /srv
   docker stats --no-stream; free -m
   ```

3. Write down which containers run, to compare in step 5: `docker ps`.
4. Make the backup. ClickSec is stopped during this step:

   ```bash
   time bash scripts/deploy/clicksec-backup.sh "$BACKUPS"
   BACKUP=$(ls -d "$BACKUPS"/clicksec-*)
   ```

5. Check that the live install is back: the same containers run, a new log
   arrives, and the collectors report on the Fleet page. If not, start it as you
   normally do and stop the rehearsal.
6. From here on, use another project name. Everything below touches only this
   name:

   ```bash
   unset CLICKSEC_COMPOSE_FILES
   export CLICKSEC_PROJECT=clicksec-rehearsal
   bash scripts/deploy/clicksec-restore.sh "$BACKUP" --new-host "$COPY" --isolated --check
   ```

7. Build the copy. **Do not leave out `--isolated`**:

   ```bash
   time bash scripts/deploy/clicksec-restore.sh "$BACKUP" --new-host "$COPY" --isolated
   ```

8. Check it. The output must include `PASS  nothing can leave this copy`:

   ```bash
   bash scripts/deploy/clicksec-check-restore.sh compare "$COPY" --result "$COPY/result.json"
   ```

9. Note the memory the copy uses: `docker stats --no-stream`.
10. Remove the copy, then the backup if you do not keep it. Check the project
    name before you press Enter:

    ```bash
    docker compose -p clicksec-rehearsal -f "$COPY/docker-compose.restored.json" down --volumes
    rm -r /srv/rehearsal/copy
    ```

`result.json` contains names of tables and fields, record identifiers, counts
and times. It has no logs, addresses, passwords or names of people.

## What was measured

### A backup made by hand

Two complete runs on made-up data, on 24 December 2026, with release
`0.5.0-dev.12`: 341 MB of data in run 2, with about 400,000 event rows. All
checks passed in both.

|                                  | Run 1, isolated | Run 2, published port |
| -------------------------------- | --------------- | --------------------- |
| Backup, all steps                | 93 s            | 75 s                  |
| ClickSec not fully available     | 69 s            | 60 s                  |
| Size of the backup               | 22 MB           | 20 MB                 |
| Restore, until ClickSec is ready | 77 s            | 68 s                  |
| Checks                           | 19 s            | 42 s                  |
| Memory the copy used             | 910 MB          | 941 MB                |

Of the time ClickSec was away, about 35 seconds were its normal start. The rest,
counting and copying, grows with the data. Made-up events also compress far
better than real ones, so do not expect such a small backup.

**Estimates for a large install**, with 104 million events in 19 GiB. These are
worked out from speeds on the test machine, not measured on such an install. The
[rehearsal](#rehearse-with-real-data) gives the real figures.

|                                  | Estimate         |
| -------------------------------- | ---------------- |
| No logs taken in during a backup | 5 to 12 minutes  |
| Restore, until ClickSec is ready | 10 to 20 minutes |
| Free space a backup needs        | 21 GiB           |
| Size of the backup               | Up to 19 GiB     |
| Free space a restore needs       | 21 GiB more      |

Add the size of the database, RustFS and the queues.

The test install had low memory limits. While it counts, a backup also needs up
to 256 MB for a short-lived container beside the database, and ClickHouse has to
read every event once.

### The nightly copy

Made-up data, on 25 December 2026, with ClickHouse 26.5.7 and MongoDB 5.0.32.

**The database.** MongoDB held 7 million records, 3.3 GB, while other records
kept changing. It ran with a cache of 250 MB.

|                                       | Measured                                |
| ------------------------------------- | --------------------------------------- |
| Time for the dump                     | 15 minutes, slowed down on purpose      |
| Sent, encrypted                       | 793 MB                                  |
| Memory of MongoDB before the dump     | 393 MB                                  |
| Memory of MongoDB during the dump     | 360 to 396 MB                           |
| Space for old versions of the records | About 1 MB, at some 13 changes a second |

The dump reads every record through MongoDB's cache. It fills the cache up to
its set maximum, but not above it, and pushes out some of what searches used
before. If the cache was never full until now, MongoDB will use more memory
after the first backup: up to the set maximum and about 200 MB more.

**Logs, searches and detections while a backup runs.** ClickHouse held 10.4
million events, 1.68 GiB. All the time one sender behaved like a Collector and
one tried each log only once. Together they sent 77,460 logs in 14 minutes. None
was refused, lost or stored twice. Each way was measured twice:

|                                    | No backup       | 10 MB a second (default) | No limit        |
| ---------------------------------- | --------------- | ------------------------ | --------------- |
| Time for the backup                | -               | 216 and 219 s            | 97 and 90 s     |
| Longest wait of a sender           | 2.05 and 0.10 s | 1.85 and 1.98 s          | 0.22 and 1.85 s |
| Search, middle value               | 0.12 and 0.09 s | 0.12 and 0.13 s          | 0.18 and 0.19 s |
| Query of a detection, middle value | 0.17 and 0.12 s | 0.16 and 0.17 s          | 0.27 and 0.23 s |

The helpers of the backup used a quarter to a half of one processor core and
about 300 MB of memory. The backup held no extra disk space that could be seen.
The other machine was a program on the same computer that checked each piece and
threw it away. So the network and a slower disk are not in these figures.

**Two nights and a proof.** The same install, with 10.7 million events, sent its
copies through a real SSH server on the same computer:

|                                                 | Sent, encrypted | Time  |
| ----------------------------------------------- | --------------- | ----- |
| First copy, no limit                            | 1.84 GB         | 79 s  |
| Next copy, 400,000 more logs, 10 MB a second    | 146 MB          | 27 s  |
| Proof of that copy with all 11.1 million events | -               | 173 s |

Both copies together took 1.9 GB on the other machine.

**An estimate for a larger server, not a measurement.** At 10 MB a second, each
10 GB of a first copy takes about 17 minutes. A later night sends the new logs,
and also older ones that ClickHouse has merged into new files since. A restore
needs about 10 minutes for each 10 GB of events, and the database comes on top.

## Portable release images

Build all eight release images with one reviewed commit and one release version,
then create the bundle from the effective reference, preview and release
profiles:

```bash
export CLICKSEC_RELEASE_REVISION=$(git rev-parse HEAD)
export CLICKSEC_RELEASE_VERSION=REPLACE_WITH_RELEASE_VERSION
# Where people find the source of this release. The build writes it into the
# images, and the bundle command refuses images that name another address.
export CLICKSEC_SOURCE_URL=REPLACE_WITH_SOURCE_ADDRESS
docker compose -f docker-compose.yml -f docker-compose.reference.yml \
  --profile preview --profile release build app clicksec-preview-runner \
  otel-collector otel-collector-edge linux-agent-journald db ch-server rustfs
# Set this to the one reviewed RepoDigest produced by exact-image admission.
# The bundle rejects tags, schemes and non-canonical references.
export CLICKSEC_JOURNALD_IMAGE=registry.example.test/clicksec/linux-agent-journald@sha256:REPLACE_WITH_64_LOWERCASE_HEX
release_directory=/path/to/clicksec-release-bundle
python3 scripts/deploy/release_bundle.py bundle "$release_directory" \
  --version "$CLICKSEC_RELEASE_VERSION" \
  --revision "$CLICKSEC_RELEASE_REVISION"
git archive --format=tar.gz \
  --output="$release_directory/source.tar.gz" "$CLICKSEC_RELEASE_REVISION"
python3 - "$release_directory/source.tar.gz" <<'PY'
import sys
import tarfile
with tarfile.open(sys.argv[1], 'r:gz') as archive:
    if any(member.name.removeprefix('./') == '.env' for member in archive):
        raise SystemExit('refusing release archive containing .env')
PY
python3 scripts/deploy/release_bundle.py seal "$release_directory"
```

`CLICKSEC_RELEASE_REVISION` must be the exact commit of the release you deploy.
The eight distinct required images are app, preview runner, gateway Collector,
edge Collector, journald Linux agent, MongoDB, ClickHouse and RustFS. Do not
deploy a partial bundle, a tag-only substitute, or a bundle whose
manifest/release labels name another revision.

The final command prints `release_checksums_sha256=<64-lowercase-hex>`. Publish
that value in the separately authenticated release record; never place a
purported expected value inside the transferred bundle or treat such a file as
authority. Keep the release directory private until it has been reviewed, and
transfer every file together. Before executing any transferred bundle code, copy
the digest from the authenticated release record and verify both the checksum
file and its members:

```bash
(
set -euo pipefail
release_bundle=/path/to/clicksec-release-bundle
expected_release_checksums_sha256=REPLACE_WITH_SHA256_FROM_AUTHENTICATED_RELEASE_RECORD
[[ $expected_release_checksums_sha256 =~ ^[0-9a-f]{64}$ ]]
actual_release_checksums_sha256=$(sha256sum "$release_bundle/SHA256SUMS")
actual_release_checksums_sha256=${actual_release_checksums_sha256%% *}
[[ $actual_release_checksums_sha256 == "$expected_release_checksums_sha256" ]]
(cd "$release_bundle" && sha256sum --strict -c SHA256SUMS)
)
```

Extract the source archive with ordinary source modes, then install the
protected deployment environment after extraction. The root `.gitattributes`
excludes the tracked development `.env` from Git archives; the archive-member
check above must pass before sealing. A `077` extraction umask makes
bind-mounted configuration unreadable to non-root services. Keep the protected
deployment `.env` outside the source archive and copy it into the extracted
candidate only afterward.

```bash
install -d -m 700 <candidate-directory>
(umask 022; tar -xzf <release-directory>/source.tar.gz \
  -C <candidate-directory>)
install -m 600 <protected-current-env> <candidate-directory>/.env
```

Apply the release version, revision and the five server image references to that
protected `.env` without printing it. Keep the candidate root mode `0700`, and
load the images from the exact extracted source:

```bash
python3 <release-directory>/release_bundle.py load <release-directory>
```

Docker archives preserve tags but do not recreate registry digest aliases.
`release.env` therefore maps MongoDB, ClickHouse, RustFS, both server Collector
services and the journald Linux agent to exact release-labelled restorable tags
carried by `images.tar`. The mappings are derived from rendered Compose service
identities, including digest-pinned external Collector repositories and the
canonical journald `repository@sha256` identity, and validation rejects any
value that differs from the manifest. Copy the five server values into the
deployment `.env` before an offline start. The reference services use
`pull_policy: never`, and the loader checks each restored tag against the image
ID in `manifest.json`. Do not pull or retag any image between load and startup.
The archive extracts directly into the candidate source root; no extra prefix
directory is present. Preserve the source archive and image bundle with the data
backup so a replacement guest does not depend on a registry or an unrecorded
checkout. Linux-agent operators pass this same checked `release.env` directly to
`docker-compose.journald.yml`; they do not copy its journald mapping into the
secret Team-settings `.env`. The bundle's manifest also checksum-binds its
portable `release_bundle.py`, so Linux-agent operators do not need the full
monorepo to validate and load it. Agent startup uses the release source's
`start-journald.sh` as one fail-closed transaction. The operator supplies the
separately authenticated release-record digest; the launcher rejects image data
in the operator `.env`, checks the `SHA256SUMS` digest and members before
executing the bundle loader, clears any inherited `CLICKSEC_JOURNALD_IMAGE`, and
passes `.env` before the checked `$release_bundle/release.env`. Compose gives
shell values and later environment files precedence, so this order is part of
the release-lock boundary:

```bash
release_bundle=/path/to/clicksec-release-bundle
expected_release_checksums_sha256=REPLACE_WITH_SHA256_FROM_AUTHENTICATED_RELEASE_RECORD
./start-journald.sh "$release_bundle" "$expected_release_checksums_sha256"
```
