import { PipelinePreviewError } from '@/pipelines/errors';
import {
  collectorExitRecord,
  previewFailureRecord,
} from '@/pipelines/previewProcess';

describe('collectorExitRecord', () => {
  it('distinguishes a kill after the graceful-stop window from a crash', () => {
    expect(
      collectorExitRecord('shutdown', {
        code: null,
        signal: 'SIGKILL',
        text: 'anything',
      }),
    ).toEqual({
      event: 'clicksec.preview.collector_exit',
      phase: 'shutdown',
      code: null,
      signal: 'SIGKILL',
    });
    expect(
      collectorExitRecord('running', { code: 1, signal: null, text: '' }),
    ).toEqual({
      event: 'clicksec.preview.collector_exit',
      phase: 'running',
      code: 1,
      signal: null,
    });
  });

  it('covers the pre-flight version check, which has its own 2 s limit', () => {
    expect(
      collectorExitRecord('version', {
        code: null,
        signal: 'SIGTERM',
        text: '',
      }),
    ).toEqual({
      event: 'clicksec.preview.collector_exit',
      phase: 'version',
      code: null,
      signal: 'SIGTERM',
    });
  });

  it('never carries Collector output, which can echo config or fixture data', () => {
    const record = collectorExitRecord('shutdown', {
      code: 2,
      signal: null,
      text: 'Error: invalid configuration: SECRET_VALUE fixture-body',
    });
    expect(JSON.stringify(record)).not.toContain('SECRET_VALUE');
    expect(JSON.stringify(record)).not.toContain('fixture-body');
    expect(Object.keys(record).sort()).toEqual([
      'code',
      'event',
      'phase',
      'signal',
    ]);
  });
});

describe('previewFailureRecord', () => {
  it('names the stage and the errno of an unclassified failure', () => {
    const error = Object.assign(new Error('spawn EAGAIN /opt/secret-path'), {
      code: 'EAGAIN',
      syscall: 'spawn /opt/clicksec/bin/otelcol-hyperdx',
    });
    expect(previewFailureRecord('version', error)).toEqual({
      event: 'clicksec.preview.job_failed',
      stage: 'version',
      code: null,
      errno: 'EAGAIN',
      syscall: 'spawn',
    });
  });

  it('carries the preview code of a classified failure', () => {
    expect(
      previewFailureRecord(
        'ingress',
        new PipelinePreviewError(
          'collector_start_failed',
          'Preview Collector did not become ready',
        ),
      ),
    ).toEqual({
      event: 'clicksec.preview.job_failed',
      stage: 'ingress',
      code: 'collector_start_failed',
      errno: null,
      syscall: null,
    });
  });

  it('keeps the errno a spawn failure was wrapped with', () => {
    const cause = Object.assign(new Error('x'), {
      code: 'ENOMEM',
      syscall: 'spawn',
    });
    const wrapped = new PipelinePreviewError(
      'collector_failed',
      'Preview Collector process failed',
    );
    Object.defineProperty(wrapped, 'cause', { value: cause });
    expect(previewFailureRecord('collector', wrapped)).toMatchObject({
      code: 'collector_failed',
      errno: 'ENOMEM',
      syscall: 'spawn',
    });
  });

  it('never carries messages, paths or non-errno codes', () => {
    const error = Object.assign(new Error('SECRET_VALUE fixture-body'), {
      code: 'not an errno; SECRET_VALUE',
      syscall: 'open /run/secrets/SECRET_VALUE',
    });
    const record = previewFailureRecord('workspace', error);
    expect(JSON.stringify(record)).not.toContain('SECRET_VALUE');
    expect(JSON.stringify(record)).not.toContain('fixture-body');
    expect(record).toMatchObject({ errno: null, syscall: 'open' });
    expect(previewFailureRecord('workspace', 'a string')).toMatchObject({
      code: null,
      errno: null,
      syscall: null,
    });
  });
});
