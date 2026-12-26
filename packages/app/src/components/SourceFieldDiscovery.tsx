import {
  SourceFieldMappingRecord,
  SourceFieldMappingRecordSchema,
} from '@hyperdx/common-utils/dist/sourceFieldMappings';
import { Code, Stack, Table, Text } from '@mantine/core';

import { useColumns } from '@/hooks/useMetadata';

type Props = {
  connectionId: string;
  databaseName: string;
  tableName: string;
  timestampValueExpression?: string;
  fieldMappings?: SourceFieldMappingRecord;
};

// Show configuration only. Current permissions and types are checked by the
// server resolver; column labels never establish original-record retention.
export default function SourceFieldDiscovery({
  timestampValueExpression,
  fieldMappings,
  ...table
}: Props) {
  const { data: columns, isLoading, isError } = useColumns(table);
  const parsed = SourceFieldMappingRecordSchema.safeParse(fieldMappings);
  const record = parsed.success ? parsed.data : undefined;
  const binding = record?.boundTo;
  const issue =
    fieldMappings != null && !record
      ? 'Saved mappings are invalid. Ask an operator to reload and configure them.'
      : binding &&
          (binding.connection !== table.connectionId ||
            binding.databaseName !== table.databaseName ||
            binding.tableName !== table.tableName ||
            binding.timestampValueExpression !== timestampValueExpression ||
            record?.mappings._time !== timestampValueExpression)
        ? 'Source binding changed. Ask an operator to reload and save explicit mappings again.'
        : undefined;
  const saved = issue ? undefined : record?.mappings;
  const mappings = [
    ['index', 'Authorized logical dataset', saved?.index],
    ['source', 'Event origin', saved?.source],
    ['sourcetype', 'Event format', saved?.sourcetype],
    ['_time', 'Event timestamp', saved?._time ?? timestampValueExpression],
    ['_raw', 'Retained original record', saved?._raw.column],
  ];

  return (
    <Stack gap="sm" mb="md">
      <Text fw={600}>Query field mappings</Text>
      <Text size="sm" c="dimmed">
        These meanings support query portability. A logical dataset is not a
        physical ClickHouse index. Missing mappings need explicit configuration;
        field names alone do not establish a mapping.
      </Text>
      {issue && (
        <Text role="alert" size="sm">
          {issue}
        </Text>
      )}
      {saved && (
        <Text size="sm" c="dimmed">
          Saved revision {record?.revision}. Server resolution is required
          before using these mappings in a query. The logical dataset names this
          source’s table; it does not select another table or filter records.
        </Text>
      )}
      <Table aria-label="Query field mappings">
        <Table.Thead>
          <Table.Tr>
            <Table.Th>Field</Table.Th>
            <Table.Th>Meaning</Table.Th>
            <Table.Th>Mapping</Table.Th>
          </Table.Tr>
        </Table.Thead>
        <Table.Tbody>
          {mappings.map(([field, meaning, expression]) => (
            <Table.Tr key={field}>
              <Table.Td>
                <Code>{field}</Code>
              </Table.Td>
              <Table.Td>{meaning}</Table.Td>
              <Table.Td>
                {issue ? (
                  'Unavailable mapping'
                ) : expression?.trim() ? (
                  <>
                    {saved ? 'Saved binding: ' : 'Configured expression: '}
                    <Code>{expression}</Code>
                  </>
                ) : (
                  'Missing mapping'
                )}
              </Table.Td>
            </Table.Tr>
          ))}
        </Table.Tbody>
      </Table>
      {saved && (
        <Text size="sm" c="dimmed">
          Operator-declared verbatim retention: {saved._raw.evidence}
        </Text>
      )}
      <Text size="sm" c="dimmed">
        The configured event-time expression is shown without executing it. The
        display body is not proof of a retained original record.
      </Text>
      <Text fw={600}>Available table fields</Text>
      <Text size="sm" c="dimmed">
        Column names and types from this source’s table. Nested attribute keys
        and record values are not sampled.
      </Text>
      {isError ? (
        <Text role="alert" size="sm">
          Table fields are unavailable. Check your access and connection, then
          reopen this dialog.
        </Text>
      ) : isLoading ? (
        <Text role="status" size="sm">
          Loading table fields…
        </Text>
      ) : !columns?.length ? (
        <Text size="sm">No table fields were returned.</Text>
      ) : (
        <Table aria-label="Available table fields">
          <Table.Thead>
            <Table.Tr>
              <Table.Th>Name</Table.Th>
              <Table.Th>Type</Table.Th>
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {columns?.map(column => (
              <Table.Tr key={column.name}>
                <Table.Td>
                  <Code>{column.name}</Code>
                </Table.Td>
                <Table.Td>
                  <Code>{column.type}</Code>
                </Table.Td>
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
      )}
    </Stack>
  );
}
