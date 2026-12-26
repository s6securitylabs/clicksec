import { useState } from 'react';
import { Alert, Badge, Button, Group, Paper, Stack, Text } from '@mantine/core';

import { useAlertDeliveries } from '@/detections/api';
import type { AlertDelivery } from '@/detections/types';
import { FormatTime } from '@/useFormatTime';

const STATES: Record<AlertDelivery['state'], { label: string; color: string }> =
  {
    queued: { label: 'Waiting', color: 'blue' },
    sending: { label: 'Sending', color: 'blue' },
    sent: { label: 'Sent', color: 'green' },
    failed: { label: 'Not sent', color: 'red' },
    uncertain: { label: 'Uncertain', color: 'orange' },
    cancelled: { label: 'Not needed', color: 'gray' },
  };

const KINDS: Record<NonNullable<AlertDelivery['kind']>, string> = {
  problem: 'Problem',
  reminder: 'Reminder',
  recovery: 'Recovery',
  stopped: 'No longer checked',
};

const REASONS: Record<string, string> = {
  ADDRESS_REFUSED:
    'The address of the channel is not allowed. For one inside your network, add its host name to the setting WEBHOOK_HOSTNAME_ALLOWLIST.',
  BODY_TEMPLATE_INVALID: 'The message template of the channel has a mistake.',
  CERTIFICATE_NAME: 'The certificate of the mail server has another name.',
  CERTIFICATE_REFUSED: 'The certificate of the mail server is not trusted.',
  CHANNEL_DELETED: 'The channel has been deleted.',
  CHANNEL_TIMEOUT: 'The channel could not be read in time.',
  CHANNEL_UNREADABLE: 'The channel could not be read.',
  GAVE_UP: 'It could not be sent within 24 hours.',
  HTTP_429: 'The receiver is getting too many messages.',
  LOGIN_NEEDS_TLS:
    'A user name and password are only sent over an encrypted connection.',
  LOGIN_REFUSED: 'The mail server refused the user name or password.',
  MESSAGE_INVALID: 'The stored message is damaged.',
  MESSAGE_MISSING: 'The stored message is missing.',
  NO_ANSWER: 'The mail server gave no clear answer.',
  PROBLEM_NOT_DELIVERED:
    'The message about the problem never arrived there, so there is nothing to take back.',
  RECIPIENT_REMOVED:
    'The recipient has been removed from the channel, or their address was changed.',
  REQUEST_INVALID: 'The address or a header of the channel is not valid.',
  SECRET_UNREADABLE:
    'The address of the channel could not be decrypted. The encryption key may be missing.',
  SENDER_STOPPED: 'ClickSec stopped while it was sending.',
  SMTP_ADDRESS_REFUSED:
    'ClickSec does not send email to this server address or port.',
  TLS_FAILED: 'The mail server did not set up an encrypted connection.',
  TIMEOUT: 'The receiver did not answer in time.',
  UNKNOWN: 'It failed for an unknown reason.',
};

/** More would push the findings below them far down the page. */
const SHOWN = 5;

function reasonFor(code: string) {
  const status = /^HTTP_(\d{3})$/.exec(code)?.[1];
  const refusal = /^SMTP_(\d{3})$/.exec(code)?.[1];
  if (refusal) return `The mail server refused it with code ${refusal}.`;
  return (
    REASONS[code] ??
    (status
      ? `The receiver answered with status ${status}.`
      : `The connection failed (${code}).`)
  );
}

/** How often and how long it was tried, for a message that never arrived. */
function triesOf({ attempts, createdAt, finishedAt }: AlertDelivery) {
  const times = attempts === 1 ? 'once' : `${attempts} times`;
  if (!finishedAt) return `Tried ${times}.`;
  const hours = Math.round(
    (Date.parse(finishedAt) - Date.parse(createdAt)) / 3_600_000,
  );
  return hours < 1
    ? `Tried ${times}.`
    : `Tried ${times} in ${hours} ${hours === 1 ? 'hour' : 'hours'}.`;
}

function Delivery({ delivery }: { delivery: AlertDelivery }) {
  const { state, kind, title, resultCode, attempts, nextAttemptAt } = delivery;
  const { lastTryCode } = delivery;
  return (
    <Paper withBorder p="sm">
      <Stack gap="xs">
        <Group>
          <Badge color={STATES[state].color}>{STATES[state].label}</Badge>
          <Text size="sm">
            {kind ? KINDS[kind] : 'Message'} · {delivery.channelName} ·{' '}
            <FormatTime value={delivery.finishedAt ?? delivery.createdAt} />
          </Text>
        </Group>
        {title && <Text size="sm">{title}</Text>}
        {resultCode && state !== 'sending' && (
          <Text size="xs">{reasonFor(resultCode)}</Text>
        )}
        {lastTryCode && (
          <Text size="xs">The last try: {reasonFor(lastTryCode)}</Text>
        )}
        {state === 'failed' && (attempts > 1 || lastTryCode) && (
          <Text size="xs">{triesOf(delivery)}</Text>
        )}
        {state === 'uncertain' && (
          <Text size="xs">
            It may have arrived, so it is not sent again. Check the receiver.
          </Text>
        )}
        {state === 'queued' && attempts > 0 && nextAttemptAt && (
          <Text size="xs">
            {triesOf(delivery)} Next try: <FormatTime value={nextAttemptAt} />
          </Text>
        )}
      </Stack>
    </Paper>
  );
}

/** Shows nothing for an alert that has not sent any message. */
export function DeliveryList({ id }: { id: string }) {
  const { data, error } = useAlertDeliveries(id);
  const [all, setAll] = useState(false);
  if (error)
    return (
      <Alert variant="danger" title="Could not load messages">
        Retry when the server is available.
      </Alert>
    );
  if (!data?.data.length) return null;
  const waiting = data.data.some(({ state }) => state === 'queued');
  return (
    <Stack gap="md">
      <Text fw={600}>Messages</Text>
      <Text size="xs" c="dimmed">
        Up to {data.limit} recent messages. “Sent” means that the receiver
        accepted it, not that someone has read it.
      </Text>
      {waiting && data.senderRunning === false && (
        <Alert variant="danger" title="Waiting messages are not being sent">
          The ClickSec task that sends messages, send-notifications, is not
          running. Ask the person who runs the server to start it. Messages are
          kept for 24 hours and are sent when it is back. After that they are
          given up.
        </Alert>
      )}
      {data.data.slice(0, all ? undefined : SHOWN).map(delivery => (
        <Delivery key={delivery.id} delivery={delivery} />
      ))}
      {data.data.length > SHOWN && (
        <Group>
          <Button variant="secondary" size="xs" onClick={() => setAll(!all)}>
            {all ? 'Show fewer' : `Show all ${data.data.length}`}
          </Button>
        </Group>
      )}
    </Stack>
  );
}
