import { spawnSync } from 'node:child_process';
import { MantineProvider } from '@mantine/core';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import {
  ACCESSIBLE_DIMMED_COLOR,
  INPUT_STYLES,
} from '@/components/LinuxAgentOnboarding/LinuxAgentProfileFields';
import LinuxAgentSection from '@/components/LinuxAgentOnboarding/LinuxAgentSection';

let mockTeamApiKey: string | null = 'team-secret';
let mockTeamIsLoading = false;

jest.mock('@/api', () => ({
  __esModule: true,
  default: {
    useTeam: jest.fn(() => ({
      data:
        mockTeamApiKey === null
          ? null
          : {
              _id: 'team-1',
              allowedAuthMethods: [],
              apiKey: mockTeamApiKey,
              createdAt: '',
              isMetricsSeriesTableEnabled: false,
              name: 'ClickSec',
            },
      isLoading: mockTeamIsLoading,
    })),
  },
  hdxServer: jest.fn(),
}));

/**
 * Enters a whole value in one input event. These tests assert the final value
 * and its validation, never intermediate keystrokes, and a per-character
 * type re-rendered the whole section for every character: under heavy host
 * load that alone crossed Jest's 5 s budget.
 */
async function enter(
  user: ReturnType<typeof userEvent.setup>,
  element: HTMLElement,
  value: string,
) {
  await user.click(element);
  await user.paste(value);
}

function setTeam(apiKey: string | null, isLoading = false) {
  mockTeamApiKey = apiKey;
  mockTeamIsLoading = isLoading;
}

function renderSection() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });

  return render(
    <QueryClientProvider client={queryClient}>
      <MantineProvider>
        <LinuxAgentSection />
      </MantineProvider>
    </QueryClientProvider>,
  );
}

describe('LinuxAgentSection', () => {
  beforeEach(() => setTeam('team-secret'));

  it('renders a redacted LAN configuration and copies the complete env file', async () => {
    const user = userEvent.setup();
    renderSection();

    expect(screen.getByText('Linux ingestion')).toBeInTheDocument();
    expect(screen.getByText('File-backed')).toBeInTheDocument();
    expect(screen.getByLabelText('Gateway endpoint')).toHaveAttribute(
      'placeholder',
      'http://192.0.2.10:4318',
    );
    expect(screen.getByLabelText('Host name')).toHaveValue('server-01');
    expect(screen.getByText(/trusted, isolated LAN/i)).toBeInTheDocument();
    expect(screen.getByText('Fix the fields above.')).toBeInTheDocument();
    expect(screen.queryByText(/team-secret/)).not.toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: 'Copy environment file' }),
    ).toBeDisabled();

    await enter(
      user,
      screen.getByLabelText('Gateway endpoint'),
      'http://192.0.2.10:4318',
    );
    expect(screen.getByText(/CLICKSEC_INGESTION_TOKEN/)).toHaveTextContent(
      '<hidden; use Copy environment file>',
    );

    await user.click(
      screen.getByRole('button', { name: 'Copy environment file' }),
    );
    expect(await navigator.clipboard.readText()).toContain(
      'CLICKSEC_INGESTION_TOKEN="team-secret"',
    );

    const startCommand = screen.getByTestId('linux-agent-start-command');
    expect(startCommand).toHaveTextContent('docker compose config --quiet');
    expect(startCommand).not.toHaveTextContent('docker-compose.journald.yml');
    expect(startCommand).not.toHaveTextContent('cp env.example .env');
  });

  // One behaviour per test: the whole section re-renders on every input, so
  // a single long journald scenario crossed Jest's 5 s budget under load.
  it('renders explicit journald-only settings and profile-specific commands', async () => {
    const user = userEvent.setup();
    renderSection();

    await user.click(screen.getByText('Journald only'));

    expect(screen.getByText(/includes a compatible journalctl/i)).toBeVisible();
    expect(screen.getByLabelText('Systemd units')).toHaveValue(
      'ssh.service,sshd.service',
    );
    expect(
      screen.queryByLabelText('Release image digest'),
    ).not.toBeInTheDocument();
    expect(screen.getByText(/checked release\.env lock/i)).toBeVisible();
    expect(
      screen.getByText(/Load and start the admitted release image/i),
    ).toBeVisible();
    expect(
      screen.queryByText(/Pull and start the release image/i),
    ).not.toBeInTheDocument();
    expect(screen.getByText('Persistent journal')).toBeVisible();
    expect(screen.getByText(/priority info and more severe/i)).toBeVisible();
    expect(screen.getByText(/exact journal message/i)).toBeVisible();
    expect(
      screen.queryByText(/Search ClickSec for the marker/i),
    ).not.toBeInTheDocument();
    expect(screen.queryByText(/team-secret/)).not.toBeInTheDocument();

    const startCommand = screen.getByTestId('linux-agent-start-command');
    const clipboardCommand = startCommand.querySelector('pre')?.textContent;
    expect(clipboardCommand).toBeDefined();
    const syntax = spawnSync('bash', ['-n'], {
      encoding: 'utf8',
      input: clipboardCommand,
    });
    expect(syntax.status).toBe(0);
    expect(startCommand).toHaveTextContent(
      'release_bundle=/path/to/clicksec-release-bundle',
    );
    expect(startCommand).toHaveTextContent(
      'expected_release_checksums_sha256=REPLACE_WITH_SHA256_FROM_AUTHENTICATED_RELEASE_RECORD',
    );
    expect(startCommand).toHaveTextContent(
      './start-journald.sh "$release_bundle" "$expected_release_checksums_sha256"',
    );
    expect(startCommand).not.toHaveTextContent(
      'docker compose -f docker-compose.journald.yml build',
    );
    expect(screen.getByText(/--output=cat/)).toBeVisible();
  });

  it('renders and copies the journald environment without an image', async () => {
    const user = userEvent.setup();
    renderSection();

    await user.click(screen.getByText('Journald only'));
    await enter(
      user,
      screen.getByLabelText('Gateway endpoint'),
      'http://192.0.2.10:4318',
    );
    const envPreview = screen.getByText(/CLICKSEC_JOURNAL_PATH/);
    expect(envPreview).toHaveTextContent('/var/log/journal');
    expect(screen.getByText(/CLICKSEC_JOURNAL_UNITS/)).toHaveTextContent(
      'ssh.service,sshd.service',
    );
    expect(envPreview).not.toHaveTextContent('CLICKSEC_JOURNALD_IMAGE');
    expect(screen.getByText(/CLICKSEC_INGESTION_TOKEN/)).toHaveTextContent(
      '<hidden; use Copy environment file>',
    );
    await user.click(
      screen.getByRole('button', { name: 'Copy environment file' }),
    );
    expect(await navigator.clipboard.readText()).not.toContain(
      'CLICKSEC_JOURNALD_IMAGE',
    );

    await user.click(screen.getByText('Volatile journal'));
    expect(screen.getByText(/CLICKSEC_JOURNAL_PATH/)).toHaveTextContent(
      '/run/log/journal',
    );
  });

  it('blocks copying duplicated journald units', async () => {
    const user = userEvent.setup();
    renderSection();

    await user.click(screen.getByText('Journald only'));
    // A valid endpoint first, so only the duplicate can disable copying.
    await enter(
      user,
      screen.getByLabelText('Gateway endpoint'),
      'http://192.0.2.10:4318',
    );
    expect(
      screen.getByRole('button', { name: 'Copy environment file' }),
    ).toBeEnabled();

    const units = screen.getByLabelText('Systemd units');
    await user.clear(units);
    await enter(user, units, 'ssh.service,ssh.service');
    expect(screen.getByText('Systemd units must be unique.')).toBeVisible();
    expect(
      screen.getByRole('button', { name: 'Copy environment file' }),
    ).toBeDisabled();
  });

  it('uses accessible description and error colors for journald inputs', async () => {
    const user = userEvent.setup();
    renderSection();

    await user.click(screen.getByText('Journald only'));
    const units = screen.getByLabelText('Systemd units');
    await user.clear(units);

    expect(INPUT_STYLES.description.color).toBe(ACCESSIBLE_DIMMED_COLOR);
    expect(INPUT_STYLES.error.color).toBe(
      'light-dark(var(--mantine-color-red-9), var(--mantine-color-red-3))',
    );
    expect(
      screen.getByText('Choose one to eight systemd units.'),
    ).toBeVisible();
  });

  it('shows Tailscale-specific guidance when that transport is selected', async () => {
    const user = userEvent.setup();
    renderSection();

    await user.click(screen.getByText('Tailscale'));

    expect(screen.getByText(/Tailscale encrypts peer traffic/i)).toBeVisible();
    expect(screen.getByLabelText('Gateway endpoint')).toHaveAttribute(
      'placeholder',
      'http://100.64.0.10:4318',
    );
    expect(screen.getByLabelText('Gateway endpoint')).toHaveValue('');
  });

  it('blocks copying when endpoint validation fails', async () => {
    const user = userEvent.setup();
    renderSection();

    const endpoint = screen.getByLabelText('Gateway endpoint');
    await user.clear(endpoint);
    await enter(user, endpoint, 'http://gateway:4318/path');

    expect(
      screen.getByText('Use an HTTP(S) origin without credentials or a path.'),
    ).toBeVisible();
    expect(
      screen.getByRole('button', { name: 'Copy environment file' }),
    ).toBeDisabled();
  });

  it('does not render until a team ingestion key is available', () => {
    setTeam(null, true);
    renderSection();

    expect(screen.queryByTestId('linux-agent-section')).not.toBeInTheDocument();
  });
});
