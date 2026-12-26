#!/usr/bin/env python3
"""Own one bounded synthetic Compose project for the lifetime of a test command."""
import argparse
import copy
import importlib.util
import json
import os
from pathlib import Path
import re
import signal
import shutil
import subprocess
import sys
import tempfile
import time
import uuid

GATE = 'clicksec-test-admission'
LABEL = 'io.clicksec.test.owner'
MAX_SECONDS = 3600


class Stopped(Exception):
    def __init__(self, code):
        self.code = code


def payload_docker(binary, project, compose, args):
    """Permit fixture inspection and execution, never a second lifecycle owner.

    The supported test scripts invoke Docker through PATH. This adapter is for
    those scripts, not a sandbox for hostile code with host daemon access.
    """
    allowed = bool(args) and args[0] in ('ps', 'inspect', 'logs', 'top', 'port', 'version')
    if args[:2] in (['image', 'inspect'], ['network', 'inspect'], ['network', 'ls'],
                   ['volume', 'inspect'], ['volume', 'ls']):
        allowed = True
    prefix = ['compose', '-p', project, '-f', compose]
    if args[:5] == prefix:
        tail = args[5:]
        allowed = bool(tail) and tail[0] in ('images', 'ps', 'logs')
        if tail[:2] == ['exec', '-T'] and len(tail) >= 4:
            allowed = tail[2] in json.loads(Path(compose).read_text())['services']
    if args[:1] == ['exec'] and len(args) >= 3 and not args[1].startswith('-'):
        owner = subprocess.check_output([binary, 'inspect', '--format',
            '{{ index .Config.Labels "' + LABEL + '" }}', args[1]], text=True, timeout=10).strip()
        allowed = owner == project
    if not allowed:
        raise ValueError('Unowned Docker fixture operation refused; declare fixtures in the bounded Compose input')
    os.execv(binary, [binary, *args])


def bounded_config(config, project, selected):
    services = config['services']
    wanted = set(selected or services)
    pending = list(wanted)
    while pending:
        name = pending.pop()
        if name not in services:
            raise ValueError('Unknown service: ' + name)
        for dep in services[name].get('depends_on', {}):
            if dep not in wanted:
                wanted.add(dep)
                pending.append(dep)
    if not wanted:
        raise ValueError('No test services selected')
    # Reserve one CPU and 2 GiB for the host test process and its children.
    cpu = int(3_000_000 / len(wanted)) / 1_000_000
    memory = (6 * 1024 ** 3) // len(wanted)
    for kind in ('volumes', 'networks'):
        for name, entry in config.get(kind, {}).items():
            if entry.get('external') or entry.get('name', project + '_' + name) != project + '_' + name:
                raise ValueError('Test resources must be project-owned: ' + name)
    for name in wanted:
        service = services[name]
        if (service.get('container_name') or service.get('privileged') or
                service.get('network_mode') not in (None, 'none') or service.get('pid') or
                service.get('ipc') or service.get('devices') or service.get('volumes_from') or
                service.get('cgroup_parent') or service.get('use_api_socket')):
            raise ValueError('Service escapes test isolation: ' + name)
        for mount in service.get('volumes', []):
            if mount['type'] == 'bind' and (not mount.get('read_only') or 'docker.sock' in mount['source']):
                raise ValueError('Test bind mounts must be read-only and cannot expose Docker: ' + name)
        deploy = service.get('deploy', {})
        if deploy.get('replicas', 1) != 1 or service.get('scale', 1) != 1:
            raise ValueError('Test services must have one replica: ' + name)
        limits = deploy.get('resources', {}).get('limits', {})
        service_cpu = min(cpu, float(service.get('cpus', cpu)), float(limits.get('cpus', cpu)))
        service_memory = min(memory, int(service.get('mem_limit', memory)), int(limits.get('memory', memory)))
        pids = int(service.get('pids_limit', 512))
        if pids <= 0:
            pids = 512
        if service_cpu <= 0 or service_memory <= 0:
            raise ValueError('Test resource limits must be positive')
        service.pop('deploy', None)
        service.pop('build', None)
        service.pop('profiles', None)
        if not service.get('image'):
            raise ValueError('Build the test image before running: ' + name)
        service.update(init=True, cpus=service_cpu, mem_limit=service_memory, memswap_limit=service_memory,
                       pids_limit=min(512, pids), restart='no', pull_policy='never')
        service.setdefault('labels', {})[LABEL] = project
    config['services'] = {name: services[name] for name in sorted(wanted)}
    config['name'] = project
    return config


def installer_inputs(bundle, pin):
    """Validate the shipped installer contract before executing package code."""
    path = Path(__file__).resolve().parent / 'deploy/evaluation_install.py'
    spec = importlib.util.spec_from_file_location('evaluation_admission', path)
    installer = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(installer)
    manifest = installer.verify_bundle(bundle, pin)
    if manifest['release']['version'] != '0.3.0-dev.5':
        raise ValueError('Managed installer testing requires the bounded dev.5 contract')
    config = json.loads((bundle / 'compose.json').read_text())
    installer.validate_compose(config, manifest, bundle)
    # Reuse the ordinary runner's isolation checks, but do not rewrite the
    # installer input. The normal shipped installer must use its exact bytes.
    bounded_config(copy.deepcopy(config), 'clicksec-test-admission-check', [])
    services = config['services'].values()
    if (sum(x['cpus'] for x in services) > 3 or
            sum(x['mem_limit'] for x in services) > 6 * 1024**3 or
            any(x['memswap_limit'] != x['mem_limit'] or not 0 < x['pids_limit'] <= 512
                for x in services)):
        raise ValueError('Installer services exceed the total test budget')
    return config


class Run:
    def __init__(self, seconds, evidence):
        self.project = 'clicksec-test-' + uuid.uuid4().hex[:16]
        self.unit = self.project + '.service'
        self.deadline = time.monotonic() + seconds
        self.seconds = seconds
        self.cancelled = None
        self.cleaning = False
        self.gate = None
        self.gate_uncertain = False
        self.started = False
        self.compose = None
        self.evidence = evidence / self.project
        self.evidence.mkdir(parents=True, mode=0o700)
        self.env = dict(os.environ)
        runtime = '/run/user/' + str(os.getuid())
        self.env.setdefault('XDG_RUNTIME_DIR', runtime)
        self.env.setdefault('DBUS_SESSION_BUS_ADDRESS', 'unix:path=' + runtime + '/bus')
        self.log = (self.evidence / 'runner.log').open('w')

    def interrupt(self, number, _frame):
        self.cancelled = 128 + number

    def call(self, args, *, capture=False, limit=30, check=True, env=None):
        if not self.cleaning and self.cancelled:
            raise Stopped(self.cancelled)
        deadline = time.monotonic() + limit
        deadline = min(deadline, self.cleanup_deadline if self.cleaning else self.deadline)
        if time.monotonic() >= deadline:
            raise Stopped(124)
        process = subprocess.Popen(args, env=env or self.env, start_new_session=True,
                                   stdout=subprocess.PIPE if capture else self.log,
                                   stderr=self.log, text=True)
        try:
            while True:
                try:
                    output, _ = process.communicate(timeout=0.1)
                    break
                except subprocess.TimeoutExpired:
                    if (not self.cleaning and self.cancelled) or time.monotonic() >= deadline:
                        raise Stopped(self.cancelled or 124)
            if check and process.returncode:
                raise subprocess.CalledProcessError(process.returncode, args)
            return output if capture else process.returncode
        finally:
            if process.poll() is None:
                os.killpg(process.pid, signal.SIGTERM)
                try:
                    process.wait(timeout=2)
                except subprocess.TimeoutExpired:
                    os.killpg(process.pid, signal.SIGKILL)
                    process.wait(timeout=2)

    def resources(self, kind):
        args = {'containers': ['ps', '-aq'], 'networks': ['network', 'ls', '-q'],
                'volumes': ['volume', 'ls', '-q']}[kind]
        return self.call(['docker', *args, '--filter', 'label=com.docker.compose.project=' + self.project], capture=True).split()

    def acquire(self, image):
        # Docker names are unique on the daemon, including across worktrees,
        # users and remote clients. A stopped gate consumes no CPU or PIDs.
        self.gate_uncertain = True  # the daemon may commit before its CLI replies
        self.gate = self.call(['docker', 'create', '--pull', 'never', '--name', GATE,
            '--label', LABEL + '=' + self.project, '--network', 'none', '--read-only',
            '--cpus', '0.01', '--memory', '6m', '--pids-limit', '1',
            '--entrypoint', '/bin/true', image], capture=True).strip()
        if not self.gate:
            raise ValueError('Admission creation returned no container ID')
        self.gate_uncertain = False
        rows = self.call(['docker', 'ps', '-a', '--format', '{{json .}}'], capture=True)
        for line in rows.splitlines():
            row = json.loads(line)
            labels = row.get('Labels', '')
            if row.get('Names') == GATE:
                continue
            # Refuse residual managed runs and legacy ClickSec test stacks.
            if (LABEL + '=' in labels or row.get('Names', '').startswith('clicksec-') or
                    re.search(r'com.docker.compose.project=(?:clicksec-|int-|e2e-|hdx-ci|hdx-e2e)', labels)):
                raise ValueError('Another ClickSec environment exists: ' + row['Names'])

    def stop_unit(self):
        self.call(['systemctl', '--user', 'stop', self.unit], check=False, limit=15)
        state = self.call(['systemctl', '--user', 'show', self.unit, '--property=ActiveState', '--value'], capture=True, limit=10).strip()
        if state not in ('inactive', 'failed'):
            raise ValueError('Test process unit is still active: ' + state)

    def cleanup(self):
        self.cleaning = True
        self.cleanup_deadline = time.monotonic() + 90
        errors = []
        if getattr(self, 'gate_uncertain', False):
            try:
                gate = json.loads(self.call(['docker', 'container', 'inspect', GATE,
                    '--format', '{{json .}}'], capture=True))
                if gate['Config'].get('Labels', {}).get(LABEL) == self.project:
                    self.gate = gate['Id']
                    if not self.gate:
                        raise ValueError('Admission inspection returned no container ID')
                # A competing owner is never ours to remove.
                self.gate_uncertain = False
            except (Exception, Stopped) as error:
                errors.append('Admission creation could not be reconciled: ' + str(error))
        if self.started:
            try:
                self.stop_unit()
            except (Exception, Stopped) as error:
                errors.append(str(error))
            for args in ([*self.compose, 'logs', '--no-color', '--tail', '2000'],
                         [*self.compose, 'down', '--volumes', '--remove-orphans', '--timeout', '5']):
                try:
                    self.call(args, limit=30)
                except (Exception, Stopped) as error:
                    errors.append(str(error))
            for kind in ('containers', 'networks', 'volumes'):
                try:
                    remaining = self.resources(kind)
                    if remaining:
                        errors.append(kind + ': ' + ','.join(remaining))
                except (Exception, Stopped) as error:
                    errors.append(str(error))
        if self.gate and not errors:
            try:
                self.call(['docker', 'rm', '-v', self.gate])
            except (Exception, Stopped) as error:
                errors.append(str(error))
        return errors

    def payload(self, command, scratch, compose_file, extra_env=None):
        env = {**self.env, 'COMPOSE_PROJECT_NAME': self.project, 'COMPOSE_FILE': str(compose_file),
               'CLICKSEC_TEST_PROJECT': self.project, 'CLICKSEC_TEST_RUN_DIR': str(self.evidence),
               'NX_DAEMON': 'false', **(extra_env or {})}
        # Every inherited CLI-based fixture takes this path, including
        # opt-in suites that otherwise run unbounded docker containers.
        # Keep the owner's real Docker executable outside the adapter.
        binary = shutil.which('docker', path=self.env.get('PATH'))
        if not binary:
            raise ValueError('Docker executable is unavailable')
        adapter = Path(scratch) / 'bin'
        adapter.mkdir()
        wrapper = adapter / 'docker'
        wrapper.write_text('#!/usr/bin/env python3\nimport runpy, sys\ntry:\n'
            + '    runpy.run_path(' + repr(str(Path(__file__).resolve())) + ')["payload_docker"]('
            + repr(binary) + ', ' + repr(self.project) + ', ' + repr(str(compose_file)) + ', sys.argv[1:])\n'
            + 'except Exception as error:\n    print(str(error), file=sys.stderr)\n    sys.exit(125)\n')
        wrapper.chmod(0o700)
        env['PATH'] = str(adapter) + os.pathsep + self.env.get('PATH', os.defpath)
        args = ['systemd-run', '--user', '--quiet', '--wait', '--pipe', '--collect',
                '--unit=' + self.unit, '--working-directory=' + os.getcwd(),
                '-p', 'CPUQuota=100%', '-p', 'MemoryMax=2G', '-p', 'MemorySwapMax=0',
                '-p', 'TasksMax=512', '-p', 'RuntimeMaxSec=' + str(self.seconds),
                '-p', 'TimeoutStopSec=5s', '-p', 'KillMode=control-group']
        for key in env:
            args += ['--setenv=' + key]
        # Chromium can ask the session manager to move itself into a separate
        # scope, outside this service's limits and KillMode. Keep the owner's
        # manager connection for launch/cleanup, but give the payload a private
        # runtime directory with no bus or direct systemd user-manager socket.
        runtime = Path(scratch) / 'runtime'
        runtime.mkdir(mode=0o700)
        address = 'unix:path=' + str(runtime / 'bus')
        args += ['--setenv=XDG_RUNTIME_DIR=' + str(runtime),
                 '--setenv=DBUS_SESSION_BUS_ADDRESS=' + address,
                 '--setenv=DBUS_STARTER_ADDRESS=' + address]
        return self.call([*args, '--', *command], limit=self.seconds, check=False, env=env)

    def execute_installer(self, bundle, pin, target, command):
        code, errors = 1, []
        bundle, target = bundle.resolve(), target.absolute()
        with tempfile.TemporaryDirectory(prefix=self.project + '-') as scratch:
            try:
                if target.exists() or target.is_symlink():
                    raise ValueError('Managed installation target must be new')
                config = installer_inputs(bundle, pin)
                self.call(['systemctl', '--user', 'show-environment'], capture=True)
                self.acquire(config['services']['app']['image'])
                # This template also names every resource if init fails before
                # creating its private installed configuration.
                self.compose = ['docker', 'compose', '-p', self.project, '-f', str(bundle / 'compose.json')]
                self.started = True
                installed_compose = target / 'deployment.compose.json'
                helper = Path(scratch) / 'install-and-run.py'
                install = [sys.executable, str(bundle / 'single_node_install.py'), 'init',
                           str(bundle), str(target), '--checksums-sha256', pin,
                           '--project', self.project]
                helper.write_text('import os, subprocess\n'
                    + 'subprocess.run(' + repr(install) + ', check=True)\n'
                    + 'os.execvpe(' + repr(command[0]) + ', ' + repr(command) + ', os.environ)\n')
                code = self.payload([sys.executable, str(helper)], scratch, installed_compose,
                    {'CLICKSEC_TEST_INSTALLER_BUNDLE': str(bundle),
                     'CLICKSEC_TEST_INSTALLATION_TARGET': str(target),
                     'CLICKSEC_TEST_CHECKSUMS_SHA256': pin})
            except Stopped as error:
                code = error.code
            except subprocess.CalledProcessError as error:
                code = error.returncode or 1
            except Exception as error:
                print(str(error), file=sys.stderr)
            finally:
                if self.started and (target / 'deployment.compose.json').is_file():
                    self.compose = ['docker', 'compose', '-p', self.project, '-f', str(target / 'deployment.compose.json')]
                errors = self.cleanup()
                code = self.cancelled or code
                if errors:
                    code = code or 1
                    print('Cleanup incomplete; admission stays closed. See ' + str(self.evidence), file=sys.stderr)
                result = {'project': self.project, 'exit': code, 'cleanupErrors': errors,
                          'admissionContainer': self.gate, 'seconds': self.seconds,
                          'installerBundle': str(bundle), 'checksumsSHA256': pin,
                          'installationTarget': str(target),
                          'limits': {'containerCpuTotal': 3, 'containerMemoryGiBTotal': 6,
                                     'hostCpu': 1, 'hostMemoryGiB': 2, 'pidsPerContainer': 512}}
                (self.evidence / 'result.json').write_text(json.dumps(result, indent=2) + '\n')
                self.log.close()
        print('Managed installation exit %s; evidence: %s' % (code, self.evidence), flush=True)
        return code

    def execute(self, files, selected, command):
        code = 1
        errors = []
        with tempfile.TemporaryDirectory(prefix=self.project + '-') as scratch:
            try:
                config_args = ['docker', 'compose', '-p', self.project]
                for file in files:
                    config_args += ['-f', str(Path(file).resolve())]
                config = json.loads(self.call([*config_args, 'config', '--format', 'json'], capture=True))
                config = bounded_config(config, self.project, selected)
                # Never publish resolved environment/configuration as evidence.
                snapshot = Path(scratch) / 'compose.json'
                snapshot.write_text(json.dumps(config).replace('$', '$$'))
                self.compose = ['docker', 'compose', '-p', self.project, '-f', str(snapshot)]
                self.call(['systemctl', '--user', 'show-environment'], capture=True)
                self.acquire(next(iter(config['services'].values()))['image'])
                self.started = True  # cleanup also covers a partially failed up
                self.call([*self.compose, 'up', '-d', '--no-build', '--pull', 'never'], limit=self.seconds)
                code = self.payload(command, scratch, snapshot)
            except Stopped as error:
                code = error.code
            except subprocess.CalledProcessError as error:
                code = error.returncode or 1
                print('Test environment command failed (exit %s); see %s' % (code, self.evidence), file=sys.stderr)
            except Exception as error:
                print(str(error), file=sys.stderr)
            finally:
                errors = self.cleanup()
                code = self.cancelled or code
                if errors:
                    code = code or 1
                    print('Cleanup incomplete; admission stays closed. See ' + str(self.evidence), file=sys.stderr)
                result = {'project': self.project, 'exit': code, 'cleanupErrors': errors,
                          'admissionContainer': self.gate, 'seconds': self.seconds,
                          'limits': {'containerCpuTotal': 3, 'containerMemoryGiBTotal': 6,
                                     'hostCpu': 1, 'hostMemoryGiB': 2, 'pidsPerContainer': 512}}
                (self.evidence / 'result.json').write_text(json.dumps(result, indent=2) + '\n')
                self.log.close()
        print('Test environment exit %s; evidence: %s' % (code, self.evidence), flush=True)
        return code


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('-f', '--file', action='append')
    parser.add_argument('--installer-bundle', type=Path)
    parser.add_argument('--checksums-sha256')
    parser.add_argument('--installation-target', type=Path)
    parser.add_argument('--service', action='append', default=[])
    parser.add_argument('--timeout', type=int, default=int(os.environ.get('CLICKSEC_TEST_TIMEOUT', '900')))
    parser.add_argument('command', nargs=argparse.REMAINDER)
    args = parser.parse_args()
    command = args.command[1:] if args.command[:1] == ['--'] else args.command
    if not command or not 1 <= args.timeout <= MAX_SECONDS:
        parser.error('Supply a command and a timeout from 1 to 3600 seconds')
    if args.installer_bundle:
        if args.file or args.service or not args.checksums_sha256 or not args.installation_target:
            parser.error('Installer mode requires its pin and new target, without Compose files or service selection')
    elif not args.file or args.checksums_sha256 or args.installation_target:
        parser.error('Supply Compose files or one pinned installer bundle')
    evidence = Path(os.environ.get('CLICKSEC_TEST_EVIDENCE_DIR', str(Path.home() / '.local/state/clicksec/tests'))).resolve()
    run = Run(args.timeout, evidence)
    for number in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
        signal.signal(number, run.interrupt)
    if args.installer_bundle:
        return run.execute_installer(args.installer_bundle, args.checksums_sha256,
                                     args.installation_target, command)
    return run.execute(args.file, args.service, command)


if __name__ == '__main__':
    sys.exit(main())
