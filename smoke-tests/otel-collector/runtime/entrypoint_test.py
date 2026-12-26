"""Offline entrypoint contract tests. Requires an explicit image and renderer.

CLICKSEC_RUNTIME_TEST_IMAGE=sha256:... CLICKSEC_CONFIG_RENDERER=/abs/binary \
  python3 smoke-tests/otel-collector/runtime/entrypoint_test.py

The image supplies /bin/sh. Executable doubles isolate argument construction;
this suite does not claim Collector delivery or real migration success.
"""
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[3]


class EntrypointTest(unittest.TestCase):
    def run_entrypoint(self, env, supervisor=False, state=None, double='supervisor'):
        image = os.environ['CLICKSEC_RUNTIME_TEST_IMAGE']
        renderer = Path(os.environ['CLICKSEC_CONFIG_RENDERER']).resolve()
        with tempfile.TemporaryDirectory(prefix='clicksec-entrypoint-') as directory:
            fixture = Path(directory)
            fixture.chmod(0o777)
            scripts = {
                'collector': '#!/bin/sh\nprintf "ARGS\\0"\nprintf "%s\\0" "$@"\n',
                'supervisor': '#!/bin/sh\ncat /etc/otel/supervisor-data/supervisor-runtime.yaml\n',
                # Writes agent.log as the real supervisor does: append only, once
                # with a reader, and once after the reader has been stopped.
                'log-supervisor': '#!/bin/sh\nlog=/etc/otel/supervisor-data/agent.log\n'
                                  'test -p "$log" || exit 3\n'
                                  'sleep 2\necho "agent line one" >> "$log"\nsleep 2\n'
                                  'kill $(cat /tmp/tailer.pid) || exit 4\npkill cat; pkill tail\nsleep 1\n'
                                  'echo "agent line two" >> "$log" || exit 5\n'
                                  'echo "writer finished"\n',
                'log-tailer': '#!/bin/sh\necho $$ > /tmp/tailer.pid\n'
                              + (ROOT / 'docker/otel-collector/log-tailer.sh').read_text(),
                'migrate': '#!/bin/sh\nprintf "%s" "$*" > /fixture/migration\nexit "${MIGRATE_EXIT:-0}"\n',
                'resolver': (ROOT / 'docker/otel-collector/resolve-gateway-incarnation.sh').read_text(),
            }
            for name, content in scripts.items():
                (fixture / name).write_text(content)
                (fixture / name).chmod(0o755)
            command = ['docker', 'run', '--rm', '--pull', 'never', '--network', 'none', '--memory', '256m',
                       '--user', f'{os.getuid()}:{os.getgid()}', '--entrypoint', '/bin/sh',
                       '-v', f'{fixture}:/fixture',
                       '-v', f'{fixture / "collector"}:/otelcontribcol:ro',
                       '-v', f'{fixture / double}:/supervisor-test:ro',
                       '-v', f'{fixture / "log-tailer"}:/log-tailer.sh:ro',
                       '-v', f'{fixture / "migrate"}:/usr/local/bin/migrate:ro',
                       '-v', f'{renderer}:/usr/local/bin/supervisor-config:ro',
                       '-v', f'{ROOT / "docker/otel-collector/entrypoint.sh"}:/entrypoint-test.sh:ro',
                       '-v', f'{fixture / "resolver"}:/resolve-gateway-incarnation.sh:ro']
            if state:
                command += ['-v', f'{state}:/etc/otel/supervisor-data']
            else:
                command += ['--tmpfs', f'/etc/otel/supervisor-data:uid={os.getuid()},gid={os.getgid()},mode=0700']
            for key, value in env.items():
                command += ['-e', f'{key}={value}']
            command += [image, '/entrypoint-test.sh', '/supervisor-test' if supervisor else '/unused']
            result = subprocess.run(command, capture_output=True, timeout=20)
            migration = (fixture / 'migration').read_text() if (fixture / 'migration').exists() else None
            return result, migration

    def arguments(self, env):
        result, migration = self.run_entrypoint(env)
        self.assertEqual(result.returncode, 0, result.stderr.decode())
        return result.stdout.split(b'ARGS\0', 1)[1].split(b'\0')[:-1], migration

    def test_standalone_custom_path_is_one_literal_argument(self):
        value = '/config with spaces/quote\"\n${env:SECRET}*.yaml'
        args, _ = self.arguments({'CUSTOM_OTELCOL_CONFIG_FILE': value})
        self.assertEqual(args[-2:], [b'--config', value.encode()])

    def test_migration_failure_stops_startup(self):
        result, migration = self.run_entrypoint({'MIGRATE_EXIT': '19'})
        self.assertEqual(result.returncode, 19)
        self.assertEqual(migration, '/etc/otel/schema/seed')
        self.assertNotIn(b'ARGS\0', result.stdout)

    def test_auth_and_promql_combinations(self):
        for auth, expected in [({}, None), ({'OTLP_AUTH_TOKEN': 'token'}, b'standalone-auth-config.yaml'),
                               ({'OIDC_ISSUER_URL': 'https://issuer', 'OIDC_AUDIENCE': 'aud', 'OTLP_AUTH_TOKEN': 'ignored'}, b'standalone-oidc-config.yaml')]:
            for promql in ['', 'http://clickhouse:9363']:
                args, migration = self.arguments({**auth, 'CLICKHOUSE_PROMETHEUS_METRICS_ENDPOINT': promql})
                self.assertEqual(migration, '/etc/otel/schema/seed')
                auth_args = [a for a in args if b'-auth-' in a or b'-oidc-' in a]
                self.assertEqual(auth_args, [b'/etc/otelcol-contrib/' + expected] if expected else [])
                self.assertEqual(b'/etc/otelcol-contrib/standalone-promql-config.yaml' in args, bool(promql))

    def test_oidc_missing_audience_fails(self):
        result, _ = self.run_entrypoint({'OIDC_ISSUER_URL': 'https://issuer'})
        self.assertEqual(result.returncode, 1)
        self.assertIn(b'OIDC_AUDIENCE', result.stderr)

    def test_feature_gates_and_legacy_schema(self):
        for value in ['--feature-gates=clickhouse.json,foo,-bar', '--feature-gates=clickhouse.json']:
            args, migration = self.arguments({'OTEL_AGENT_FEATURE_GATE_ARG': value})
            self.assertIsNone(migration)
            self.assertNotIn(b'clickhouse.json', b' '.join(args))
            self.assertEqual(b'--feature-gates=foo,-bar' in args, ',foo' in value)

    def test_managed_private_config_and_gateway_restart(self):
        with tempfile.TemporaryDirectory(prefix='clicksec-gateway-state-') as state:
            stale = Path(state) / 'supervisor-runtime.yaml.tmp'
            stale.write_text('old attempt')
            stale.chmod(0o666)
            env = {'OPAMP_SERVER_URL': 'https://opamp.example', 'CLICKSEC_AGENT_ROLE': 'gateway',
                   'OPAMP_AGENT_INSTANCE_ID': '01234567890123456789012345',
                   'OPAMP_AGENT_AUTH': 'Bearer quote\"\nvalue',
                   'CUSTOM_OTELCOL_CONFIG_FILE': '/config with spaces/custom.yaml',
                   'OTEL_AGENT_FEATURE_GATE_ARG': '--feature-gates=foo,-bar',
                   'OPAMP_TLS_CA_FILE': '/certs/ca.pem', 'OPAMP_TLS_CLIENT_CERT_FILE': '/certs/client.pem',
                   'OPAMP_TLS_CLIENT_KEY_FILE': '/certs/client.key', 'OPAMP_TLS_SERVER_NAME': 'opamp.example'}
            identities = []
            for _ in range(2):
                result, migration = self.run_entrypoint(env, supervisor=True, state=state)
                self.assertEqual(result.returncode, 0, result.stderr.decode())
                self.assertEqual(migration, '/etc/otel/schema/seed')
                config_path = Path(state) / 'supervisor-runtime.yaml'
                self.assertEqual(config_path.stat().st_mode & 0o777, 0o600)
                config = json.loads(config_path.read_text())
                self.assertEqual(config['server']['headers']['Authorization'], env['OPAMP_AGENT_AUTH'])
                self.assertFalse(config['server']['tls']['insecure_skip_verify'])
                self.assertEqual(config['server']['tls']['ca_file'], env['OPAMP_TLS_CA_FILE'])
                self.assertEqual(config['agent']['instance_id'], env['OPAMP_AGENT_INSTANCE_ID'])
                self.assertEqual(config['agent']['args'], [env['OTEL_AGENT_FEATURE_GATE_ARG']])
                self.assertEqual(config['agent']['config_files'][-1], env['CUSTOM_OTELCOL_CONFIG_FILE'])
                identities.append(config['agent']['description']['non_identifying_attributes'])
            self.assertEqual(identities[0], identities[1])

    def test_agent_log_pipe_always_has_a_reader(self):
        result, _ = self.run_entrypoint(
            {'OPAMP_SERVER_URL': 'https://opamp.example', 'OTEL_SUPERVISOR_LOGS': 'true',
             'OPAMP_AGENT_INSTANCE_ID': '01234567890123456789012345'},
            supervisor=True, double='log-supervisor')
        self.assertEqual(result.returncode, 0, result.stderr.decode())
        self.assertIn(b'agent line one', result.stdout)
        self.assertIn(b'writer finished', result.stdout)

    def test_invalid_tls_stops_managed_startup(self):
        result, _ = self.run_entrypoint({'OPAMP_SERVER_URL': 'https://opamp.example',
                                        'OPAMP_TLS_INSECURE_SKIP_VERIFY': 'false\nca_file: injected'}, supervisor=True)
        self.assertEqual(result.returncode, 1)
        self.assertIn(b'must be true or false', result.stderr)


if __name__ == '__main__':
    unittest.main(verbosity=2)
