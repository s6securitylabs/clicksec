import { createHash } from 'node:crypto';

export const EVENT_ID_VERSION = 'clicksec.event-id.v1';
export const TRANSPORT_ID_VERSION = 'clicksec.transport-id.v0';
export const EVENT_ID_ATTRIBUTE = 'clicksec.event_id';
export const EVENT_ID_VERSION_ATTRIBUTE = 'clicksec.event_id_version';

export type EventIdentitySignal = 'logs' | 'spans' | 'metric';
export type EventIdentityInput = {
  teamId: string;
  pipelineId: string;
  signal: EventIdentitySignal;
  sourceProtocol: string;
  sourceIdentity: string;
  fields: Record<string, unknown>;
};

const LOG_FIELD_ORDER = [
  'observedTimeUnixNano',
  'eventTimeUnixNano',
  'traceId',
  'spanId',
  'severityNumber',
  'body',
  'resource',
  'scope',
  'attributes',
] as const;
const SPAN_FIELD_ORDER = [
  'traceId',
  'spanId',
  'parentSpanId',
  'startTimeUnixNano',
  'endTimeUnixNano',
  'name',
  'kind',
  'resource',
  'scope',
  'attributes',
] as const;
const METRIC_FIELD_ORDER = [
  'metricName',
  'pointType',
  'startTimeUnixNano',
  'timeUnixNano',
  'labels',
  'value',
] as const;

const fieldOrder = (signal: EventIdentitySignal): readonly string[] => {
  switch (signal) {
    case 'logs':
      return LOG_FIELD_ORDER;
    case 'spans':
      return SPAN_FIELD_ORDER;
    case 'metric':
      return METRIC_FIELD_ORDER;
  }
};

const canonicalize = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value instanceof Uint8Array) {
    return { bytes: Buffer.from(value).toString('base64') };
  }
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, child]) => {
          if (child === undefined) {
            throw new Error('Nested identity fields cannot be undefined');
          }
          return [key, canonicalize(child)];
        }),
    );
  }
  if (typeof value === 'bigint') return { bigint: value.toString() };
  if (typeof value === 'number' && !Number.isFinite(value)) {
    throw new Error('Identity numbers must be finite');
  }
  return value;
};

const frame = (value: unknown): Buffer => {
  let type: number;
  let bytes: Buffer;
  if (value === undefined) {
    type = 0;
    bytes = Buffer.alloc(0);
  } else if (value === null) {
    type = 7;
    bytes = Buffer.alloc(0);
  } else if (typeof value === 'string') {
    type = 1;
    bytes = Buffer.from(value);
  } else if (value instanceof Uint8Array) {
    type = 2;
    bytes = Buffer.from(value);
  } else if (typeof value === 'number') {
    if (!Number.isFinite(value))
      throw new Error('Identity numbers must be finite');
    type = 3;
    bytes = Buffer.from(JSON.stringify(value));
  } else if (typeof value === 'bigint') {
    type = 4;
    bytes = Buffer.from(value.toString());
  } else if (typeof value === 'boolean') {
    type = 5;
    bytes = Buffer.from(value ? '1' : '0');
  } else {
    type = 6;
    bytes = Buffer.from(JSON.stringify(canonicalize(value)));
  }
  if (bytes.length > 0xffffffff) throw new Error('Identity field is too large');
  const length = Buffer.alloc(4);
  length.writeUInt32BE(bytes.length);
  return Buffer.concat([Buffer.from([type]), length, bytes]);
};

const requireDomain = (name: string, value: string) => {
  if (value.length === 0)
    throw new Error(`${name} is required for event identity`);
};

export const encodeEventIdentity = (input: EventIdentityInput): Buffer => {
  requireDomain('teamId', input.teamId);
  requireDomain('pipelineId', input.pipelineId);
  requireDomain('sourceProtocol', input.sourceProtocol);
  requireDomain('sourceIdentity', input.sourceIdentity);
  const order = fieldOrder(input.signal);
  return Buffer.concat([
    Buffer.from(`${EVENT_ID_VERSION}\0`),
    ...[
      input.teamId,
      input.pipelineId,
      input.signal,
      input.sourceProtocol,
      input.sourceIdentity,
    ].map(frame),
    ...order.map(field => frame(Reflect.get(input.fields, field))),
  ]);
};

export const calculateEventId = (input: EventIdentityInput): string =>
  createHash('sha256').update(encodeEventIdentity(input)).digest('hex');

export const resolveEventId = (
  input: EventIdentityInput,
  existing?: string,
): string => {
  if (existing == null) return calculateEventId(input);
  if (!/^[a-f0-9]{64}$/.test(existing)) {
    throw new Error('Existing event identity is invalid');
  }
  if (existing !== calculateEventId(input)) {
    throw new Error(
      'Existing event identity does not match its tenant and pipeline',
    );
  }
  return existing;
};

export const eventIdentityProcessorId = (
  pipelineId: string,
  signal: 'logs' | 'metrics' | 'traces',
) =>
  `transform/clicksec-event-id-pipe-${pipelineId}${
    signal === 'logs' ? '' : `-${signal}`
  }`;

const quote = (value: string) => JSON.stringify(value);
const framed = (value: string) =>
  `Concat([String(Len(String(${value}))), ":", String(${value})], "")`;

const statementsKey = (signal: 'logs' | 'metrics' | 'traces') => {
  switch (signal) {
    case 'logs':
      return 'log_statements';
    case 'traces':
      return 'trace_statements';
    case 'metrics':
      return 'metric_statements';
  }
};

const identityStatements = (
  teamId: string,
  pipelineId: string,
  signal: 'logs' | 'traces',
  sourceName?: string,
): string[] => {
  const target = signal === 'logs' ? 'log' : 'span';
  const values =
    signal === 'logs'
      ? [
          'log.time_unix_nano',
          'log.observed_time_unix_nano',
          'log.trace_id',
          'log.span_id',
          'log.severity_number',
          'log.body',
        ]
      : [
          'span.start_time_unix_nano',
          'span.end_time_unix_nano',
          'span.trace_id',
          'span.span_id',
          'span.name',
          'span.attributes',
        ];
  const inputs = [
    quote(TRANSPORT_ID_VERSION),
    quote(teamId),
    quote(sourceName == null ? pipelineId : `${pipelineId}/${sourceName}`),
    quote(signal),
    quote('otel'),
    `${target}.attributes["service.instance.id"]`,
    ...values,
  ];
  // `Len(String(nil))` fails the whole processor and, with error_mode
  // propagate, the receiver drops the batch. Inputs a record may lack are
  // therefore framed into cache slots first: a present value keeps exactly
  // the framing it always had (so existing identities are unchanged) and an
  // absent one frames as "-", which no "<length>:<value>" frame can equal.
  const nullable = new Set([
    `${target}.attributes["service.instance.id"]`,
    ...(signal === 'logs' ? ['log.body'] : []),
  ]);
  const slot = (index: number) => `${target}.cache["clicksec_id_${index}"]`;
  const guards = inputs.flatMap((value, index) =>
    nullable.has(value)
      ? [
          `set(${slot(index)}, ${framed(value)}) where ${value} != nil`,
          `set(${slot(index)}, "-") where ${value} == nil`,
        ]
      : [],
  );
  const frames = inputs.map((value, index) =>
    nullable.has(value) ? slot(index) : framed(value),
  );
  const digest = `SHA256(Concat([${frames.join(', ')}], "|"))`;
  const removeReplayMarker = `delete_matching_keys(${target}.attributes, "^clicksec[.]replay_command_id$")`;
  return [
    // Span identity hashes the attribute map. Remove reserved identity and
    // replay fields before reading it, including repeated keys.
    ...(signal === 'traces'
      ? [
          'delete_matching_keys(span.attributes, "^clicksec[.](event_id|event_id_version|team_id|pipeline_id|source_name)$")',
          removeReplayMarker,
        ]
      : []),
    ...guards,
    `set(${target}.attributes["${EVENT_ID_ATTRIBUTE}"], ${digest})`,
    `set(${target}.attributes["${EVENT_ID_VERSION_ATTRIBUTE}"], "${TRANSPORT_ID_VERSION}")`,
    `set(${target}.attributes["clicksec.team_id"], ${quote(teamId)})`,
    `set(${target}.attributes["clicksec.pipeline_id"], ${quote(pipelineId)})`,
    ...(sourceName == null
      ? []
      : [
          `set(${target}.attributes["clicksec.source_name"], ${quote(sourceName)})`,
        ]),
    ...(signal === 'logs' ? [removeReplayMarker] : []),
  ];
};

/** Stamp log/span identity and metric tenant attribution. Per-point metric IDs
 * would split series, so a series-safe identity remains a P4 C13/C18 decision. */
export const eventIdentityProcessorConfig = (
  teamId: string,
  pipelineId: string,
  signal: 'logs' | 'metrics' | 'traces',
  sourceName?: string,
): Record<string, unknown> => {
  requireDomain('teamId', teamId);
  requireDomain('pipelineId', pipelineId);
  const context =
    signal === 'logs' ? 'log' : signal === 'traces' ? 'span' : 'datapoint';
  // Caller-supplied outer attributes must not contradict the trusted record
  // attribution or influence a downstream reader's resource/scope filters.
  const sanitizeOuterIdentity = ['resource', 'scope'].map(
    level =>
      `delete_matching_keys(${level}.attributes, "^clicksec[.](event_id|event_id_version|replay_command_id|team_id|pipeline_id|source_name)$")`,
  );
  return {
    error_mode: 'propagate',
    [statementsKey(signal)]: [
      {
        context,
        statements:
          signal === 'metrics'
            ? [
                ...sanitizeOuterIdentity,
                'delete_matching_keys(datapoint.attributes, "^clicksec[.](event_id|event_id_version|source_name)$")',
                `set(datapoint.attributes["clicksec.team_id"], ${quote(teamId)})`,
                `set(datapoint.attributes["clicksec.pipeline_id"], ${quote(pipelineId)})`,
                ...(sourceName == null
                  ? []
                  : [
                      `set(datapoint.attributes["clicksec.source_name"], ${quote(sourceName)})`,
                    ]),
                'delete_matching_keys(datapoint.attributes, "^clicksec[.]replay_command_id$")',
              ]
            : [
                ...sanitizeOuterIdentity,
                `delete_matching_keys(${context}.attributes, "^clicksec[.]source_name$")`,
                ...identityStatements(teamId, pipelineId, signal, sourceName),
              ],
      },
    ],
  };
};
