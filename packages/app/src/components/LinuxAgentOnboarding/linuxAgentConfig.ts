export type LinuxAgentProfile = 'files' | 'journald';
export type LinuxJournalPath = '/run/log/journal' | '/var/log/journal';

export type LinuxAgentSettings = {
  environment: string;
  hostName: string;
  journalPath: LinuxJournalPath;
  journalUnits: string;
  otlpEndpoint: string;
  profile: LinuxAgentProfile;
};

export type LinuxAgentConfigErrors = Partial<
  Record<keyof LinuxAgentSettings, string>
>;

const HOST_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,252}$/;
const ENVIRONMENT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/;
const JOURNAL_UNIT_PATTERN = /^[A-Za-z0-9@_.:-]{1,128}$/;

const parseJournalUnits = (value: string) =>
  value.split(',').map(unit => unit.trim());

function isHttpOrigin(value: string) {
  if (value !== value.trim() || /[\r\n]/u.test(value)) {
    return false;
  }

  try {
    const url = new URL(value);
    return (
      (url.protocol === 'http:' || url.protocol === 'https:') &&
      url.hostname.length > 0 &&
      url.username === '' &&
      url.password === '' &&
      url.pathname === '/' &&
      url.search === '' &&
      url.hash === ''
    );
  } catch {
    return false;
  }
}

export function getLinuxAgentConfigErrors(
  settings: LinuxAgentSettings,
): LinuxAgentConfigErrors {
  const errors: LinuxAgentConfigErrors = {};

  if (!HOST_NAME_PATTERN.test(settings.hostName)) {
    errors.hostName =
      'Use a hostname with letters, numbers, dots, underscores or hyphens.';
  }
  if (!ENVIRONMENT_PATTERN.test(settings.environment)) {
    errors.environment =
      'Use letters, numbers, dots, underscores, slashes or hyphens.';
  }
  if (!isHttpOrigin(settings.otlpEndpoint)) {
    errors.otlpEndpoint =
      'Use an HTTP(S) origin without credentials or a path.';
  }
  if (settings.profile === 'journald') {
    const units = parseJournalUnits(settings.journalUnits);
    if (units.length > 8 || units.some(unit => unit.length === 0)) {
      errors.journalUnits = 'Choose one to eight systemd units.';
    } else if (units.some(unit => !JOURNAL_UNIT_PATTERN.test(unit))) {
      errors.journalUnits = 'Use valid comma-separated systemd unit names.';
    } else if (new Set(units).size !== units.length) {
      errors.journalUnits = 'Systemd units must be unique.';
    }
    if (
      settings.journalPath !== '/var/log/journal' &&
      settings.journalPath !== '/run/log/journal'
    ) {
      errors.journalPath = 'Choose a supported systemd journal directory.';
    }
  }

  return errors;
}

export function buildLinuxAgentEnv(
  settings: LinuxAgentSettings,
  ingestionKey: string,
) {
  if (ingestionKey.length === 0) {
    throw new Error('A team ingestion key is required');
  }

  const errors = getLinuxAgentConfigErrors(settings);
  if (Object.keys(errors).length > 0) {
    throw new Error('Linux agent settings are invalid');
  }

  const lines = [
    `CLICKSEC_HOST_NAME=${JSON.stringify(settings.hostName)}`,
    `CLICKSEC_OTLP_ENDPOINT=${JSON.stringify(settings.otlpEndpoint)}`,
    `CLICKSEC_INGESTION_TOKEN=${JSON.stringify(ingestionKey)}`,
    `CLICKSEC_ENVIRONMENT=${JSON.stringify(settings.environment)}`,
  ];
  if (settings.profile === 'journald') {
    lines.push(
      `CLICKSEC_JOURNAL_PATH=${JSON.stringify(settings.journalPath)}`,
      `CLICKSEC_JOURNAL_UNITS=${JSON.stringify(parseJournalUnits(settings.journalUnits).join(','))}`,
    );
  }

  return [...lines, ''].join('\n');
}

export function redactLinuxAgentEnv(envFile: string) {
  return envFile.replace(
    /^CLICKSEC_INGESTION_TOKEN=.*$/mu,
    'CLICKSEC_INGESTION_TOKEN="<hidden; use Copy environment file>"',
  );
}
