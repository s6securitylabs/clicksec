import { Button, Table, Text } from '@mantine/core';

import type { ArchiveExpiryCandidate } from '@/governance/archiveExpiryContract';

export default function ArchiveExpiryCandidates({
  archives,
  blocked,
  onSelect,
}: {
  archives: readonly ArchiveExpiryCandidate[];
  blocked: boolean;
  onSelect: (archive: ArchiveExpiryCandidate) => void;
}) {
  return (
    <Table.ScrollContainer minWidth={560}>
      <Table>
        <Table.Thead>
          <Table.Tr>
            <Table.Th>Archive</Table.Th>
            <Table.Th>Records</Table.Th>
            <Table.Th>Status</Table.Th>
            <Table.Th>Action</Table.Th>
          </Table.Tr>
        </Table.Thead>
        <Table.Tbody>
          {archives.map(archive => (
            <Table.Tr key={`${archive.pipelineId}/${archive.manifestId}`}>
              <Table.Td>
                <Text size="sm">{archive.manifestId}</Text>
                <Text size="xs">
                  {archive.table ?? archive.signal ?? 'Archive'} · Exported{' '}
                  {new Date(archive.exportedAt).toLocaleString()}
                </Text>
              </Table.Td>
              <Table.Td>{archive.rowCount.toLocaleString()}</Table.Td>
              <Table.Td>{archive.status}</Table.Td>
              <Table.Td>
                <Button
                  variant="danger"
                  disabled={blocked || archive.status !== 'available'}
                  onClick={() => onSelect(archive)}
                >
                  Expire archive
                </Button>
              </Table.Td>
            </Table.Tr>
          ))}
        </Table.Tbody>
      </Table>
    </Table.ScrollContainer>
  );
}
