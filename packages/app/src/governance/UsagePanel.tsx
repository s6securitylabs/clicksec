import { useState } from 'react';
import {
  Alert,
  Button,
  Group,
  Loader,
  Stack,
  Table,
  Text,
  TextInput,
} from '@mantine/core';

import {
  type UsagePrices,
  UsagePricesSchema,
  useUsage,
} from '@/governance/usageApi';
import { usePermissions } from '@/usePermissions';

const formatCount = (value: string) => BigInt(value).toLocaleString('en-US');
export default function UsagePanel({ active }: { active: boolean }) {
  const permissions = usePermissions();
  const allowed = permissions.can('audit:read');
  const [prices, setPrices] = useState<UsagePrices>({});
  const [currency, setCurrency] = useState('');
  const [hotPrice, setHotPrice] = useState('');
  const [archivePrice, setArchivePrice] = useState('');
  const [deliveryPrice, setDeliveryPrice] = useState('');
  const usage = useUsage(active && allowed, prices);
  const input = {
    ...(currency ? { currency: currency.trim().toUpperCase() } : {}),
    ...(hotPrice ? { hotGiBMonth: hotPrice.trim() } : {}),
    ...(archivePrice ? { archiveGiBMonth: archivePrice.trim() } : {}),
    ...(deliveryPrice ? { deliveredMillionUnits: deliveryPrice.trim() } : {}),
  };
  const parsed = UsagePricesSchema.safeParse(input);
  if (!allowed)
    return (
      <Text>Administrator or owner access is required to view usage.</Text>
    );
  const data = usage.isError ? undefined : usage.data;
  return (
    <Stack>
      <Text>
        Measured storage and destination volume. Supply your own prices to
        estimate the observed resources.
      </Text>
      <Group>
        <Button
          variant="secondary"
          disabled={usage.isFetching}
          onClick={() => void usage.refetch()}
        >
          Refresh usage
        </Button>
        {usage.isFetching && <Loader size="sm" />}
      </Group>
      <Group align="end">
        <TextInput
          label="Currency"
          value={currency}
          maxLength={3}
          onChange={event => setCurrency(event.currentTarget.value)}
          placeholder="USD"
        />
        <TextInput
          label="Hot price per GiB per month"
          value={hotPrice}
          onChange={event => setHotPrice(event.currentTarget.value)}
        />
        <TextInput
          label="Archive price per GiB per month"
          value={archivePrice}
          onChange={event => setArchivePrice(event.currentTarget.value)}
        />
        <TextInput
          label="Delivery price per million units"
          value={deliveryPrice}
          onChange={event => setDeliveryPrice(event.currentTarget.value)}
        />
        <Button
          variant="primary"
          disabled={!parsed.success || usage.isFetching}
          onClick={() => {
            if (parsed.success) setPrices(parsed.data);
          }}
        >
          Update estimate
        </Button>
      </Group>
      {!parsed.success && (
        <Text variant="danger">
          Enter a three-letter currency and non-negative prices with at most six
          decimal places.
        </Text>
      )}
      {usage.isError && (
        <Alert role="alert" variant="danger" title="Could not load usage">
          Check your access and service connection, then refresh usage.
        </Alert>
      )}
      {usage.isLoading && <Text>Loading measured usage…</Text>}
      {data && (
        <>
          <Text size="sm" c="dimmed">
            Observed {data.observedAt}
          </Text>
          <Text fw={600}>Hot storage</Text>
          {data.hot.status === 'available' ? (
            <>
              <Text>
                Active compressed data: {formatCount(data.hot.compressedBytes)}{' '}
                bytes
              </Text>
              <Text>Stored physical rows: {formatCount(data.hot.rows)}</Text>
              <Text>
                30-day snapshot estimate:{' '}
                {data.estimates.hot
                  ? `${data.estimates.hot.amount} ${data.estimates.currency}`
                  : 'Unknown'}
              </Text>
              <Table.ScrollContainer minWidth={520}>
                <Table>
                  <Table.Thead>
                    <Table.Tr>
                      <Table.Th>Table</Table.Th>
                      <Table.Th>Physical rows</Table.Th>
                      <Table.Th>Compressed bytes</Table.Th>
                    </Table.Tr>
                  </Table.Thead>
                  <Table.Tbody>
                    {data.hot.tables.map(table => (
                      <Table.Tr key={table.name}>
                        <Table.Td>{table.name}</Table.Td>
                        <Table.Td>{formatCount(table.rows)}</Table.Td>
                        <Table.Td>
                          {formatCount(table.compressedBytes)}
                        </Table.Td>
                      </Table.Tr>
                    ))}
                  </Table.Tbody>
                </Table>
              </Table.ScrollContainer>
            </>
          ) : (
            <Text>Unknown</Text>
          )}
          <Text fw={600}>Published archive originals</Text>
          {data.archive.status === 'available' ? (
            <>
              <Text>
                {formatCount(data.archive.bytes)} bytes across{' '}
                {data.archive.originalVersions} original object versions
              </Text>
              <Text>
                30-day snapshot estimate:{' '}
                {data.estimates.archive
                  ? `${data.estimates.archive.amount} ${data.estimates.currency}`
                  : 'Unknown'}
              </Text>
            </>
          ) : (
            <Text>Unknown</Text>
          )}
          <Text fw={600}>Destination volume</Text>
          {data.delivery.status === 'available' ? (
            <>
              <Text size="sm">
                Advisory exporter acknowledgements during{' '}
                {data.delivery.window.start} to {data.delivery.window.end};
                retries are included.
              </Text>
              {data.delivery.destinations.length === 0 ? (
                <Text>No destination series are configured.</Text>
              ) : (
                <Table.ScrollContainer minWidth={650}>
                  <Table>
                    <Table.Thead>
                      <Table.Tr>
                        <Table.Th>Pipeline</Table.Th>
                        <Table.Th>Destination</Table.Th>
                        <Table.Th>Signal</Table.Th>
                        <Table.Th>Units in window</Table.Th>
                        <Table.Th>Window estimate</Table.Th>
                      </Table.Tr>
                    </Table.Thead>
                    <Table.Tbody>
                      {data.delivery.destinations.map(destination => (
                        <Table.Tr
                          key={`${destination.pipelineId}/${destination.destinationId}/${destination.signal}`}
                        >
                          <Table.Td>{destination.pipelineName}</Table.Td>
                          <Table.Td>{destination.destinationKind}</Table.Td>
                          <Table.Td>{destination.signal}</Table.Td>
                          <Table.Td>
                            {destination.volume.status === 'available'
                              ? formatCount(destination.volume.units)
                              : 'Unknown'}
                          </Table.Td>
                          <Table.Td>
                            {destination.estimate
                              ? `${destination.estimate.amount} ${data.estimates.currency}`
                              : 'Unknown'}
                          </Table.Td>
                        </Table.Tr>
                      ))}
                    </Table.Tbody>
                  </Table>
                </Table.ScrollContainer>
              )}
            </>
          ) : (
            <Text>Unknown</Text>
          )}
          <Alert variant="warning" title="Estimate coverage">
            {data.estimates.assumptions.map(assumption => (
              <Text size="sm" key={assumption}>
                {assumption}
              </Text>
            ))}
          </Alert>
        </>
      )}
    </Stack>
  );
}
