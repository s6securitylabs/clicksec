import { useState } from 'react';
import {
  Alert,
  Box,
  Button,
  Card,
  Code,
  CopyButton,
  Divider,
  Group,
  List,
  SegmentedControl,
  Stack,
  Text,
  TextInput,
} from '@mantine/core';
import { IconCheck, IconCopy, IconServer } from '@tabler/icons-react';

import api from '@/api';
import { CopySnippet } from '@/components/ClickStackOnboarding/CopySnippet';

import {
  buildLinuxAgentEnv,
  getLinuxAgentConfigErrors,
  type LinuxAgentProfile,
  type LinuxJournalPath,
  redactLinuxAgentEnv,
} from './linuxAgentConfig';
import LinuxAgentProfileFields, {
  ACCESSIBLE_DIMMED_COLOR,
  INPUT_STYLES,
} from './LinuxAgentProfileFields';

type Transport = 'lan' | 'tailscale';

const ENDPOINT_PLACEHOLDERS: Record<Transport, string> = {
  lan: 'http://192.0.2.10:4318',
  tailscale: 'http://100.64.0.10:4318',
};

const FILE_START_COMMAND = [
  'umask 077',
  'chmod 600 .env',
  'docker compose config --quiet',
  'docker compose pull',
  'docker compose up -d',
].join('\n');

const FILE_VERIFY_COMMAND = [
  'docker compose ps',
  'docker compose logs --tail 100',
  'logger "clicksec-linux-agent-test-$(date +%s)"',
].join('\n');

const JOURNALD_START_COMMAND = [
  'release_bundle=/path/to/clicksec-release-bundle',
  'expected_release_checksums_sha256=REPLACE_WITH_SHA256_FROM_AUTHENTICATED_RELEASE_RECORD',
  './start-journald.sh "$release_bundle" "$expected_release_checksums_sha256"',
].join('\n');
const JOURNALD_VERIFY_COMMAND = [
  'release_bundle=/path/to/clicksec-release-bundle',
  'env -u CLICKSEC_JOURNALD_IMAGE docker compose --env-file .env --env-file "$release_bundle/release.env" -f docker-compose.journald.yml ps',
  'env -u CLICKSEC_JOURNALD_IMAGE docker compose --env-file .env --env-file "$release_bundle/release.env" -f docker-compose.journald.yml logs --tail 100',
].join('\n');

export default function LinuxAgentSection() {
  const { data: team, isLoading } = api.useTeam();
  const [transport, setTransport] = useState<Transport>('lan');
  const [profile, setProfile] = useState<LinuxAgentProfile>('files');
  const [hostName, setHostName] = useState('server-01');
  const [environment, setEnvironment] = useState('production');
  const [otlpEndpoint, setOtlpEndpoint] = useState('');
  const [journalPath, setJournalPath] =
    useState<LinuxJournalPath>('/var/log/journal');
  const [journalUnits, setJournalUnits] = useState('ssh.service,sshd.service');

  const settings = {
    environment,
    hostName,
    journalPath,
    journalUnits,
    otlpEndpoint,
    profile,
  };
  const errors = getLinuxAgentConfigErrors(settings);
  const envFile =
    team?.apiKey && Object.keys(errors).length === 0
      ? buildLinuxAgentEnv(settings, team.apiKey)
      : null;

  if (isLoading || !team?.apiKey) {
    return null;
  }

  const selectTransport = (value: string) => {
    if (value !== 'lan' && value !== 'tailscale') {
      return;
    }
    setTransport(value);
    setOtlpEndpoint('');
  };
  const selectedJournalUnit = journalUnits.split(',')[0].trim();
  const verifyCommand =
    profile === 'files'
      ? FILE_VERIFY_COMMAND
      : [
          JOURNALD_VERIFY_COMMAND,
          `journalctl --unit ${JSON.stringify(selectedJournalUnit)} --since "5 minutes ago" --lines 20 --output=cat --no-pager`,
        ].join('\n');

  return (
    <Box id="linux_agent" data-testid="linux-agent-section">
      <Text size="md">Linux ingestion</Text>
      <Divider my="md" />
      <Card>
        <Stack gap="lg">
          <Group gap="sm">
            <IconServer size={20} aria-hidden="true" />
            <div>
              <Text fw={600}>Connect a Linux server</Text>
              <Text size="sm" c={ACCESSIBLE_DIMMED_COLOR}>
                Docker Engine on Linux amd64 · system logs and host metrics
              </Text>
            </div>
          </Group>

          <Stack gap="xs">
            <Text size="sm" fw={500}>
              Network transport
            </Text>
            <SegmentedControl
              aria-label="Network transport"
              value={transport}
              onChange={selectTransport}
              data={[
                { label: 'LAN', value: 'lan' },
                { label: 'Tailscale', value: 'tailscale' },
              ]}
            />
            {transport === 'lan' ? (
              <Alert variant="warning">
                Use direct HTTP only on a trusted, isolated LAN. Restrict TCP
                4318 to approved source hosts or place a TLS proxy in front of
                the gateway.
              </Alert>
            ) : (
              <Alert variant="info">
                Tailscale encrypts peer traffic. Use the ClickSec guest&apos;s
                Tailscale address and permit TCP 4318 only from approved peers.
              </Alert>
            )}
          </Stack>

          <LinuxAgentProfileFields
            errors={errors}
            journalPath={journalPath}
            journalUnits={journalUnits}
            onJournalPathChange={setJournalPath}
            onJournalUnitsChange={setJournalUnits}
            onProfileChange={setProfile}
            profile={profile}
          />

          <Stack gap="sm">
            <TextInput
              label="Gateway endpoint"
              description="The reachable ClickSec OTLP/HTTP origin, normally port 4318."
              placeholder={ENDPOINT_PLACEHOLDERS[transport]}
              value={otlpEndpoint}
              onChange={event => setOtlpEndpoint(event.currentTarget.value)}
              error={errors.otlpEndpoint}
              styles={INPUT_STYLES}
            />
            <TextInput
              label="Host name"
              description="A stable name used to find this server in logs and metrics."
              value={hostName}
              onChange={event => setHostName(event.currentTarget.value)}
              error={errors.hostName}
              styles={INPUT_STYLES}
            />
            <TextInput
              label="Environment"
              value={environment}
              onChange={event => setEnvironment(event.currentTarget.value)}
              error={errors.environment}
              styles={INPUT_STYLES}
            />
          </Stack>

          <Stack gap="xs">
            <Text size="sm" fw={500}>
              Protected environment file
            </Text>
            <Text size="xs" c={ACCESSIBLE_DIMMED_COLOR}>
              The ingestion key is hidden on screen. Copying includes the key;
              save the result as <Code>.env</Code> with mode 0600.
            </Text>
            <Code
              block
              style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-all' }}
            >
              {envFile ? redactLinuxAgentEnv(envFile) : 'Fix the fields above.'}
            </Code>
            <CopyButton value={envFile ?? ''}>
              {({ copied, copy }) => (
                <Button
                  variant="secondary"
                  size="xs"
                  onClick={copy}
                  disabled={!envFile}
                  leftSection={
                    copied ? <IconCheck size={14} /> : <IconCopy size={14} />
                  }
                >
                  {copied ? 'Environment file copied' : 'Copy environment file'}
                </Button>
              )}
            </CopyButton>
          </Stack>

          <Stack gap="sm">
            <Text size="sm" fw={600}>
              Install and verify
            </Text>
            <List type="ordered" size="sm" spacing="xs" withPadding>
              <List.Item>
                Copy the release&apos;s <Code>deploy/linux-agent</Code>{' '}
                directory to the server.
              </List.Item>
              <List.Item>
                {profile === 'journald'
                  ? 'Keep the reviewed release bundle beside the agent source. Get its SHA256SUMS digest from the separately authenticated release record, never from a file inside the transferred bundle.'
                  : 'Use the file-backed Compose bundle as supplied.'}
              </List.Item>
              <List.Item>
                Save the copied environment file beside{' '}
                <Code>
                  {profile === 'files'
                    ? 'docker-compose.yml'
                    : 'docker-compose.journald.yml'}
                </Code>
                .
              </List.Item>
              <List.Item>
                {profile === 'files'
                  ? 'Start the agent, then emit a test marker.'
                  : `Load and start the admitted release image, then perform a normal action handled by ${selectedJournalUnit || 'the first selected unit'}.`}
              </List.Item>
              <List.Item>
                {profile === 'files'
                  ? 'Search ClickSec for the marker and confirm host metrics for the configured host name.'
                  : 'Run Verify agent, choose an actual recent journal message shown for that unit, then search ClickSec for that exact journal message and the configured host name.'}
              </List.Item>
            </List>
            <Box data-testid="linux-agent-start-command">
              <CopySnippet
                label="Start agent"
                snippet={
                  profile === 'files'
                    ? FILE_START_COMMAND
                    : JOURNALD_START_COMMAND
                }
              />
            </Box>
            <CopySnippet label="Verify agent" snippet={verifyCommand} />
          </Stack>

          <Alert variant="info" title="Restart and outage recovery">
            Preserve the <Code>clicksec_agent_state</Code> Docker volume. It
            stores {profile === 'files' ? 'file offsets' : 'journal cursors'}{' '}
            and the export queue, allowing queued telemetry to drain after the
            gateway or network returns.
          </Alert>
        </Stack>
      </Card>
    </Box>
  );
}
