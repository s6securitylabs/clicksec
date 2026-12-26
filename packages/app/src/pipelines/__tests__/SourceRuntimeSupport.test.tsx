import { screen, within } from '@testing-library/react';

import PipelineSourcesPanel from '@/pipelines/authoring/PipelineSourcesPanel';
import type { PipelineSource } from '@/pipelines/types';

const renderSources = (sources: PipelineSource[]) =>
  renderWithMantine(
    <PipelineSourcesPanel
      sources={sources}
      secrets={[]}
      applyEdit={jest.fn()}
    />,
  );

const sourceRow = (name: string) =>
  within(screen.getByRole('list', { name: 'Pipeline sources' }))
    .getAllByRole('listitem')
    .find(item => within(item).queryByDisplayValue(name) != null)!;

describe('source runtime support', () => {
  it('marks a source a managed pipeline has proven end to end', () => {
    renderSources([
      {
        name: 'syslog-in',
        kind: 'syslog',
        protocol: 'tcp',
        format: 'rfc5424',
        listenPort: 5514,
      },
    ]);
    const status = within(sourceRow('syslog-in')).getByRole('status', {
      name: 'Runtime support',
    });
    expect(status).toHaveTextContent('Runtime proven');
    expect(status).toHaveTextContent(/TCP RFC 5424/);
  });

  it('warns that a source whose configuration only loads is not runtime-tested', () => {
    renderSources([
      {
        name: 'file-in',
        kind: 'kafka',
        brokers: ['broker:9092'],
        topic: 'logs',
      },
    ]);
    const status = within(sourceRow('file-in')).getByRole('status', {
      name: 'Runtime support',
    });
    expect(status).toHaveTextContent('Not runtime-tested');
    expect(status).toHaveTextContent(
      /no managed pipeline has consumed a topic/,
    );
  });

  it('records the actual UDP RFC3164 runtime proof', () => {
    renderSources([
      {
        name: 'syslog-udp',
        kind: 'syslog',
        protocol: 'udp',
        format: 'rfc3164',
        listenPort: 5515,
      },
    ]);
    expect(
      within(sourceRow('syslog-udp')).getByRole('status', {
        name: 'Runtime support',
      }),
    ).toHaveTextContent('Runtime proven');
  });

  it('says a Windows-only source is not supported and keeps its prerequisite', () => {
    renderSources([
      { name: 'winevent-in', kind: 'windowseventlog', channel: 'Security' },
    ]);
    const status = within(sourceRow('winevent-in')).getByRole('status', {
      name: 'Runtime support',
    });
    expect(status).toHaveTextContent('Not supported on ClickSec agents');
    expect(status).toHaveTextContent(
      /Runtime-functional only on Windows agents/,
    );
  });
});
