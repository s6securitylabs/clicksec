import { useState } from 'react';
import { z } from 'zod';
import {
  Alert,
  Badge,
  Button,
  Code,
  Drawer,
  Group,
  ScrollArea,
  Stack,
  Text,
  Textarea,
} from '@mantine/core';

import { previewFailureState } from './previewStates';
import type {
  Pipeline,
  PipelinePreviewRequest,
  PipelinePreviewResult,
  PipelineUiError,
} from './types';
import { defaultPreviewRequest } from './types';

type Props = {
  pipeline: Pipeline | null;
  /**
   * The unsaved draft, when it differs from the saved pipeline. Preview always
   * compiles the saved definition server-side, so an operator must be told when
   * what they are looking at is not what they just edited.
   */
  draftDiffers?: boolean;
  opened: boolean;
  position: 'right' | 'bottom';
  onClose: () => void;
  onPreview: (
    id: string,
    request: PipelinePreviewRequest,
  ) => Promise<PipelinePreviewResult>;
};

const requestText = () => JSON.stringify(defaultPreviewRequest(), null, 2);
const previewRequestSchema = z.object({
  schemaVersion: z.literal(1),
  fixtures: z.array(
    z.object({
      id: z.string(),
      body: z.unknown(),
      attributes: z.record(z.string(), z.unknown()).optional(),
      resourceAttributes: z.record(z.string(), z.unknown()).optional(),
    }),
  ),
});
const errorValue = (error: unknown): PipelineUiError => {
  if (error != null && typeof error === 'object') {
    const value = error as Partial<PipelineUiError>;
    return {
      status: value.status,
      code: value.code,
      message: value.message ?? 'Preview failed',
    };
  }
  return { message: 'Preview failed' };
};

const boundedValue = (value: unknown) => {
  const text = JSON.stringify(value);
  return text.length > 2_048 ? `${text.slice(0, 2_048)}…` : text;
};

export default function PipelinePreviewDrawer({
  pipeline,
  draftDiffers = false,
  opened,
  position,
  onClose,
  onPreview,
}: Props) {
  const [fixtures, setFixtures] = useState(requestText);
  const [result, setResult] = useState<PipelinePreviewResult | null>(null);
  const [failure, setFailure] = useState<PipelineUiError | null>(null);
  const [running, setRunning] = useState(false);

  const run = async () => {
    if (pipeline == null) return;
    setRunning(true);
    setResult(null);
    setFailure(null);
    try {
      const parsed = previewRequestSchema.parse(JSON.parse(fixtures));
      const request: PipelinePreviewRequest = {
        schemaVersion: parsed.schemaVersion,
        fixtures: parsed.fixtures.map(fixture => ({
          ...fixture,
          body: fixture.body,
        })),
      };
      setResult(await onPreview(pipeline.id, request));
    } catch (error) {
      setFailure(errorValue(error));
    } finally {
      setRunning(false);
    }
  };

  return (
    <Drawer
      opened={opened}
      onClose={onClose}
      title="Pipeline preview"
      position={position}
      size={position === 'bottom' ? '92%' : 'min(680px, 100vw)'}
      trapFocus
      returnFocus
      closeOnEscape
      closeButtonProps={{ 'aria-label': 'Close pipeline preview' }}
    >
      <Stack gap="md">
        <Alert variant="info" title="Server-owned preview limits">
          <Group gap="xs">
            <Text size="sm">100 records maximum</Text>
            <Text size="sm">2 MiB input</Text>
            <Text size="sm">5 MiB output</Text>
            <Text size="sm">16 levels deep</Text>
            <Text size="sm">10 second deadline</Text>
            <Text size="sm">one concurrent preview</Text>
          </Group>
        </Alert>
        {draftDiffers && (
          <Alert
            variant="warning"
            title="Preview runs the saved pipeline"
            role="status"
            aria-label="Preview runs the saved pipeline"
          >
            This draft has unsaved changes. Preview compiles the saved
            definition on the server, so the result below will not reflect your
            unsaved edits. Save the draft first to preview them.
          </Alert>
        )}
        <Textarea
          label="Fixture records"
          value={fixtures}
          minRows={9}
          autosize
          aria-describedby="pipeline-preview-fixtures-help"
          onChange={event => setFixtures(event.currentTarget.value)}
        />
        <Text
          id="pipeline-preview-fixtures-help"
          size="xs"
          c="var(--color-text-muted)"
        >
          JSON fixtures only. The saved typed pipeline is fetched and compiled
          on the server.
        </Text>
        <Button variant="primary" loading={running} onClick={run}>
          {failure == null ? 'Run preview' : 'Run preview again'}
        </Button>
        {failure != null &&
          (() => {
            const state = previewFailureState(failure);
            return (
              // Mantine's Alert labels itself from its title, and
              // aria-labelledby outranks aria-label, so the stable
              // "Preview failed" name lives on an explicit wrapper while the
              // visible title names the specific failure.
              <div role="alert" aria-label="Preview failed">
                <Alert variant="danger" title={state.title}>
                  <Stack gap={4}>
                    <Text size="sm">{state.recovery}</Text>
                    <Text size="xs" c="var(--color-text-muted)">
                      {failure.code ?? 'request_failed'}
                      {state.serverMessage == null
                        ? ''
                        : `: ${state.serverMessage}`}
                      . No partial result was accepted.
                      {state.retryable
                        ? ' Running preview again may succeed.'
                        : ' Running preview again will fail the same way until this is resolved.'}
                    </Text>
                  </Stack>
                </Alert>
              </div>
            );
          })()}
        {result != null && (
          <section aria-labelledby="preview-result-title">
            <Group justify="space-between" mb="xs">
              <Text component="h2" id="preview-result-title" fw={600}>
                Preview result
              </Text>
              <Text size="sm">Collector {result.collectorVersion}</Text>
            </Group>
            <Group gap="xs" mb="sm">
              <Badge>Received: {result.summary.received}</Badge>
              <Badge variant="success">Kept: {result.summary.kept}</Badge>
              <Badge variant="warning">Dropped: {result.summary.dropped}</Badge>
            </Group>
            <Text size="xs" c="var(--color-text-muted)" mb="sm">
              Definition hash: {result.definitionHash}
            </Text>
            <ScrollArea.Autosize
              mah={420}
              type="auto"
              viewportProps={{
                tabIndex: 0,
                'aria-label': 'Scrollable preview results',
              }}
            >
              <Stack gap="sm">
                {result.results.map(item => (
                  <Alert
                    key={item.id}
                    variant={item.status === 'kept' ? 'success' : 'warning'}
                    title={`${item.id} — ${item.status}`}
                  >
                    <Stack gap="xs">
                      <Code block>{boundedValue(item.before)}</Code>
                      {item.status === 'kept' && (
                        <Code block>{boundedValue(item.after)}</Code>
                      )}
                      {item.diff.map(change => (
                        <Text size="xs" key={`${change.op}-${change.path}`}>
                          {change.op}: {change.path}
                        </Text>
                      ))}
                      {item.diagnostics.map(diagnostic => (
                        <Text
                          size="xs"
                          key={`${diagnostic.code}-${diagnostic.path ?? ''}`}
                        >
                          {diagnostic.message}
                        </Text>
                      ))}
                    </Stack>
                  </Alert>
                ))}
              </Stack>
            </ScrollArea.Autosize>
          </section>
        )}
      </Stack>
    </Drawer>
  );
}
