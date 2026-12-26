# Get started with ClickSec

[Home](../README.md) · [Demo](demo.md) · [Operations](operations.md)

This guide takes you from the source to a running ClickSec on one machine, with
an account and two Collectors. It is a preview: use made-up logs first, and read
the [known limits](known-limitations.md) before you send it anything else.

## Before you start

You need:

- a Linux machine with an x86-64 processor, or Windows with WSL2;
- Docker with Compose 2.24.4 or later, Git, Bash, Python 3 and a browser;
- at least 20 GB of free disk for the build. The six finished images take about
  4.5 GB of it;
- memory: we only tried it on a machine with 20 GB. With few logs, ClickSec
  itself used about 2.5 GB;
- these local ports free: 8000, 8080, 4317, 4318, 4319, 5514, 8888, 13133,
  24225, 29000 and 29010.

Get the source and go into its folder. All commands below run there. Use a fresh
copy that you use for nothing else, because one step removes files from it:

```bash
git clone https://github.com/s6securitylabs/clicksec.git
cd clicksec
```

## Make your own settings

Open a new terminal: settings that are already in your shell would replace the
ones in the settings file. The source has a few `.env` files with settings for
developers. Remove them, so that they do not end up in your images:

```bash
git ls-files -z | grep -zE '(^|/)\.env[^/]*$' | xargs -0r rm -f --
```

ClickSec has no built-in passwords or keys. The next command makes long random
ones that only your installation has. It shows none of them, only you can read
the file, and it never replaces a file that is already there:

```bash
export CLICKSEC_EVAL_DIR="$HOME/.local/share/clicksec-eval"
python3 scripts/deploy/make_settings.py
```

Keep that folder, and a safe copy of it, for as long as you keep the data.
Without it you cannot sign in to your own databases. What each value is for, and
how to change it, is in [Passwords and keys](operations.md#passwords-and-keys).

The command also made `local.compose.yml`. It opens the web page and the API
only to your own machine; without it, your whole network can reach them. Define
this short command, which always uses it:

```bash
clicksec() {
  CLICKSEC_RELEASE_REVISION="$(git rev-parse HEAD)" \
    docker compose --env-file "$CLICKSEC_EVAL_DIR/evaluation.env" \
    -f docker-compose.yml -f docker-compose.reference.yml \
    -f "$CLICKSEC_EVAL_DIR/local.compose.yml" -p clicksec-reference "$@"
}
clicksec config --quiet
```

The last line shows nothing when all is well. If you open another terminal
later, go into the folder, repeat the `export` line and define `clicksec` again.
Do not make the settings again.

## Build and create your account

Build one image after another; together they need much more memory:

```bash
for image in rustfs ch-server db otel-collector otel-collector-edge app; do
  clicksec build "$image" || break
done
```

This takes a while the first time, because it downloads a lot; the app and the
Collector take longest. If a build stops for lack of memory, make the Go
compiler use less. It is slower, but the result is the same:

```bash
clicksec build --build-arg GOFLAGS=-p=2 --build-arg GOMAXPROCS=2 \
  --build-arg GOGC=40 --build-arg GOMEMLIMIT=3500MiB otel-collector
```

Then start the app and its databases:

```bash
clicksec up -d --no-build db reference-mongo-init ch-server rustfs app
clicksec ps
```

`clicksec ps` shows `app`, `ch-server`, `db` and `rustfs` as **healthy** after a
minute or so. Open `http://127.0.0.1:8080` and create the first account. **Do
this straight away: whoever registers first owns the installation.** ClickSec
then sets up your team, its connection to ClickHouse and the usual log sources.
Search still shows an error: the tables for the logs come with the first
Collector, in the next step.

## Connect the two Collectors

A Collector takes in logs and stores them. The **gateway** writes to the
database; the **edge** receives logs near their source and passes them on. Each
needs its own token to introduce itself.

1. Show the two names that the settings file made for them:

   ```bash
   grep AGENT_INSTANCE_ID "$CLICKSEC_EVAL_DIR/evaluation.env"
   ```

2. In ClickSec, open **Fleet** and find **Credentials and enrollment**. Paste
   the `GATEWAY_…` value as **Collector instance UID**, choose the role
   **Gateway**, and click **Issue enrollment token**. Copy the token: it is
   shown only once.
3. Do the same with the `EDGE_…` value and the role **Edge**.
4. Copy the **Ingestion API Key** from **Team settings**, under **API &
   Agents**.
5. Run this. It asks for the key and the two tokens without showing them, and
   puts them in your settings file:

```bash
python3 - <<'PYKEYS'
import getpass, os, pathlib
path = pathlib.Path(os.environ['CLICKSEC_EVAL_DIR']) / 'evaluation.env'
values = dict(line.split('=', 1) for line in path.read_text().splitlines())
for name, prompt in [
    ('HYPERDX_API_KEY', 'Team ingestion API key: '),
    ('GATEWAY_OPAMP_AGENT_AUTH', 'Gateway enrollment token: '),
    ('EDGE_OPAMP_AGENT_AUTH', 'Edge enrollment token: '),
]:
    value = getpass.getpass(prompt).strip()
    if not value or any(c in value for c in '\r\n$#\"\' '):
        raise SystemExit('That does not look right. Nothing was changed.')
    values[name] = value
values['EDGE_INGESTION_API_KEY'] = values['HYPERDX_API_KEY']
path.write_text(''.join(f'{k}={v}\n' for k, v in values.items()))
PYKEYS
clicksec up -d --no-build app otel-collector otel-collector-edge
```

Within about a minute, **Fleet** shows **Healthy agents: 2 of 2**, and the list
below says **Applied** for both. If not, see
[Troubleshooting](operations.md#troubleshooting).

The tokens expire. From now on the Collectors use the team's key instead, so
write that in their place and start them once more:

```bash
python3 - <<'PYSWAP'
import os, pathlib
path = pathlib.Path(os.environ['CLICKSEC_EVAL_DIR']) / 'evaluation.env'
values = dict(line.split('=', 1) for line in path.read_text().splitlines())
for name in ('GATEWAY_OPAMP_AGENT_AUTH', 'EDGE_OPAMP_AGENT_AUTH'):
    values[name] = values['HYPERDX_API_KEY']
path.write_text(''.join(f'{k}={v}\n' for k, v in values.items()))
PYSWAP
clicksec up -d --no-build --force-recreate otel-collector otel-collector-edge
```

Look in **Fleet** again after a minute: it must still say **2 of 2**, with a new
time under **Last seen**. Now [send some made-up logs](demo.md), find them, and
see an alert fire.

## Stop and start

```bash
clicksec stop
clicksec start
```

Do not add `--volumes` or `-v` to a `clicksec down` command: that deletes your
logs and accounts. Before you upgrade, or change a password, read
[Operations](operations.md).
