import { ReactNode, useEffect, useMemo, useState } from 'react';
import {
  SourceFieldMappingRecord,
  SourceFieldMappingRecordSchema,
  SourceFieldMappingsSchema,
} from '@hyperdx/common-utils/dist/sourceFieldMappings';
import {
  SourceKind,
  TLogSource,
  TSource,
} from '@hyperdx/common-utils/dist/types';
import {
  Button,
  Checkbox,
  Group,
  NativeSelect,
  Stack,
  Text,
  Textarea,
  TextInput,
} from '@mantine/core';
import { useQuery, useQueryClient } from '@tanstack/react-query';

import api, { hdxServer } from '@/api';
import { IS_LOCAL_MODE } from '@/config';
import { useColumns } from '@/hooks/useMetadata';
import {
  resolveFieldMappings,
  saveFieldMappings,
  sourceWriteError,
} from '@/sourceFieldMappings';

import SourceFieldDiscovery from './SourceFieldDiscovery';

type Mappings = SourceFieldMappingRecord['mappings'];
function binding(source: TLogSource): SourceFieldMappingRecord['boundTo'] {
  return {
    connection: source.connection,
    databaseName: source.from.databaseName,
    tableName: source.from.tableName,
    timestampValueExpression: source.timestampValueExpression,
  };
}
const empty: Mappings = {
  version: 1,
  index: '',
  source: '',
  sourcetype: '',
  _time: '',
  _raw: { column: '', retention: 'verbatim', evidence: '' },
};
const identifier = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const textType = /^(String|LowCardinality\(String\))$/;
const timeType = /^DateTime(?:\('UTC'\)|64\([0-9],\s*'UTC'\))$/;
const fields = [
  { key: 'source', label: 'Origin (source)', type: textType },
  { key: 'sourcetype', label: 'Format (sourcetype)', type: textType },
  { key: '_time', label: 'Event time (_time)', type: timeType },
  { key: '_raw', label: 'Original record (_raw)', type: /^String$/ },
] as const;

type Props = {
  sourceId: string;
  renderSchema?: (source: TSource) => ReactNode;
};
export default function SourceMappingEditor({ sourceId, renderSchema }: Props) {
  return IS_LOCAL_MODE ? (
    <Text>
      Mapping authoring requires the server. Local-only mode cannot save or
      resolve authorized mappings.
    </Text>
  ) : (
    <ServerMappingEditor sourceId={sourceId} renderSchema={renderSchema} />
  );
}

function ServerMappingEditor({ sourceId, renderSchema }: Props) {
  const me = api.useMe();
  const queryClient = useQueryClient();
  const scope = `${me.data?.id}:${me.data?.team.id}:${sourceId}`;
  // Re-read by identity, never author from the modal's possibly stale props.
  // Team/user changes get a separate cache entry and a fresh authorized read.
  const sourceQuery = useQuery({
    queryKey: ['sources', 'mapping-authoring', scope],
    queryFn: async () =>
      (await hdxServer('sources', { retry: 0 }).json<TSource[]>()).find(
        s => s.id === sourceId,
      ) ?? null,
    enabled: !!me.data && !me.isError,
    retry: false,
  });
  const source = sourceQuery.data;
  const columns = useColumns(
    {
      connectionId: source?.connection ?? '',
      databaseName: source?.from.databaseName ?? '',
      tableName: source?.from.tableName ?? '',
    },
    { retry: false },
  );
  const [draft, setDraft] = useState<Mappings>();
  const [draftScope, setDraftScope] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');
  const [baseline, setBaseline] = useState<TLogSource>();
  const [conflict, setConflict] = useState(false);
  const [denied, setDenied] = useState(false);
  const [needsReload, setNeedsReload] = useState(false);
  const rawRecord =
    source?.kind === SourceKind.Log ? source.fieldMappings : undefined;
  const record = useMemo(() => {
    const parsed = SourceFieldMappingRecordSchema.safeParse(rawRecord);
    return parsed.success ? parsed.data : undefined;
  }, [rawRecord]);
  const resolution = useQuery({
    queryKey: [
      'source-mapping-resolution',
      scope,
      record,
      source?.connection,
      source?.from,
      source?.timestampValueExpression,
    ],
    enabled:
      !!record &&
      source?.kind === SourceKind.Log &&
      !source.from.clicksecExactRead &&
      !sourceQuery.isError &&
      !me.isError,
    retry: false,
    queryFn: async () => {
      try {
        return await resolveFieldMappings(sourceId, record!.mappings.index);
      } catch (error) {
        throw new Error(await sourceWriteError(error));
      }
    },
  });
  useEffect(() => {
    if ((!draft || draftScope !== scope) && source?.kind === SourceKind.Log) {
      setDraft(record?.mappings ?? empty);
      setBaseline(source);
      setDraftScope(scope);
      setConfirmed(false);
      setConflict(false);
      setDenied(false);
      setNeedsReload(false);
      setError('');
      setStatus('');
    }
  }, [draft, source, draftScope, scope, record]);

  async function reload() {
    setBusy(true);
    setConfirmed(false);
    try {
      const identity = await me.refetch();
      if (identity.error) throw identity.error;
      const result = await sourceQuery.refetch();
      if (result.error) throw result.error;
      if (result.data) {
        // Use the reloaded binding: a source edit may have changed the table.
        await queryClient.invalidateQueries({
          queryKey: [
            'useMetadata.useColumns',
            {
              connectionId: result.data.connection,
              databaseName: result.data.from.databaseName,
              tableName: result.data.from.tableName,
            },
          ],
          exact: true,
        });
      }
      setError('');
      setNeedsReload(false);
      setStatus('Saved mappings reloaded. Your unsaved choices are retained.');
    } catch (error) {
      setError(await sourceWriteError(error));
    } finally {
      setBusy(false);
    }
  }
  if (me.isError || (!me.isLoading && !me.data))
    return (
      <Stack>
        <Text role="alert">
          Current team permissions are unavailable. Reload before editing.
        </Text>
        <Button onClick={() => me.refetch()}>Reload permissions</Button>
      </Stack>
    );
  if (sourceQuery.isError && !source)
    return (
      <Stack>
        <Text role="alert">
          Saved source is unavailable. Check your access and connection.
        </Text>
        <Button onClick={reload}>Reload saved mappings</Button>
      </Stack>
    );
  if (sourceQuery.isSuccess && !source)
    return (
      <Text role="alert">Source is unavailable to your current team.</Text>
    );
  if (
    source &&
    (source.kind !== SourceKind.Log || source.from.clicksecExactRead)
  )
    return (
      <Stack>
        <Text>
          Installation-owned, exact-read and non-log source mappings cannot be
          edited here.
        </Text>
        {source.kind === SourceKind.Log && (
          <SourceFieldDiscovery
            connectionId={source.connection}
            databaseName={source.from.databaseName}
            tableName={source.from.tableName}
            timestampValueExpression={source.timestampValueExpression}
            fieldMappings={source.fieldMappings}
          />
        )}
        {renderSchema?.(source)}
      </Stack>
    );
  if (rawRecord != null && !record)
    return (
      <Stack>
        <Text role="alert">
          Saved mappings are invalid. Reload and ask an operator to repair the
          saved configuration; a writable revision cannot be inferred.
        </Text>
        <Button onClick={reload} disabled={busy}>
          Reload saved mappings
        </Button>
        {source && renderSchema?.(source)}
      </Stack>
    );
  if (source?.kind !== SourceKind.Log || !draft || draftScope !== scope)
    return <Text role="status">Loading saved source…</Text>;

  const bindingChanged =
    !!baseline &&
    JSON.stringify(binding(baseline)) !== JSON.stringify(binding(source));
  const changed =
    bindingChanged ||
    baseline?.fieldMappings?.revision !== source.fieldMappings?.revision;
  const canEdit =
    !denied &&
    !!me.data?.permissions?.includes('pipeline:write') &&
    !me.isError &&
    !source.disabled;
  const refreshing =
    sourceQuery.isFetching || me.isFetching || columns.isFetching;
  const fieldIssue = !identifier.test(source.timestampValueExpression)
    ? 'Update the native source event-time configuration first: mappings require one explicit UTC DateTime or DateTime64 column.'
    : columns.isError
      ? 'Table fields are unavailable. Check access and connection, then choose Refresh table fields. Your unsaved choices are retained.'
      : columns.isLoading || !columns.data
        ? 'Loading table fields…'
        : !SourceFieldMappingsSchema.safeParse(draft).success
          ? 'Choose all five mappings and describe verbatim retention. The dataset must start with a letter and contain only letters, numbers, underscores or hyphens (up to 128 characters).'
          : draft._time !== source.timestampValueExpression
            ? '_time must match the native event-time column. Update the source configuration first, then reload.'
            : fields
                .map(({ key, type }) => {
                  const name = key === '_raw' ? draft._raw.column : draft[key];
                  const matches = columns.data!.filter(c => c.name === name);
                  return matches.length !== 1
                    ? `Mapped column ${name} is unavailable. Select a current table column.`
                    : !type.test(matches[0].type)
                      ? `Mapped column ${name} has an unsupported type. Use String for raw, String or LowCardinality(String) for origin/format, and explicit UTC DateTime or DateTime64 for time.`
                      : '';
                })
                .find(Boolean);
  const blocked =
    !canEdit ||
    refreshing ||
    sourceQuery.isError ||
    !!fieldIssue ||
    changed ||
    conflict ||
    !confirmed ||
    busy;

  function adopt(keepDraft: boolean) {
    if (
      source?.kind !== SourceKind.Log ||
      refreshing ||
      sourceQuery.isError ||
      needsReload
    )
      return;
    if (!keepDraft) setDraft(record?.mappings ?? empty);
    setBaseline(source);
    setConfirmed(false);
    setConflict(false);
    setError('');
    setStatus(
      'Review every column for the current binding and confirm retention again before saving.',
    );
  }
  function edit(next: Mappings) {
    setDraft(next);
    setConfirmed(false);
  }
  async function save() {
    if (blocked || !baseline || !draft || source?.kind !== SourceKind.Log)
      return;
    setBusy(true);
    setError('');
    try {
      const saved = await saveFieldMappings(
        sourceId,
        baseline.fieldMappings?.revision ?? 0,
        draft,
        binding(baseline),
      );
      setStatus(
        `Saved revision ${saved.revision}. Reload the source to confirm its current configuration.`,
      );
      setBaseline({ ...source, fieldMappings: saved });
      setDraft(saved.mappings);
      const reloaded = await sourceQuery.refetch();
      if (reloaded.error) throw reloaded.error;
      await queryClient.invalidateQueries({
        queryKey: ['sources'],
        exact: true,
      });
      setStatus(
        `Saved revision ${saved.revision}. Configuration was reloaded.`,
      );
    } catch (error) {
      setConflict(true);
      setNeedsReload(true);
      if (
        (error as { response?: { status: number } })?.response?.status === 403
      )
        setDenied(true);
      setError(await sourceWriteError(error));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Stack gap="sm">
      <Text fw={600}>Edit query field mappings for {source.name}</Text>
      <Text size="sm">
        Current binding: {source.from.databaseName}.{source.from.tableName};
        connection {source.connection}; event time{' '}
        {source.timestampValueExpression}.
      </Text>
      <Text size="sm">
        The logical dataset names this authorized source table. It is not a
        physical ClickHouse index or an access grant.
      </Text>
      {denied && (
        <Text>
          Saving was refused by installation bindings or team permissions. Check
          with an operator before reopening this editor.
        </Text>
      )}
      {!canEdit && (
        <Text>
          {source.disabled
            ? 'Enable this source before editing mappings.'
            : denied
              ? 'Editing is disabled after the server refused this save. Check the reason above with your administrator.'
              : 'Your current team role cannot edit mappings.'}
        </Text>
      )}
      <fieldset
        disabled={!canEdit || busy || refreshing || sourceQuery.isError}
        style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}
      >
        <Stack gap="sm">
          <TextInput
            label="Logical dataset (index)"
            value={draft.index}
            maxLength={128}
            onChange={e => edit({ ...draft, index: e.currentTarget.value })}
          />
          {fields.map(({ key, label, type }) => {
            const value = key === '_raw' ? draft._raw.column : draft[key];
            const data = [
              { value: '', label: 'Select a column' },
              ...(columns.data ?? []).map(c => ({
                value: c.name,
                label: `${c.name} — ${c.type}`,
                disabled: !identifier.test(c.name) || !type.test(c.type),
              })),
            ];
            if (value && !data.some(c => c.value === value))
              data.push({ value, label: `${value} (unavailable)` });
            return (
              <NativeSelect
                key={key}
                label={label}
                data={data}
                value={value}
                onChange={e =>
                  edit(
                    key === '_raw'
                      ? {
                          ...draft,
                          _raw: {
                            ...draft._raw,
                            column: e.currentTarget.value,
                          },
                        }
                      : { ...draft, [key]: e.currentTarget.value },
                  )
                }
              />
            );
          })}
          <Textarea
            label="Retention declaration"
            value={draft._raw.evidence}
            maxLength={1000}
            onChange={e =>
              edit({
                ...draft,
                _raw: { ...draft._raw, evidence: e.currentTarget.value },
              })
            }
          />
          <Text size="sm">
            Verbatim retention is an operator declaration, not proof from a
            column name or schema check.
          </Text>
          <Checkbox
            label="I confirm this column retains the original record verbatim."
            checked={confirmed}
            onChange={e => setConfirmed(e.currentTarget.checked)}
          />
        </Stack>
      </fieldset>
      {fieldIssue && <Text size="sm">{fieldIssue}</Text>}
      {(error || changed || sourceQuery.isError) && (
        <Text role="alert">
          {error ||
            (bindingChanged
              ? 'Source binding changed. Reload and review your draft before remapping.'
              : changed
                ? 'Saved mappings changed. Reload before saving; your edits are retained.'
                : 'Source refresh failed. Your edits are retained; reload before saving.')}
        </Text>
      )}
      <Group>
        <Button onClick={save} loading={busy} disabled={blocked}>
          Save mappings
        </Button>
        <Button
          variant="secondary"
          disabled={busy || refreshing}
          onClick={reload}
        >
          Reload saved mappings
        </Button>
        <Button
          variant="secondary"
          disabled={busy || refreshing || sourceQuery.isError}
          onClick={() => {
            setConfirmed(false);
            void columns.refetch?.();
          }}
        >
          Refresh table fields
        </Button>
        {(changed || conflict) && (
          <>
            <Button
              variant="secondary"
              disabled={
                busy || refreshing || sourceQuery.isError || needsReload
              }
              onClick={() => adopt(false)}
            >
              Use saved mappings
            </Button>
            <Button
              variant="secondary"
              disabled={
                busy || refreshing || sourceQuery.isError || needsReload
              }
              onClick={() => adopt(true)}
            >
              Review my draft for current binding
            </Button>
          </>
        )}
      </Group>
      {status && !changed && <Text role="status">{status}</Text>}
      {record && (
        <>
          <Button
            variant="secondary"
            disabled={busy || refreshing || resolution.isFetching}
            onClick={() => {
              setConfirmed(false);
              void resolution.refetch();
              void columns.refetch?.();
            }}
          >
            Check saved mappings
          </Button>
          {refreshing || resolution.isFetching ? (
            <Text role="status">
              Checking saved mappings against the current binding…
            </Text>
          ) : resolution.isError ? (
            <Text role="alert">
              Server resolution unavailable: {resolution.error.message}
            </Text>
          ) : resolution.data &&
            resolution.data.revision === record.revision &&
            JSON.stringify(resolution.data.boundTo) ===
              JSON.stringify(binding(source)) ? (
            <Text role="status">
              Server resolved revision {resolution.data.revision} for the
              current source binding. This checks metadata, not retained record
              contents.
            </Text>
          ) : (
            <Text>
              Resolution is not current. Reload and check the saved mapping
              again.
            </Text>
          )}
        </>
      )}
      <SourceFieldDiscovery
        connectionId={source.connection}
        databaseName={source.from.databaseName}
        tableName={source.from.tableName}
        timestampValueExpression={source.timestampValueExpression}
        fieldMappings={source.fieldMappings}
      />
      {renderSchema?.(source)}
    </Stack>
  );
}
