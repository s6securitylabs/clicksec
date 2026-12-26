import { useEffect, useRef, useState } from 'react';
import {
  can,
  effectiveRole,
} from '@hyperdx/common-utils/dist/governancePermissions';
import type { InspectedSplPreview } from '@hyperdx/common-utils/dist/splExecution';
import {
  Anchor,
  Button,
  Modal,
  ScrollArea,
  Stack,
  Table,
  Text,
  Textarea,
  TextInput,
} from '@mantine/core';

import api, { hdxServer } from '@/api';
import { IS_LOCAL_MODE } from '@/config';

type Props = { sourceId?: string | null; dateRange: [Date, Date] };
type Preview = InspectedSplPreview;

export default function SplPreviewButton(props: Props) {
  return IS_LOCAL_MODE ? null : <ServerSplPreviewButton {...props} />;
}
function ServerSplPreviewButton({ sourceId, dateRange }: Props) {
  const me = api.useMe();
  const [opened, setOpened] = useState(false);
  return (
    <>
      <Button
        type="button"
        variant="secondary"
        size="xs"
        onClick={() => setOpened(true)}
      >
        SPL preview
      </Button>
      <Modal
        opened={opened}
        onClose={() => setOpened(false)}
        title="SPL translation preview"
        size="xl"
      >
        {!sourceId ? (
          <Text>Select a source in Search first.</Text>
        ) : !me.data || me.isError ? (
          <Text role="alert">Sign in to resolve an authorized source.</Text>
        ) : (
          <PreviewForm
            key={JSON.stringify([me.data.id, me.data.team.id, sourceId])}
            sourceId={sourceId}
            from={dateRange[0].toISOString()}
            to={dateRange[1].toISOString()}
          />
        )}
      </Modal>
    </>
  );
}
export function PreviewForm({
  sourceId,
  from,
  to,
  savedSearchId,
  initialQuery = '',
}: {
  sourceId: string;
  from: string;
  to: string;
  savedSearchId?: string;
  initialQuery?: string;
}) {
  const [query, setQuery] = useState(initialQuery);
  return (
    <Stack gap="sm">
      <Text size="sm">
        Enter SPL for the selected source’s configured logical dataset. Supports
        source filters, where, fields/table, rename, stats count, and sort/head.
        Unsupported syntax stops translation.
      </Text>
      <Text size="sm">
        Event time: {from} inclusive to {to} exclusive (UTC).{' '}
        {savedSearchId
          ? 'Saved absolute time range.'
          : 'Change this range in Search.'}
      </Text>
      <Textarea
        label="SPL query"
        placeholder="index=your_dataset | stats count"
        readOnly={!!savedSearchId}
        value={query}
        onChange={event => setQuery(event.currentTarget.value)}
        minRows={4}
        maxLength={8192}
      />
      {/* Time and query changes discard requests/results, not the draft input. */}
      <PreviewRequest
        key={JSON.stringify([query, from, to, savedSearchId])}
        savedSearchId={savedSearchId}
        sourceId={sourceId}
        query={query}
        from={from}
        to={to}
      />
    </Stack>
  );
}
function PreviewRequest({
  sourceId,
  query,
  from,
  to,
  savedSearchId,
}: {
  sourceId: string;
  query: string;
  from: string;
  to: string;
  savedSearchId?: string;
}) {
  const me = api.useMe();
  const canSave =
    !savedSearchId &&
    !!me.data &&
    can(effectiveRole(me.data), 'dashboard:write');
  const [result, setResult] = useState<Preview>();
  const [rows, setRows] = useState<Record<string, unknown>[]>();
  const [name, setName] = useState('');
  const [savedId, setSavedId] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const pending = useRef<AbortController | undefined>(undefined);
  useEffect(() => () => pending.current?.abort(), []);
  async function perform(action: 'preview' | 'run' | 'save') {
    if (busy || (action !== 'preview' && !result)) return;
    pending.current?.abort();
    const request = new AbortController();
    pending.current = request;
    if (action === 'preview') {
      setResult(undefined);
      setSavedId(undefined);
    }
    if (action !== 'save') setRows(undefined);
    setError('');
    setBusy(true);
    try {
      if (action === 'preview') {
        const value = await hdxServer(
          savedSearchId
            ? `saved-search/${encodeURIComponent(savedSearchId)}/spl-preview`
            : `sources/${encodeURIComponent(sourceId)}/spl-preview`,
          {
            ...(savedSearchId ? {} : { searchParams: { query, from, to } }),
            retry: 0,
            timeout: 10000,
            signal: request.signal,
          },
        ).json<Preview>();
        if (!request.signal.aborted) setResult(value);
      } else {
        const payload = {
          provenance: result!.provenance,
          inspection: result!.inspection,
          ...(savedSearchId ? { savedSearchId } : {}),
        };
        if (action === 'run') {
          const value = await hdxServer('clickhouse-proxy/spl', {
            method: 'POST',
            json: payload,
            retry: 0,
            timeout: 35000,
            signal: request.signal,
          }).json<{ data: Record<string, unknown>[] }>();
          if (!request.signal.aborted) setRows(value.data);
        } else {
          const value = await hdxServer('saved-search/spl', {
            method: 'POST',
            json: { ...payload, name: name.trim(), tags: [] },
            retry: 0,
            timeout: 10000,
            signal: request.signal,
          }).json<{ id: string }>();
          if (!request.signal.aborted) setSavedId(value.id);
        }
      }
    } catch (failure) {
      let message =
        'Request failed. Check your session, source access and connection, then preview again. No automatic retry was made.';
      try {
        const body = await (
          failure as { response?: Response }
        ).response?.json();
        if (
          body &&
          typeof body.message === 'string' &&
          body.message.length <= 1000
        ) {
          const code =
            typeof body.code === 'string' && /^[A-Z_]{1,64}$/.test(body.code)
              ? body.code
              : 'DEPENDENCY_ERROR';
          const position =
            Number.isInteger(body.position) &&
            body.position >= 0 &&
            body.position < 8192
              ? ` at character ${body.position + 1}`
              : '';
          message = `${code}${position}: ${body.message}`;
        }
      } catch {
        /* Keep local recovery text for non-JSON responses. */
      }
      if (!request.signal.aborted) {
        setError(message);
        setResult(undefined);
        setRows(undefined);
      }
    } finally {
      if (!request.signal.aborted) setBusy(false);
    }
  }
  return (
    <>
      <Button
        type="button"
        onClick={() => perform('preview')}
        loading={busy}
        disabled={!query.trim()}
      >
        Preview SQL
      </Button>
      <Text size="sm">
        Inspect the SQL before running or saving. Each action checks current
        access and dependencies. Splunk equivalence is unverified.
      </Text>
      {error && <Text role="alert">{error}</Text>}
      {result && (
        <>
          <Text size="sm">
            Dataset {result.dataset}; mapping revision {result.mappingRevision};
            compiler {result.compilerVersion}. Output limit: {result.rowLimit}{' '}
            rows.
          </Text>
          <Text size="sm">
            Reads source-table rows without deduplication. Missing/null, case,
            text sorting and duplicate semantics need reference-engine proof.
            Without a complete sort key, row order and head selection are not
            defined.
          </Text>
          <Textarea
            label="ClickHouse SQL preview"
            readOnly
            value={result.sql}
            autosize
            minRows={6}
            maxRows={18}
            styles={{ input: { fontFamily: 'monospace' } }}
          />
          <Button type="button" disabled={busy} onClick={() => perform('run')}>
            Run inspected SPL
          </Button>
          {canSave && (
            <>
              <TextInput
                label="Saved query name"
                value={name}
                maxLength={256}
                onChange={event => setName(event.currentTarget.value)}
              />
              <Button
                type="button"
                disabled={busy || !name.trim()}
                onClick={() => perform('save')}
              >
                Save original SPL
              </Button>
            </>
          )}
          {savedId && (
            <Anchor href={`/search/${encodeURIComponent(savedId)}`}>
              Open saved SPL
            </Anchor>
          )}
          {rows && (
            <>
              <Text role="status">
                {rows.length} rows returned. At most {result.rowLimit} rows are
                shown; a full limit can omit further matches.
              </Text>
              <ScrollArea mah={360}>
                <Table aria-label="SPL results">
                  <Table.Thead>
                    <Table.Tr>
                      {result.outputFields.map(field => (
                        <Table.Th key={field.name}>{field.name}</Table.Th>
                      ))}
                    </Table.Tr>
                  </Table.Thead>
                  <Table.Tbody>
                    {rows.map((row, index) => (
                      <Table.Tr key={index}>
                        {result.outputFields.map(field => (
                          <Table.Td
                            key={field.name}
                            style={{ whiteSpace: 'pre-wrap' }}
                          >
                            {typeof row[field.name] === 'string'
                              ? (row[field.name] as string)
                              : JSON.stringify(row[field.name])}
                          </Table.Td>
                        ))}
                      </Table.Tr>
                    ))}
                  </Table.Tbody>
                </Table>
              </ScrollArea>
            </>
          )}
        </>
      )}
    </>
  );
}
