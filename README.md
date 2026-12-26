<h1 align="center">ClickSec</h1>
<p align="center"><strong>Your logs. Your infrastructure. Your answers.</strong></p>
<p align="center">Free, open-source log search, dashboards, and alerts on infrastructure you control.</p>
<p align="center">
  <a href="docs/getting-started.md">Set up</a> ·
  <a href="docs/demo.md">Try it</a> ·
  <a href="docs/known-limitations.md">Known limits</a> ·
  <a href="#report-a-problem">Report a problem</a>
</p>

> **This is a preview. It is not ready for production.** Things will change, and
> some do not work yet. Try it on one machine, with made-up logs or logs that
> you also keep somewhere else, and do not put it on the internet. Please read
> the [known limits](docs/known-limitations.md) first.

## What it is

ClickSec collects logs, stores them in ClickHouse, and lets you search them, put
them on dashboards and get an alert when something happens. You run all of it
yourself. It is built on [HyperDX](https://github.com/hyperdxio/hyperdx).

**For whom:** people who look after servers or security, who want to try an open
alternative to Splunk, and who are at home with Docker and a terminal. It cannot
do everything that Splunk can. If you need something finished today, this is too
early for you.

| What you want to do | How                                                         |
| ------------------- | ----------------------------------------------------------- |
| Find an event       | Search the text and the fields of your logs.                |
| Come back to it     | Save the search, with its columns.                          |
| Watch new events    | Turn on Live in Search or on a dashboard.                   |
| Show it to others   | Put charts and tables on a dashboard.                       |
| Hear about it       | Make an alert rule. It can call a webhook or send an email. |

## Install

You need a Linux machine with an x86-64 processor, Docker and Git. There are no
ready-made images: you build them from this source.

1. [Set up ClickSec](docs/getting-started.md): make your own passwords, build,
   start, create your account and connect the two Collectors.
2. [Send it some made-up logs](docs/demo.md), find them, and see an alert fire.
3. [Operations](docs/operations.md): where the data is, how to keep it, and what
   to do when something is wrong.

## How it fits together

```mermaid
flowchart LR
  Logs[Your logs] --> Collector[OpenTelemetry Collector]
  Collector --> CH[ClickHouse: logs]
  UI[ClickSec: search, dashboards, alerts] --> CH
  UI --> Mongo[MongoDB: accounts and settings]
```

## Report a problem

- **Something is broken or unclear:** open an
  [issue](https://github.com/s6securitylabs/clicksec/issues). Say what you did,
  what you expected and what happened, and which version you use: it is in the
  **Help** menu, under **Source code**.
- **A security problem:** please do not open an issue. Write to us privately, as
  [Security](SECURITY.md) says.

Leave out passwords, keys, host names and real logs.

## More

- [Known limits](docs/known-limitations.md)
- [About this preview](docs/release-notes.md)
- [Contributing](CONTRIBUTING.md)
- [Licences and where ClickSec comes from](docs/upstream-and-license.md)

## Licence

ClickSec is Copyright (C) 2026 S6 Studios and is licensed under the
[GNU AGPL, version 3 only](LICENSE). The HyperDX code in it keeps its
[MIT licence](licenses/HyperDX-MIT.txt), Copyright (c) 2023 DeploySentinel, Inc.
[NOTICE](NOTICE) lists the others. If you change ClickSec and let others use it
over a network, you have to offer them your source as well;
[here is how](docs/upstream-and-license.md#if-you-change-clicksec).
