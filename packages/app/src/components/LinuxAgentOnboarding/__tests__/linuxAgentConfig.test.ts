import {
  buildLinuxAgentEnv,
  getLinuxAgentConfigErrors,
  redactLinuxAgentEnv,
} from '@/components/LinuxAgentOnboarding/linuxAgentConfig';

const validSettings = {
  environment: 'production',
  hostName: 'web-01.example.com',
  journalPath: '/var/log/journal' as const,
  journalUnits: 'ssh.service,sshd.service',
  otlpEndpoint: 'http://192.0.2.10:4318',
  profile: 'files' as const,
};

describe('linuxAgentConfig', () => {
  it('builds a Docker Compose env file with quoted values', () => {
    expect(buildLinuxAgentEnv(validSettings, 'team-secret')).toBe(
      [
        'CLICKSEC_HOST_NAME="web-01.example.com"',
        'CLICKSEC_OTLP_ENDPOINT="http://192.0.2.10:4318"',
        'CLICKSEC_INGESTION_TOKEN="team-secret"',
        'CLICKSEC_ENVIRONMENT="production"',
        '',
      ].join('\n'),
    );
  });

  it('redacts the ingestion token without changing the other settings', () => {
    const envFile = buildLinuxAgentEnv(validSettings, 'team-secret');

    expect(redactLinuxAgentEnv(envFile)).toContain(
      'CLICKSEC_INGESTION_TOKEN="<hidden; use Copy environment file>"',
    );
    expect(redactLinuxAgentEnv(envFile)).not.toContain('team-secret');
    expect(redactLinuxAgentEnv(envFile)).toContain(
      'CLICKSEC_OTLP_ENDPOINT="http://192.0.2.10:4318"',
    );
  });

  it('builds a journald-only env file with canonical bounded units', () => {
    expect(
      buildLinuxAgentEnv(
        {
          ...validSettings,
          journalPath: '/run/log/journal',
          journalUnits: 'ssh.service, systemd-logind.service',
          profile: 'journald',
        },
        'team-secret',
      ),
    ).toBe(
      [
        'CLICKSEC_HOST_NAME="web-01.example.com"',
        'CLICKSEC_OTLP_ENDPOINT="http://192.0.2.10:4318"',
        'CLICKSEC_INGESTION_TOKEN="team-secret"',
        'CLICKSEC_ENVIRONMENT="production"',
        'CLICKSEC_JOURNAL_PATH="/run/log/journal"',
        'CLICKSEC_JOURNAL_UNITS="ssh.service,systemd-logind.service"',
        '',
      ].join('\n'),
    );
  });

  it.each([
    ['', 'Choose one to eight systemd units.'],
    ['ssh.service,ssh.service', 'Systemd units must be unique.'],
    ['ssh.service,*', 'Use valid comma-separated systemd unit names.'],
    [
      'a.service,b.service,c.service,d.service,e.service,f.service,g.service,h.service,i.service',
      'Choose one to eight systemd units.',
    ],
  ])('rejects invalid journald units %s', (journalUnits, message) => {
    expect(
      getLinuxAgentConfigErrors({
        ...validSettings,
        journalUnits,
        profile: 'journald',
      }),
    ).toHaveProperty('journalUnits', message);
  });

  it('keeps journald settings out of the file-backed profile', () => {
    const envFile = buildLinuxAgentEnv(
      { ...validSettings, journalUnits: 'not valid!' },
      'team-secret',
    );

    expect(envFile).not.toContain('CLICKSEC_JOURNAL_');
    expect(envFile).not.toContain('CLICKSEC_JOURNALD_IMAGE');
    expect(getLinuxAgentConfigErrors(validSettings)).not.toHaveProperty(
      'journalUnits',
    );
  });

  it('never accepts or renders a free-form journald image setting', () => {
    const envFile = buildLinuxAgentEnv(
      { ...validSettings, profile: 'journald' },
      'team-secret',
    );

    expect(envFile).not.toContain('CLICKSEC_JOURNALD_IMAGE');
  });

  it.each([
    'ftp://192.0.2.10:4318',
    'http://user:password@192.0.2.10:4318',
    'http://192.0.2.10:4318/custom-path',
    'http://192.0.2.10:4318/?token=secret',
    'http://192.0.2.10:4318/#fragment',
  ])('rejects unsafe or incompatible endpoint %s', otlpEndpoint => {
    expect(
      getLinuxAgentConfigErrors({ ...validSettings, otlpEndpoint }),
    ).toHaveProperty('otlpEndpoint');
  });

  it('rejects values that can corrupt resource attributes or the env file', () => {
    expect(
      getLinuxAgentConfigErrors({
        ...validSettings,
        environment: 'prod,owner=attacker',
        hostName: 'server-01\nCLICKSEC_INGESTION_TOKEN=wrong',
      }),
    ).toEqual({
      environment:
        'Use letters, numbers, dots, underscores, slashes or hyphens.',
      hostName:
        'Use a hostname with letters, numbers, dots, underscores or hyphens.',
    });
  });

  it('refuses to build a configuration without a team ingestion key', () => {
    expect(() => buildLinuxAgentEnv(validSettings, '')).toThrow(
      'A team ingestion key is required',
    );
  });
});
