import { useEffect, useRef } from 'react';
import { Alert, Button, Stack, Text } from '@mantine/core';

import type { PipelineUiError } from './types';

type SaveFailureContext = {
  error: PipelineUiError;
  draftName: string;
  attemptedVersion: number;
};

export type DraftSaveState =
  | { status: 'idle' }
  | ({ status: 'conflict' } & SaveFailureContext)
  | ({ status: 'blocked' } & SaveFailureContext)
  | ({ status: 'error' } & SaveFailureContext)
  | ({ status: 'reconfirm'; reviewedVersion: number } & SaveFailureContext);

type Props = {
  state: DraftSaveState;
  latestVersion?: number;
  onReview: () => void;
  onRetry: () => void;
  onReset: () => void;
};

export default function PipelineDraftSaveStatus({
  state,
  latestVersion,
  onReview,
  onRetry,
  onReset,
}: Props) {
  const alertRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (state.status !== 'idle') alertRef.current?.focus();
  }, [state]);

  if (state.status === 'idle') return null;

  if (state.status === 'conflict') {
    const latestIsFresh =
      latestVersion != null && latestVersion !== state.attemptedVersion;
    return (
      <Alert
        ref={alertRef}
        tabIndex={-1}
        variant="danger"
        title="Draft version conflict"
        role="alert"
        aria-label="Draft version conflict"
      >
        <Stack gap="xs">
          <Text>{state.error.message}</Text>
          <Text size="sm">
            Operator draft “{state.draftName}” is preserved. Expected version{' '}
            {state.attemptedVersion}. Latest loaded version{' '}
            {latestVersion ?? 'is still loading'}.
          </Text>
          <Text size="sm">
            Review the latest server version, then explicitly reconfirm. The
            save was not retried.
          </Text>
          <Button
            variant="secondary"
            disabled={!latestIsFresh}
            onClick={onReview}
          >
            Review latest version
          </Button>
        </Stack>
      </Alert>
    );
  }

  if (state.status === 'reconfirm') {
    return (
      <Alert
        ref={alertRef}
        tabIndex={-1}
        variant="info"
        title="Draft review required"
        role="alert"
        aria-label="Draft review required"
      >
        The operator draft is preserved and now targets reviewed version{' '}
        {state.reviewedVersion}. Use the reconfirm save action to continue.
      </Alert>
    );
  }

  if (state.status === 'blocked') {
    return (
      <Alert
        ref={alertRef}
        tabIndex={-1}
        variant="danger"
        title="This change was not saved"
        role="alert"
        aria-label="This change was not saved"
      >
        <Stack gap="xs">
          <Text>{state.error.message}</Text>
          <Text size="sm">
            Your edits to “{state.draftName}” are still on this page. Go back to
            the saved pipeline before you make another change.
          </Text>
          <Button variant="secondary" onClick={onReset}>
            Go back to the saved pipeline
          </Button>
        </Stack>
      </Alert>
    );
  }

  return (
    <Alert
      ref={alertRef}
      tabIndex={-1}
      variant="danger"
      title="Draft save failed"
      role="alert"
      aria-label="Draft save failed"
    >
      <Stack gap="xs">
        <Text>
          {state.error.code ?? `HTTP ${state.error.status ?? 'error'}`}:{' '}
          {state.error.message}
        </Text>
        <Text size="sm">
          Operator draft “{state.draftName}” is preserved at expected version{' '}
          {state.attemptedVersion}.
        </Text>
        <Button variant="secondary" onClick={onRetry}>
          Try save again
        </Button>
      </Stack>
    </Alert>
  );
}
