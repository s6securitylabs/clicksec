import { Alert } from '@mantine/core';

import { useSenderRunning } from '@/detections/api';

/** Checks go on without a sender, so nothing else would show that it is gone. */
export function SenderWarning() {
  const { data: running } = useSenderRunning();
  if (running !== false) return null;
  return (
    <Alert variant="danger" title="Messages of alerts are not being sent">
      Alerts are still checked, but the ClickSec task that sends their messages,
      send-notifications, is not running. Ask the person who runs the server to
      start it. Messages are kept for 24 hours and are sent when it is back.
    </Alert>
  );
}
