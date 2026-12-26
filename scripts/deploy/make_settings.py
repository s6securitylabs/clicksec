#!/usr/bin/env python3
"""Make the private settings of a ClickSec installation. Never shows a value.

New installation:       make_settings.py
Existing installation:  make_settings.py --existing SETTINGS_FILE
                        shows what is missing and changes nothing; add --write to do it
"""
import argparse
import json
import os
from pathlib import Path
import re
import secrets
import shlex
import subprocess
import sys

SOURCE = Path(__file__).resolve().parents[2]
SETTINGS = 'evaluation.env'
PORTS = 'local.compose.yml'
# Values that older versions had in the source code.
KNOWN = re.compile(r'clicksec-dev-|^rustfsadmin$|^hyperdx is cool')
# An existing installation must keep these. Each is read from the container that uses it.
# The object storage does not tie its data to its keys, so for that one the old public pair
# is a safe answer when the container is gone. The catalog encrypts with its key: never guess.
STORAGE = {'RUSTFS_ACCESS_KEY': 'clicksec-dev-access', 'RUSTFS_SECRET_KEY': 'clicksec-dev-secret-placeholder'}
CATALOG = (('LAKEKEEPER_PG_PASSWORD', 'postgres', 'POSTGRES_PASSWORD'),
           ('LAKEKEEPER_PG_ENCRYPTION_KEY', 'lakekeeper', 'LAKEKEEPER__PG_ENCRYPTION_KEY'))
# ClickHouse reads these two through a file in which & and < have a meaning of their own.
CLICKHOUSE = {'CLICKSEC_CLICKHOUSE_PASSWORD': 'CLICKHOUSE_PASSWORD',
              'CLICKSEC_LAKE_CLICKHOUSE_PASSWORD': 'CLICKSEC_LAKE_CLICKHOUSE_PASSWORD'}
LAKE_SWITCHES = ('CLICKSEC_LAKE_READER_ENABLED', 'CLICKSEC_REPLAY_WORKER_ENABLED')
LOCAL_PORTS = """# Only this machine can reach the web page and the API.
services:
  app:
    ports: !override
      - '127.0.0.1:${HYPERDX_API_PORT}:${HYPERDX_API_PORT}'
      - '127.0.0.1:${HYPERDX_APP_PORT}:${HYPERDX_APP_PORT}'
"""


class Stop(Exception):
    """A sentence for the person at the keyboard. Holds no secret."""


def docker(*arguments, environment=None):
    try:
        result = subprocess.run(['docker', *arguments], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                env={**os.environ, **(environment or {})})
    except FileNotFoundError:
        raise Stop('Docker is not installed or not in your PATH.') from None
    if result.returncode:
        raise Stop('Docker did not answer "docker ' + arguments[0] + '". Is it running, and may you use it?')
    return result.stdout.decode()


def volumes(project):
    """The volumes of a project, under the names they have in the Compose files."""
    return set(docker('volume', 'ls', '--format', '{{.Label "com.docker.compose.volume"}}', '--filter',
                      'label=com.docker.compose.project=' + project).split())


def containers(project):
    """Return {service: {'id', 'running', 'environment'}}."""
    ids = docker('ps', '-aq', '--filter', 'label=com.docker.compose.project=' + project).split()
    result = {}
    for item in json.loads(docker('inspect', *ids)) if ids else []:
        service = item['Config']['Labels'].get('com.docker.compose.service')
        result[service] = {
            'id': item['Id'], 'running': item['State']['Running'],
            'environment': dict(pair.split('=', 1) for pair in item['Config']['Env'] or [])}
    return result


def new_values():
    values = {
        'HYPERDX_API_PORT': '8000', 'HYPERDX_APP_PORT': '8080', 'HYPERDX_OPAMP_PORT': '4320',
        'HYPERDX_APP_URL': 'http://127.0.0.1', 'HYPERDX_API_KEY': '', 'HYPERDX_LOG_LEVEL': 'info',
        'HYPERDX_OTEL_EXPORTER_CLICKHOUSE_DATABASE': 'default', 'CLICKSEC_INGEST_HOST_IP': '127.0.0.1',
        # The page and the images offer the source here. If you change ClickSec, name your own address.
        'CLICKSEC_SOURCE_URL': 'https://github.com/s6securitylabs/clicksec',
        # Compose wants these names of upstream images. ClickSec builds its own.
        'HDX_IMAGE_REPO': 'unused', 'CH_IMAGE_REPO': 'unused', 'IMAGE_NAME_DOCKERHUB': 'unused',
        'NEXT_OTEL_COLLECTOR_IMAGE_NAME_DOCKERHUB': 'unused', 'IMAGE_VERSION': 'unused',
        'EXPRESS_SESSION_SECRET': secrets.token_hex(32),
        'CLICKSEC_CLICKHOUSE_PASSWORD': secrets.token_hex(32),
        'CLICKSEC_LAKE_CLICKHOUSE_PASSWORD': secrets.token_hex(32),
        'RUSTFS_ACCESS_KEY': secrets.token_hex(16),
        'RUSTFS_SECRET_KEY': secrets.token_hex(32),
        'LAKEKEEPER_PG_PASSWORD': secrets.token_hex(32),
        'LAKEKEEPER_PG_ENCRYPTION_KEY': secrets.token_hex(32),
        # Names of the two collectors. These are not secret.
        'GATEWAY_OPAMP_AGENT_INSTANCE_ID': secrets.token_hex(16),
        'EDGE_OPAMP_AGENT_INSTANCE_ID': secrets.token_hex(16),
    }
    revision = subprocess.run(['git', '-C', str(SOURCE), 'rev-parse', 'HEAD'],
                              stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    if revision.returncode == 0:
        values['CLICKSEC_RELEASE_REVISION'] = revision.stdout.decode().strip()
    return values


def write_new(path, text):
    """Fails when the file exists, also when it is a link."""
    descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(descriptor, 'w') as stream:
        stream.write(text)


def make(folder, project):
    for name in (SETTINGS, PORTS):
        if os.path.lexists(folder / name):
            raise Stop(str(folder / name) + ' exists already. Nothing was changed. Keep it for as long as you '
                       'keep the data: without it you cannot sign in to your own databases.')
    if volumes(project):
        raise Stop('There is already a ClickSec with data under the name ' + project + '. Nothing was changed. '
                   'New passwords would not fit that data. Use its own settings file, or see '
                   '"Passwords and keys" in docs/operations.md.')
    folder.mkdir(parents=True, exist_ok=True, mode=0o700)
    write_new(folder / PORTS, LOCAL_PORTS)
    write_new(folder / SETTINGS, ''.join(name + '=' + value + '\n' for name, value in new_values().items()))
    command = ' '.join(['docker compose --env-file', shlex.quote(str(folder / SETTINGS)),
                        '-f docker-compose.yml -f docker-compose.reference.yml -f',
                        shlex.quote(str(folder / PORTS)), '-p', project])
    print('Made your private settings, with passwords and keys of their own:\n  ' + str(folder / SETTINGS)
          + '\nOnly you can read this file. Keep it, with a safe copy, for as long as you keep the data.\n\n'
          'Use ClickSec with this command, from the folder with the source code:\n  ' + command
          + ' ...\nThe next step is "Build and create your account" in docs/getting-started.md.')


def read_settings(path):
    """Names and values. As in Compose, the last line with a name counts."""
    values = {}
    for line in path.read_text().splitlines():
        match = re.match(r'\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$', line)
        if match:
            value = match[2]
            if len(value) > 1 and value[0] == value[-1] and value[0] in '\'"':
                value = value[1:-1]
            values[match[1]] = value
    return values


def quoted(value):
    if re.fullmatch(r'[A-Za-z0-9_./+=:@-]+', value):
        return value
    if "'" in value or '\\' in value or not value.isprintable():
        raise Stop('A value in use has a character that this command cannot write safely. '
                   'Nothing was changed. Add the missing settings by hand.')
    return "'" + value + "'"


def storage_opens(container):
    """Ask the running storage itself, with the keys it was started with."""
    script = ('curl -s -o /dev/null -w "%{http_code}" --aws-sigv4 aws:amz:us-east-1:s3 '
              '--user "$RUSTFS_ACCESS_KEY:$RUSTFS_SECRET_KEY" http://127.0.0.1:9000/')
    return docker('exec', container['id'], 'sh', '-c', script).strip() == '200'


def catalog_opens(container, password):
    # The address of the container itself: on 127.0.0.1 PostgreSQL would not ask for the password.
    script = 'psql -h "$(hostname -i | cut -d" " -f1)" -U postgres -Atc "SELECT 1" 2>/dev/null || true'
    return docker('exec', '-e', 'PGPASSWORD', container['id'], 'sh', '-c', script,
                  environment={'PGPASSWORD': password}).strip() == '1'


CREATE_FIRST = ('No container is left to read it from. Create the containers once with the version of ClickSec '
                'that you used until now ("docker compose ... create", with its own files), then run this again.')


def missing_values(settings, project):
    """Return ({name: value}, [what was found]). Never makes up a value for stored data."""
    here, stored = containers(project), volumes(project)
    if not here and not stored:
        raise Stop('This machine has no ClickSec with the name ' + project + '. Nothing was changed. '
                   'Give the right name with --project; "docker compose ls -a" shows them.')
    add, found = {}, []

    def note(names, text):
        found.append(' and '.join(names) + ': ' + text)

    def from_container(name, service, variable):
        value = here.get(service, {}).get('environment', {}).get(variable)
        if not value:
            raise Stop(name + ' is missing in your settings. Nothing was changed. ' + CREATE_FIRST)
        return value

    names = list(STORAGE)
    if all(settings.get(name) for name in names):
        note(names, 'in your settings already.')
    elif 'ref_rustfs_data' not in stored and 'rustfs' not in here:
        add.update({name: secrets.token_hex(32 if 'SECRET' in name else 16) for name in names})
        note(names, 'missing, and there is no object storage yet. It gets new random keys.')
    else:
        environment = here.get('rustfs', {}).get('environment', {})
        in_use = all(environment.get(name) for name in names)
        values = {name: environment[name] for name in names} if in_use else dict(STORAGE)
        if in_use and any(settings.get(name) not in (None, '', values[name]) for name in names):
            raise Stop('One of ' + ' and '.join(names) + ' is in your settings, but the object storage runs with '
                       'another value. Nothing was changed. Correct your settings first.')
        if not in_use:
            checked = 'No container has them any more, so these are the ones that older versions used.'
        elif not here['rustfs']['running']:
            checked = 'The storage is not running, so they were not tried.'
        elif storage_opens(here['rustfs']):
            checked = 'They were tried and open the storage.'
        else:
            raise Stop('The object storage refuses the keys it was started with. Nothing was changed.')
        add.update({name: value for name, value in values.items() if not settings.get(name)})
        note(names, 'missing. The keys in use until now are kept. ' + checked)

    names = [name for name, _, _ in CATALOG]
    if 'ref_pg_data' not in stored and 'postgres' not in here:
        note(names, 'not needed. This installation has no lake catalog.')
    else:
        for name, service, variable in CATALOG:
            if settings.get(name):
                note([name], 'in your settings already.')
                continue
            value = from_container(name, service, variable)
            checked = ''
            if service == 'postgres':
                if not here[service]['running']:
                    checked = ' The catalog is not running, so it was not tried.'
                elif catalog_opens(here[service], value):
                    checked = ' It was tried and opens the catalog.'
                else:
                    raise Stop('The lake catalog refuses the password it was started with, so it was changed '
                               'inside the database. Nothing was changed. Add ' + name + ' by hand.')
            add[name] = value
            note([name], 'missing. The value in use now is kept.' + checked)

    name = 'CLICKSEC_LAKE_CLICKHOUSE_PASSWORD'
    app = here.get('app', {}).get('environment', {})
    if settings.get(name):
        note([name], 'in your settings already.')
    elif any((settings.get(switch) or app.get(switch)) == 'true' for switch in LAKE_SWITCHES):
        # It protects a ClickHouse user, not stored data, so a new one is safe.
        value = here.get('ch-server', {}).get('environment', {}).get(name)
        add[name] = value or secrets.token_hex(32)
        note([name], 'missing, and the lake reader or the restore from the archive is on. '
             + ('The value in use now is kept.' if value else 'It gets a new random value.'))
    else:
        note([name], 'not needed. The lake reader and the restore from the archive are off.')
    return add, found


def unusable(settings, project):
    """Names of ClickHouse passwords with a character that keeps ClickHouse from starting."""
    environment = containers(project).get('ch-server', {}).get('environment', {})
    return [name for name, variable in CLICKHOUSE.items()
            if re.search('[&<]', settings.get(name) or environment.get(variable, ''))]


def existing(path, project, write):
    if path.is_symlink() or not path.is_file():
        raise Stop('There is no settings file ' + str(path) + ' (a link is not accepted).')
    settings = read_settings(path)
    add, found = missing_values(settings, project)
    lines = [name + '=' + quoted(value) + '\n' for name, value in add.items()]
    print('Settings of ' + project + ' in ' + str(path) + ':')
    for item in found:
        print('- ' + item)

    values = {**settings, **add}
    broken = unusable(values, project)
    if broken:
        print('WARNING: ' + ' and '.join(broken) + ' has the character & or < in it. ClickHouse does not start '
              'with that. Change it before you start the new version.')
    known = [name for name in sorted(values) if KNOWN.search(values[name]) and name in
             {'EXPRESS_SESSION_SECRET', *STORAGE, *(name for name, _, _ in CATALOG)}]
    if known:
        print('WARNING: everyone can read the value of ' + ', '.join(known) + ' in the source code.')
    for name, what in (('EXPRESS_SESSION_SECRET', 'signs the sign-in cookies'),
                       ('CLICKSEC_CLICKHOUSE_PASSWORD', 'protects ClickHouse')):
        if not values.get(name):
            print('WARNING: ' + name + ' is not set. It ' + what + '. ClickSec still starts.')
    if broken or known or not values.get('EXPRESS_SESSION_SECRET') or not values.get('CLICKSEC_CLICKHOUSE_PASSWORD'):
        print('How to change this without losing access: "Passwords and keys" in docs/operations.md.')

    if not lines:
        print('Nothing has to be added.')
    elif not write:
        print('Nothing was changed. To add ' + ', '.join(add) + ', run the same command with --write.')
    else:
        text = path.read_bytes()
        with path.open('ab') as stream:
            os.fchmod(stream.fileno(), 0o600)
            stream.write((('' if not text or text.endswith(b'\n') else '\n') + ''.join(lines)).encode())
            stream.flush()
            os.fsync(stream.fileno())
        print('Added ' + ', '.join(add) + '. Only the owner can read the file now.')


def main(arguments=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('folder', nargs='?', type=Path, help='where a new installation keeps its settings; default '
                        'CLICKSEC_EVAL_DIR, or ~/.local/share/clicksec-eval')
    parser.add_argument('--existing', type=Path, metavar='SETTINGS_FILE',
                        help='look at the settings file of an installation that already has data')
    parser.add_argument('--write', action='store_true', help='with --existing: add what is missing')
    parser.add_argument('--project', help='Compose project name; default clicksec-reference, '
                        'or clicksec with --existing')
    options = parser.parse_args(arguments)
    project = options.project or ('clicksec' if options.existing else 'clicksec-reference')
    if not re.fullmatch(r'[a-z0-9][a-z0-9_-]*', project):
        parser.error('that is not a Compose project name')
    if options.existing:
        if options.folder:
            parser.error('give either a folder or --existing')
        existing(options.existing.absolute(), project, options.write)
    elif options.write:
        parser.error('--write goes with --existing')
    else:
        folder = options.folder or Path(os.environ.get('CLICKSEC_EVAL_DIR')
                                        or Path.home() / '.local/share/clicksec-eval')
        make(folder.absolute(), project)


if __name__ == '__main__':
    try:
        main()
    except Stop as stop:
        sys.exit('STOPPED: ' + str(stop))
    except OSError as error:
        sys.exit('STOPPED: ' + (error.strerror or 'the file could not be used') + ': ' + str(error.filename or ''))
