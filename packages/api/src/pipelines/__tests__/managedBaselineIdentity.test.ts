import { buildBaseline } from '@/pipelines/baseline';
import {
  eventIdentityProcessorConfig,
  eventIdentityProcessorId,
} from '@/pipelines/eventIdentity';

const teamId = '507f1f77bcf86cd799439011';
const writer = {
  teamId,
  database: 'owned_team',
  endpoint: 'tcp://localhost:9000',
  username: 'writer',
  password: 'private-writer-password',
};
const flags = {
  isAllInOneImage: false,
  isLocalAppMode: false,
  isDev: false,
  ingestionApiKey: '',
  isPromqlEnabled: false,
  enableDatadogReceiver: false,
};

it('stamps reserved managed baseline identities after maintained normalization and before batching', () => {
  const baseline = buildBaseline({
    team: {
      id: teamId,
      apiKey: 'owned-key',
      collectorAuthenticationEnforced: true,
    },
    flags,
    writer,
  });
  const domain = `clicksec-baseline-${teamId}`;
  const log = eventIdentityProcessorId(domain, 'logs');
  const trace = eventIdentityProcessorId(domain, 'traces');
  const metric = eventIdentityProcessorId(domain, 'metrics');
  expect(baseline.service.pipelines['logs/out-default'].processors).toEqual([
    'memory_limiter',
    'transform',
    log,
    'batch',
  ]);
  expect(baseline.service.pipelines['logs/out-rrweb'].processors).toEqual([
    'memory_limiter',
    log,
    'batch',
  ]);
  expect(baseline.service.pipelines.traces.processors).toEqual([
    'memory_limiter',
    trace,
    'batch',
  ]);
  expect(baseline.service.pipelines.metrics.processors).toEqual([
    'memory_limiter',
    metric,
    'batch',
  ]);
  expect(Reflect.get(baseline.processors!, log)).toEqual(
    eventIdentityProcessorConfig(teamId, domain, 'logs', 'baseline'),
  );
});

it('preserves the inherited unmanaged bootstrap processor lists', () => {
  const baseline = buildBaseline({ team: null, flags });
  // Old logs have a path of their own. No other pipeline gets a processor.
  expect(Object.keys(baseline.processors ?? {})).toEqual(['transform/log-age']);
  const { 'logs/out-old': _oldLogs, ...others } = baseline.service.pipelines;
  for (const pipeline of Object.values(others))
    expect(pipeline.processors).toBeUndefined();
});

it('refuses to stamp a different team than the trusted managed writer', () => {
  expect(() =>
    buildBaseline({
      team: {
        id: '507f1f77bcf86cd799439012',
        apiKey: 'other-team-key',
        collectorAuthenticationEnforced: true,
      },
      flags,
      writer,
    }),
  ).toThrow('team mismatch');
});

it('uses complete core log identities only for the verified core writer, preserving other signals', () => {
  const baseline = buildBaseline({
    team: {
      id: teamId,
      apiKey: 'owned-key',
      collectorAuthenticationEnforced: true,
    },
    flags,
    writer: {
      ...writer,
      coreLogIdentity: 'clicksec.core-log-id.v1',
    } as typeof writer,
  });
  const domain = `clicksec-baseline-${teamId}`;
  const core = `clicksec_core_log_identity/${domain}`;
  expect(baseline.service.pipelines['logs/out-default'].processors).toEqual([
    'memory_limiter',
    'transform',
    core,
    'batch',
  ]);
  expect(Reflect.get(baseline.processors!, core)).toEqual({
    team_id: teamId,
    pipeline_id: domain,
    source_name: 'baseline',
  });
  expect(baseline.service.pipelines['logs/out-rrweb'].processors).toEqual([
    'memory_limiter',
    eventIdentityProcessorId(domain, 'logs'),
    'batch',
  ]);
  expect(baseline.service.pipelines.traces.processors).toEqual([
    'memory_limiter',
    eventIdentityProcessorId(domain, 'traces'),
    'batch',
  ]);
  expect(baseline.service.pipelines.metrics.processors).toEqual([
    'memory_limiter',
    eventIdentityProcessorId(domain, 'metrics'),
    'batch',
  ]);
});
