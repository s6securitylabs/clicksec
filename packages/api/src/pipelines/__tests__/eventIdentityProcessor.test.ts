import { eventIdentityProcessorConfig } from '@/pipelines/eventIdentity';

const TEAM = '507f1f77bcf86cd799439011';

const statementsOf = (
  signal: 'logs' | 'metrics' | 'traces',
): { errorMode: unknown; statements: string[] } => {
  const config = eventIdentityProcessorConfig(TEAM, 'p1', signal);
  // transformprocessor v0.167.0 accepts only these keys; any other key fails
  // config unmarshal and the Collector refuses the whole configuration.
  const key =
    signal === 'logs'
      ? 'log_statements'
      : signal === 'traces'
        ? 'trace_statements'
        : 'metric_statements';
  const groups: unknown = Reflect.get(config, key);
  const statements: unknown = Array.isArray(groups)
    ? Reflect.get(Object(groups[0]), 'statements')
    : undefined;
  if (
    !Array.isArray(statements) ||
    !statements.every(statement => typeof statement === 'string')
  ) {
    throw new Error('Expected string event identity statements');
  }
  return { errorMode: config.error_mode, statements };
};

const framedPresent = (value: string) =>
  `Concat([String(Len(String(${value}))), ":", String(${value})], "")`;

describe('managed ingress reserves application replay metadata', () => {
  it.each(['logs', 'traces', 'metrics'] as const)(
    'removes reserved tenant and identity keys from %s resources and scopes before stamping',
    signal => {
      const statements = statementsOf(signal).statements;
      const stamp = statements.findIndex(statement =>
        statement.includes('attributes["clicksec.team_id"]'),
      );
      expect(stamp).toBeGreaterThan(1);
      for (const context of ['resource', 'scope']) {
        const scrub = statements.indexOf(
          `delete_matching_keys(${context}.attributes, "^clicksec[.](event_id|event_id_version|replay_command_id|team_id|pipeline_id|source_name)$")`,
        );
        expect(scrub).toBeGreaterThanOrEqual(0);
        expect(scrub).toBeLessThan(stamp);
      }
    },
  );

  it.each([
    ['logs', 'log'],
    ['traces', 'span'],
    ['metrics', 'datapoint'],
  ] as const)('removes caller replay markers from %s', (signal, context) => {
    expect(statementsOf(signal).statements).toContain(
      `delete_matching_keys(${context}.attributes, "^clicksec[.]replay_command_id$")`,
    );
  });

  it('removes every caller-controlled ClickSec span attribute before hashing transport identity', () => {
    const { statements } = statementsOf('traces');
    const digest = statements.findIndex(statement =>
      statement.includes('SHA256('),
    );
    expect(digest).toBeGreaterThan(0);
    for (const statement of [
      'delete_matching_keys(span.attributes, "^clicksec[.](event_id|event_id_version|team_id|pipeline_id|source_name)$")',
      'delete_matching_keys(span.attributes, "^clicksec[.]replay_command_id$")',
    ]) {
      const sanitation = statements.indexOf(statement);
      expect(sanitation).toBeGreaterThanOrEqual(0);
      expect(sanitation).toBeLessThan(digest);
    }
  });
});

describe('event identity stamping on records with absent fields', () => {
  // Regression: `Len(String(nil))` fails the whole processor, and with
  // error_mode propagate the receiver drops the batch. Every managed pipeline
  // record without service.instance.id (syslog, filelog, journald, webhook,
  // Kafka) or without a body was silently lost at the edge.
  it.each(['logs', 'traces'] as const)(
    'never passes a possibly absent %s field straight to Len',
    signal => {
      const { statements } = statementsOf(signal);
      const target =
        signal === 'logs' ? 'log' : signal === 'traces' ? 'span' : 'datapoint';
      const digest = statements.find(statement =>
        statement.includes('SHA256('),
      );
      expect(digest).toBeDefined();
      expect(digest).not.toContain(
        `Len(String(${target}.attributes["service.instance.id"]))`,
      );
      if (signal === 'logs') {
        expect(digest).not.toContain('Len(String(log.body))');
      }
    },
  );

  it('frames a present value exactly as before, so existing identities are unchanged', () => {
    const { statements } = statementsOf('logs');
    expect(statements).toContain(
      `set(log.cache["clicksec_id_5"], ${framedPresent(
        'log.attributes["service.instance.id"]',
      )}) where log.attributes["service.instance.id"] != nil`,
    );
    expect(statements).toContain(
      `set(log.cache["clicksec_id_11"], ${framedPresent('log.body')}) where log.body != nil`,
    );
  });

  it('frames an absent value distinctly from any present value, including empty', () => {
    const { statements } = statementsOf('logs');
    // A present value always frames as "<length>:<value>", so "-" (no digits,
    // no colon) cannot collide with it, and absent stays distinct from "".
    expect(statements).toContain(
      'set(log.cache["clicksec_id_5"], "-") where log.attributes["service.instance.id"] == nil',
    );
    expect(statements).toContain(
      'set(log.cache["clicksec_id_11"], "-") where log.body == nil',
    );
  });

  it('keeps stamping unconditional and fail-loud', () => {
    const { errorMode, statements } = statementsOf('logs');
    expect(errorMode).toBe('propagate');
    const stamping = statements.filter(statement =>
      statement.startsWith('set(log.attributes['),
    );
    expect(stamping).toHaveLength(4);
    for (const statement of stamping)
      expect(statement).not.toContain(' where ');
    // Guards run before the digest reads their slots.
    const digestIndex = statements.findIndex(statement =>
      statement.includes('SHA256('),
    );
    const lastGuard = statements.findLastIndex(statement =>
      statement.startsWith('set(log.cache['),
    );
    expect(lastGuard).toBeLessThan(digestIndex);
  });
});

describe('event identity processor keys the pinned Collector accepts', () => {
  // Regression (2026-09-25, live edge): `span_statements` and
  // `datapoint_statements` are not transformprocessor keys, so every managed
  // pipeline carrying traces or metrics crashed the Collector on apply.
  it.each([
    ['logs', 'log_statements', 'log'],
    ['traces', 'trace_statements', 'span'],
    ['metrics', 'metric_statements', 'datapoint'],
  ] as const)('%s uses %s with the %s context', (signal, key, context) => {
    const config = eventIdentityProcessorConfig(TEAM, 'p1', signal);
    expect(Object.keys(config).sort()).toEqual(['error_mode', key].sort());
    const groups: unknown = Reflect.get(config, key);
    expect(groups).toEqual([expect.objectContaining({ context })]);
  });

  it('frames span times from fields spans actually have', () => {
    const digest = statementsOf('traces').statements.find(statement =>
      statement.includes('SHA256('),
    );
    expect(digest).toContain('span.start_time_unix_nano');
    expect(digest).toContain('span.end_time_unix_nano');
    expect(digest).not.toMatch(/span\.time_unix_nano/);
  });
});

describe('metric data points keep their series identity', () => {
  // HyperDX partitions cumulative sums into series by
  // cityHash64(ScopeAttributes, ResourceAttributes, Attributes)
  // (common-utils renderChartConfig). A per-point event id in Attributes
  // would make every point its own series and break rate calculation, and
  // would fan unique series out to every downstream metrics destination.
  it('stamps tenant attribution only, never a per-point identity', () => {
    const { errorMode, statements } = statementsOf('metrics');
    expect(errorMode).toBe('propagate');
    expect(statements).toEqual([
      'delete_matching_keys(resource.attributes, "^clicksec[.](event_id|event_id_version|replay_command_id|team_id|pipeline_id|source_name)$")',
      'delete_matching_keys(scope.attributes, "^clicksec[.](event_id|event_id_version|replay_command_id|team_id|pipeline_id|source_name)$")',
      'delete_matching_keys(datapoint.attributes, "^clicksec[.](event_id|event_id_version|source_name)$")',
      `set(datapoint.attributes["clicksec.team_id"], "${TEAM}")`,
      `set(datapoint.attributes["clicksec.pipeline_id"], "p1")`,
      'delete_matching_keys(datapoint.attributes, "^clicksec[.]replay_command_id$")',
    ]);
  });

  it('removes caller-supplied event identity fields without adding a per-point identity', () => {
    const statements = statementsOf('metrics').statements;
    const scrub = statements.indexOf(
      'delete_matching_keys(datapoint.attributes, "^clicksec[.](event_id|event_id_version|source_name)$")',
    );
    const stamp = statements.indexOf(
      `set(datapoint.attributes["clicksec.team_id"], "${TEAM}")`,
    );
    expect(scrub).toBeGreaterThanOrEqual(0);
    expect(scrub).toBeLessThan(stamp);
  });
});
