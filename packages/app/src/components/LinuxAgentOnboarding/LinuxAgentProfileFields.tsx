import { Alert, SegmentedControl, Stack, Text, TextInput } from '@mantine/core';

import type {
  LinuxAgentConfigErrors,
  LinuxAgentProfile,
  LinuxJournalPath,
} from './linuxAgentConfig';

type Props = {
  errors: LinuxAgentConfigErrors;
  journalPath: LinuxJournalPath;
  journalUnits: string;
  onJournalPathChange: (value: LinuxJournalPath) => void;
  onJournalUnitsChange: (value: string) => void;
  onProfileChange: (value: LinuxAgentProfile) => void;
  profile: LinuxAgentProfile;
};

export const ACCESSIBLE_DIMMED_COLOR =
  'light-dark(var(--mantine-color-gray-7), var(--mantine-color-dark-1))';
export const INPUT_STYLES = {
  description: { color: ACCESSIBLE_DIMMED_COLOR },
  error: {
    color: 'light-dark(var(--mantine-color-red-9), var(--mantine-color-red-3))',
  },
  input: { color: 'var(--mantine-color-text)' },
};

export default function LinuxAgentProfileFields({
  errors,
  journalPath,
  journalUnits,
  onJournalPathChange,
  onJournalUnitsChange,
  onProfileChange,
  profile,
}: Props) {
  return (
    <Stack gap="xs">
      <Text size="sm" fw={500}>
        Collection profile
      </Text>
      <SegmentedControl
        aria-label="Collection profile"
        value={profile}
        onChange={value => {
          if (value === 'files' || value === 'journald') onProfileChange(value);
        }}
        data={[
          { label: 'File-backed', value: 'files' },
          { label: 'Journald only', value: 'journald' },
        ]}
      />
      {profile === 'files' ? (
        <Alert variant="info">
          Tails common system, authentication and audit files. This remains the
          default profile and does not read the systemd journal.
        </Alert>
      ) : (
        <>
          <Alert variant="warning" title="Runtime prerequisite">
            This opt-in profile uses only the image in the checked release.env
            lock supplied with the ClickSec release bundle. It includes a
            compatible journalctl and fails if it cannot read the selected host
            journal. It does not read file-backed logs.
          </Alert>
          <Text size="sm" fw={500} mt="xs">
            Journal storage
          </Text>
          <SegmentedControl
            aria-label="Journal storage"
            value={journalPath}
            onChange={value => {
              if (
                value === '/var/log/journal' ||
                value === '/run/log/journal'
              ) {
                onJournalPathChange(value);
              }
            }}
            data={[
              { label: 'Persistent journal', value: '/var/log/journal' },
              { label: 'Volatile journal', value: '/run/log/journal' },
            ]}
          />
          <Text size="xs" c={ACCESSIBLE_DIMMED_COLOR}>
            Choose the directory that exists on the host. It is mounted
            read-only and Compose will not create it.
          </Text>
          <TextInput
            label="Systemd units"
            description="One to eight comma-separated units. The Collector accepts priority info and more severe; debug is excluded by default."
            value={journalUnits}
            onChange={event => onJournalUnitsChange(event.currentTarget.value)}
            error={errors.journalUnits}
            styles={INPUT_STYLES}
          />
        </>
      )}
    </Stack>
  );
}
