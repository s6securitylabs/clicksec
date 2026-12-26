import type { PipelineDestination } from '@/pipelines/destinations';
import {
  assertConfigHasNoLakeFirehose,
  assertNoNewLakeFirehose,
} from '@/pipelines/lakeFirehoseAvailability';

const lake: PipelineDestination = {
  destinationId: '70000000-0000-4000-8000-000000000011',
  name: 'archive',
  kind: 'lake-firehose',
  enabled: true,
  signals: ['logs'],
  brokers: ['tls://kafka.example.test:9093'],
};
const file: PipelineDestination = {
  destinationId: '70000000-0000-4000-8000-000000000012',
  name: 'file',
  kind: 'file',
  enabled: true,
  signals: ['logs'],
  format: 'json',
};
const saved = (enabled: boolean, ...destinations: PipelineDestination[]) => ({
  enabled,
  destinations,
});
const off = { ...lake, enabled: false };

describe('saving a lake-firehose destination', () => {
  it.each([
    ['in a new pipeline', null, saved(true, lake)],
    ['in a new pipeline that is off', null, saved(false, lake)],
    ['added to a stored pipeline', saved(true, file), saved(true, file, off)],
    ['by turning the destination on', saved(true, off), saved(true, lake)],
    ['by turning the pipeline on', saved(false, lake), saved(true, lake)],
  ])('is refused %s', (_name, before, after) => {
    expect(() => assertNoNewLakeFirehose(before, after)).toThrow(
      'lake-firehose destination is not available',
    );
  });

  it.each([
    ['an ordinary new pipeline', null, saved(true, file)],
    [
      'other edits to a stored one',
      saved(true, lake),
      saved(true, { ...lake, name: 'renamed' }),
    ],
    ['turning the destination off', saved(true, lake), saved(true, off)],
    ['turning the pipeline off', saved(true, lake), saved(false, lake)],
    ['removing it', saved(true, lake, file), saved(true, file)],
  ])('allows %s', (_name, before, after) => {
    expect(() => assertNoNewLakeFirehose(before, after)).not.toThrow();
  });
});

describe('sending a config', () => {
  it('is refused when the config contains the archive connector', () => {
    expect(() =>
      assertConfigHasNoLakeFirehose({
        connectors: { 'clicksec_archive/edge-a-b': {} },
      }),
    ).toThrow('lake-firehose destination, which is not available');
  });

  it('is allowed for other connectors, or none', () => {
    expect(() => assertConfigHasNoLakeFirehose({})).not.toThrow();
    expect(() =>
      assertConfigHasNoLakeFirehose({
        connectors: { 'clicksec_lifecycle/x': {} },
      }),
    ).not.toThrow();
  });
});
