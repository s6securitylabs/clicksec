# A backup that stops nothing: the design

ClickSec makes a copy of itself every night while it keeps collecting logs. The
copy goes straight to another machine. The ClickSec server keeps none. For the
steps to set it up and to restore, see
[recovery operations](recovery-operations.md).

## The idea

The data leaves the server in **pieces**, and each piece is encrypted before it
leaves. A copy is a list of the pieces it needs. The next night only pieces that
the other machine does not have yet are sent. Every copy is complete by itself:
no copy needs an older copy, only pieces, and a piece stays for as long as one
list names it.

## How ClickHouse is copied

ClickHouse stores events in parts. A finished part never changes; it is only
replaced by a merged one. We tried three ways, on ClickHouse 26.5.7 and 26.8.2,
with the same results:

| Way                                                | Extra space on the server                                       | Other machine | Next night                                              |
| -------------------------------------------------- | --------------------------------------------------------------- | ------------- | ------------------------------------------------------- |
| `BACKUP DATABASE`                                  | A full copy first, or S3 on the other machine                   | S3            | New parts only, but unusable without the earlier backup |
| Hold all tables with hard links (`FREEZE`)         | Nothing at first; up to a full copy if everything is merged     | SSH           | New parts only                                          |
| **Hold a few days of a table at a time, and send** | Only what is merged during those minutes; stops at a set amount | SSH           | New parts only                                          |

We use the third. The program asks ClickHouse for its list of parts, with the
hash that ClickHouse keeps of each. Parts the other machine has are skipped. For
the rest, it holds a small group of days, sends them, and lets them go.

## Up to which moment a copy is complete

- The backup notes the time and then waits until every log that the collectors
  had accepted before it is in ClickHouse. It reads this from the queues of the
  collectors. **The copy holds all logs accepted before that time, and some
  after it.**
- The wait has a limit of three minutes. If ClickHouse or the gateway is behind,
  the backup still goes on. The copy and the status file then say that the time
  is unknown and which collector was behind.
- The queues are not copied. A file that changes all the time can be broken in a
  copy, and its logs would arrive twice.
- The copy records the name, hash and number of rows of every part. After a
  restore, ClickHouse must report exactly the same list before ClickSec starts.
- The 15-minute summaries may be a moment newer than the logs they are made of.

## The database

MongoDB is read through one snapshot, so the whole dump is one moment, also
while people work. We tried it on MongoDB 5.0.32 and 8.0.30. MongoDB forgets old
moments after five minutes. While the dump runs, the backup asks it to remember
ten minutes more than the dump has needed so far, and puts the setting back
afterwards, also when the backup is killed. It never puts back more than
MongoDB's usual five minutes, also if somebody had set more, because a high value
may be left over from a backup that was killed. Remembering costs memory and disk
space, because old versions of changed records are kept; the disk guard counts
that space too. If MongoDB does forget the moment, the dump fails and no copy is
made. It never mixes two moments.

The release image has no `mongodump`, so a small script does it with the
database driver that is in the app image. It counts and hashes all records, and
the restore compares that. Only `recovery_database.py` and `recovery_dump.cjs`
know about MongoDB; PostgreSQL will replace those two.

## The order

Settings, events, database, encryption keys, then stored objects and collector
identities. The database comes after the events and before the keys and objects,
so everything the database names is in the copy.

## Who can read and who can delete

- Pieces are encrypted with [age](https://age-encryption.org), a well-known tool
  that is already in the app image. It fits: it encrypts a stream of any size to
  a **public** key. The server has only that key and cannot open its own old
  copies.
- The **private** key is on neither machine. Without it no copy can be opened,
  so keep it in two safe places.
- Not hidden from the other machine: when copies are made, and how many pieces
  they have and how large those are.
- Encryption does not prove who made a copy. Somebody who took over either
  machine could make false copies. They could not change an old one unnoticed on
  the server's side, because the other machine never replaces a piece.

We compared two ways to protect old copies from somebody who took over the
server:

|                                          | The other machine fetches them     | The server sends, and can only add                      |
| ---------------------------------------- | ---------------------------------- | ------------------------------------------------------- |
| Can the server delete old copies?        | No                                 | No                                                      |
| What does the other machine need?        | A login on the ClickSec server     | One SSH account that can start one small program        |
| What if the other machine is taken over? | The attacker can get to the server | The attacker finds encrypted pieces and can delete them |

We use the second. The account can ask which pieces exist, add new ones and
finish a copy. It cannot read, replace or delete.

**The other machine clears old copies by its own clock.** It keeps every copy of
the last seven days and the first whole copy of each week for four weeks. So bad
copies sent for some days cannot push out all good ones. One day may add only a
set amount, and some disk space always stays free. If no complete copy arrived
in the last 36 hours, nothing is cleared at all. When it clears, it removes the
lists first and then the pieces that no list names. An interruption can leave
spare pieces, never a copy without its pieces.

It also reads all pieces again each day. **A damaged piece is set aside**, so
the server no longer finds it there and sends it again, if it still has that
data. The status on the server names the copies that lack a piece until then.
A list that cannot be read counts as a damaged copy. New copies still arrive,
but nothing is cleared while a copy that should stay has such a list, because
nobody can tell which pieces it needs.

## The private key

The ClickSec server holds only public keys. The private key lives in a secret
store, and a restore or a proof takes it from a pipe, an open descriptor or a
file that nobody else can read. It reaches the helper containers through their
input and stays in their memory, so it is in no list of processes, no
`docker inspect`, no log and not in the restored install.

A backup can be made for two public keys, and each private key alone opens it.
The names of the pieces depend on the public keys. A change of keys therefore
sends everything once more, and no copy ever needs an old and a new key
together.

## Protecting the running server

- Each helper of the backup gets at most one processor core, and less when
  ClickSec needs it. It sends at most 10 MB a second, which a setting can
  change.
- The helper containers run with Docker's own log switched off. Docker would
  otherwise write everything that they send into a log file on the server, which
  is a second copy of the data.
- A guard watches the disk each second. If free space falls below a set amount,
  or the held parts need more than a set amount, it lets them go at once and
  stops the backup. The status file says why.
- The guard is a container of its own. It also cleans up when the backup is
  killed outright. After a power cut, the next backup cleans up first.
- Nothing is ever stopped, so a killed backup leaves ClickSec running.

## Knowing that a copy can be restored

The other machine cannot open the copies. It can only check that each arrived
whole, and read them all again for damage. **Only a restore proves a copy.** One
command restores the newest copy to a closed-off install, compares everything,
reports and removes it again. Do this once a month and after each upgrade. It
needs the private key and a machine with Docker, the images of the same release,
and free space for the full, unpacked data. That machine must not be the
ClickSec server.

## What the other machine needs

- Linux with an SSH server and Python 3.8 or newer. No S3, no Docker, no root
  for the program. A container without privileges will do.
- One file system for the whole folder, with room for the first copy, seven days
  of new data and four weekly copies. After an upgrade that rewrites all tables,
  one night is as large as the first copy.
- The right time, because it decides by date what is old.
- A connection that can carry a full copy in one night. An interrupted copy goes
  on with the pieces that are missing.
