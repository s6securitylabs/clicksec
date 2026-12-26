# Known limits

[Home](../README.md) · [Set up](getting-started.md) ·
[Operations](operations.md) · [Security](../SECURITY.md)

This is a **preview, not ready for production**. Try it on one machine, with
made-up logs or logs that you also keep somewhere else. This page says what you
have to know before you use it.

## Who can do what

- **Keep it on your own machine or network.** The setup guide opens ClickSec
  only to the machine it runs on. Without that extra file, the web page and the
  API can be reached from your whole network, without encryption. Do not put it
  on the internet.
- **The first visitor owns it.** Whoever registers first on a new installation
  becomes its owner. Register before you give others access.
- **People who may change Collector settings can make a Collector read files and
  send data elsewhere.** Give that right only to people you trust with the
  machines the Collectors run on.
- **All Collectors of a team use the same key.** Whoever has it can send logs in
  the name of any of them, and you cannot shut out just one. Protect it like a
  password.
- **A saved connection keeps its password when you change its address.** The
  password then goes to the new address. Check the address first.
- **MongoDB has no password.** Only the app can reach it. Do not publish its
  port, and do not add other containers to its network.
- **One team for each installation.** ClickHouse does not keep teams apart.
- What a log says about itself, such as a host name inside its text, is only as
  reliable as its sender. See
  [Fields and levels from the text](clicksec/log-fields.md).

## Heavy queries

ClickSec [limits people's queries](operations.md#limits-on-queries): how many
run at once, how long one takes and how much memory it uses. More queries wait
for their turn, so that alerts and new logs keep a place.

**Not limited** are the rows a query reads, the size of its result, and its use
of the processor. Many heavy queries can still slow everything down that uses
the same ClickHouse. Alert rules have
[limits of their own](clicksec/alert-search-limits.md).

## More than one app process

Run one `app` container. ClickSec counts some of its limits, such as the number
of requests at once, in each process by itself: with two processes everybody
gets twice as much. More than one has not been tested.

## Logs and pipelines

- **A log can arrive twice.** ClickSec sends again when it is not sure that a
  log was stored. It does not promise that each log is there exactly once.
- **Queues can fill up.** Each standard queue holds up to 1 GiB. When it is
  full, new logs are refused, and the sender has to try again. The edge
  Collector drops logs that the gateway refuses for good, for example because of
  a wrong key.
- **A pipeline that runs cannot be turned off, deleted or sent elsewhere.** Make
  a new one instead.
- **A Collector that you remove does not send what still waits in it.** Let its
  queue empty first.
- **Logs with a time far from now are set aside** and do not show up in Search.
  See [Logs with a time far from now](clicksec/old-logs.md).

## Search and live views

- A live view keeps the newest pages only. When the connection breaks, rows can
  be missing or show twice. Search the same time again to be sure.
- Somebody who may edit a detection sometimes lands on its second tab. Click the
  tab you want.
- **Some help links lead to the guides of ClickStack**, which ClickSec comes
  from, for example those about search words and about sending logs from a
  program. Not everything there is the same in ClickSec.
- **An ordinary log cannot be added to an investigation**, although the empty
  page tells you to add one from Search. "Add to investigation" is greyed out
  there, because logs that come in the standard way have no event ID. Only logs
  from a pipeline of your own have one. You can still add what an alert found,
  and copy the text of a log into the summary.
- **"Give feedback" in the Help menu sends nothing by default**, although it
  says thank you. It only works when you collect
  [telemetry from browsers](operations.md). Please
  [open an issue](../README.md#report-a-problem) instead.

## Databases

- **The MongoDB driver has an open security report** (CVE-2026-126837). It
  concerns addresses that start with `mongodb+srv://`. ClickSec refuses to start
  with such an address, so that part of the driver does not run. The repaired
  driver does not fit yet.
- `docker-compose.yml` alone starts MongoDB 5.0, which no longer gets regular
  updates. The setup guide uses MongoDB 8.0.
- There is no copy on a second machine and no switching over when a machine
  fails.

## Backup

There are [scripts for backup and restore](clicksec/recovery-operations.md).
They have only been tried on small test installations. Do not rely on them until
you have restored a copy of your own and looked at your logs in it. The check
after a restore can report that saved searches differ although their records are
the same.

## Not tested

- large amounts of logs, or many people at once
- ARM processors: the images are built for `linux/amd64` only
- Kubernetes, and more than one machine
- the optional data lake (the `firehose` profile) and the preview runner in this
  preview. In one of our tests with the archive on, the memory of the `app`
  container grew to 3 GB in a minute; we do not know why yet
- the all-in-one images; build the ones in the setup guide instead
- going back to an older version after an upgrade

Did you find something that is not on this page? Please tell us:
[how to report a problem](../README.md#report-a-problem).
