import { useState } from 'react';
import { useRouter } from 'next/router';
import HyperDX from '@hyperdx/browser';
import { Button, Group, Modal, Stack, Text, Textarea } from '@mantine/core';
import { useLocalStorage } from '@mantine/hooks';
import { IconThumbDown, IconThumbUp } from '@tabler/icons-react';

import { IS_LOCAL_MODE } from '@/config';

type FeedbackVote = 'up' | 'down';

const FORCE_ENABLE_KEY = 'hdx-feedback-enabled';

/**
 * Feedback travels with the app's own browser telemetry, which local mode does
 * not have. localStorage.setItem('hdx-feedback-enabled', 'true') turns it on.
 */
export function useFeedbackEnabled(): boolean {
  const [forceEnabled] = useLocalStorage<boolean>({
    key: FORCE_ENABLE_KEY,
    defaultValue: false,
  });
  return !IS_LOCAL_MODE || forceEnabled === true;
}

export function AppNavFeedbackModal({
  opened,
  onClose,
}: {
  opened: boolean;
  onClose: () => void;
}) {
  const router = useRouter();
  const [vote, setVote] = useState<FeedbackVote | null>(null);
  const [comment, setComment] = useState('');
  const [isSent, setIsSent] = useState(false);

  const send = (action: string, details: { vote: string; comment?: string }) =>
    HyperDX.addAction(action, {
      ...details,
      page: router.pathname,
      route: router.asPath,
    });

  const handleVote = (newVote: FeedbackVote) => {
    setVote(newVote);
    send('user feedback vote', { vote: newVote });
  };

  const handleSubmit = () => {
    send('user feedback comment', { vote: vote ?? '', comment });
    setIsSent(true);
  };

  const handleClose = () => {
    setVote(null);
    setComment('');
    setIsSent(false);
    onClose();
  };

  return (
    <Modal
      opened={opened}
      onClose={handleClose}
      title="Give feedback"
      data-testid="feedback-modal"
    >
      {isSent ? (
        <Text size="sm" role="status" data-testid="feedback-thanks">
          Thanks for your feedback!
        </Text>
      ) : (
        <Stack gap="sm">
          <Text size="sm">How is this page working for you?</Text>
          <Group gap="xs">
            <Button
              variant={vote === 'up' ? 'primary' : 'secondary'}
              aria-pressed={vote === 'up'}
              leftSection={<IconThumbUp size={16} />}
              onClick={() => handleVote('up')}
              data-testid="feedback-thumbs-up"
            >
              Good
            </Button>
            <Button
              variant={vote === 'down' ? 'primary' : 'secondary'}
              aria-pressed={vote === 'down'}
              leftSection={<IconThumbDown size={16} />}
              onClick={() => handleVote('down')}
              data-testid="feedback-thumbs-down"
            >
              Not good
            </Button>
          </Group>
          <Textarea
            label="Tell us more (optional)"
            value={comment}
            onChange={event => setComment(event.currentTarget.value)}
            minRows={3}
            maxRows={8}
            autosize
            data-testid="feedback-comment"
          />
          <Group justify="flex-end">
            <Button
              variant="primary"
              onClick={handleSubmit}
              disabled={vote == null && !comment.trim()}
              data-testid="feedback-submit"
            >
              Send
            </Button>
          </Group>
        </Stack>
      )}
    </Modal>
  );
}
