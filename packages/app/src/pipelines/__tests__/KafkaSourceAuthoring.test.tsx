import { useState } from 'react';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import SourceFields from '@/pipelines/authoring/SourceFields';
import StructureDiagnostics from '@/pipelines/authoring/StructureDiagnostics';
import type { PipelineSecret, PipelineSource } from '@/pipelines/types';

window.HTMLElement.prototype.scrollIntoView = jest.fn();

const reference = (name: string) => ({ secretRef: { kind: 'env', name } });
const original: PipelineSource = {
  name: 'security-input',
  kind: 'kafka',
  brokers: ['broker:9093'],
  topic: 'security-events',
  encoding: 'text',
  initialOffset: 'earliest',
  sasl: {
    mechanism: 'scram_sha_512',
    username: 'source-user',
    password: reference('KAFKA_PASSWORD'),
  },
  tls: {
    ca: reference('KAFKA_SERVER_CA'),
    client: {
      certificate: reference('KAFKA_CLIENT_CERT'),
      key: reference('KAFKA_CLIENT_KEY'),
    },
  },
};
const secrets: PipelineSecret[] = [
  'KAFKA_PASSWORD',
  'KAFKA_SERVER_CA',
  'KAFKA_CLIENT_CERT',
  'KAFKA_CLIENT_KEY',
].map((name, index) => ({
  id: `507f1f77bcf86cd79943905${index}`,
  name,
  keyFingerprint: `sha256:${'k'.repeat(43)}`,
  version: 1,
  createdAt: '2026-10-06T00:00:00.000Z',
  updatedAt: '2026-10-06T00:00:00.000Z',
}));

function Harness({ onChange }: { onChange: (value: PipelineSource) => void }) {
  const [source, setSource] = useState(original);
  return (
    <SourceFields
      source={source}
      secrets={secrets}
      onChange={patch => {
        const next = { ...source, ...patch };
        setSource(next);
        onChange(next);
      }}
    />
  );
}

describe('Kafka source authoring', () => {
  it('warns about every unresolved trust and client credential reference', () => {
    renderWithMantine(
      <StructureDiagnostics
        definition={{
          schemaVersion: 1,
          version: 1,
          name: 'Kafka authoring',
          enabled: false,
          target: { role: 'edge' },
          sources: [original],
          processors: [],
          routes: [{ from: original.name, to: 'gateway' }],
          destinations: [{ name: 'gateway', kind: 'gateway-forward' }],
        }}
        secrets={[secrets[0]]}
      />,
    );
    for (const name of [
      'KAFKA_SERVER_CA',
      'KAFKA_CLIENT_CERT',
      'KAFKA_CLIENT_KEY',
    ])
      expect(screen.getByText(new RegExp(name))).toBeInTheDocument();
  });
  it('loads encoding, offset, independent server CA and client identity references', () => {
    renderWithMantine(<Harness onChange={jest.fn()} />);
    expect(
      screen.getByRole('combobox', { name: 'Message format' }),
    ).toHaveValue('UTF-8 text');
    expect(
      screen.getByRole('combobox', { name: 'Initial position' }),
    ).toHaveValue('Start of topic');
    expect(screen.getByLabelText('Use TLS')).toBeChecked();
    expect(
      screen.getByRole('combobox', { name: 'Broker CA secret' }),
    ).toHaveValue('KAFKA_SERVER_CA');
    expect(
      screen.getByRole('combobox', { name: 'Client certificate secret' }),
    ).toHaveValue('KAFKA_CLIENT_CERT');
    expect(
      screen.getByRole('combobox', { name: 'Client key secret' }),
    ).toHaveValue('KAFKA_CLIENT_KEY');
  });

  it('edits one field while retaining the saved TLS/SASL/source contract', async () => {
    const changed = jest.fn();
    renderWithMantine(<Harness onChange={changed} />);
    const user = userEvent.setup();
    await user.click(screen.getByRole('combobox', { name: 'Message format' }));
    await user.click(
      await screen.findByRole('option', { name: 'OTLP JSON', hidden: true }),
    );
    expect(changed).toHaveBeenLastCalledWith({
      ...original,
      encoding: 'otlp_json',
    });
  });

  it('clears only TLS when disabled and uses system trust when enabled again', async () => {
    const changed = jest.fn();
    renderWithMantine(<Harness onChange={changed} />);
    const user = userEvent.setup();
    await user.click(screen.getByLabelText('Use TLS'));
    expect(changed).toHaveBeenLastCalledWith({ ...original, tls: undefined });
    expect(
      screen.queryByRole('combobox', { name: 'Client key secret' }),
    ).not.toBeInTheDocument();
    await user.click(screen.getByLabelText('Use TLS'));
    expect(changed).toHaveBeenLastCalledWith({ ...original, tls: {} });
    expect(
      screen.getByRole('combobox', { name: 'Broker CA secret' }),
    ).toHaveValue('');
    expect(
      screen.getByLabelText('Present a client certificate'),
    ).not.toBeChecked();
  });
});
