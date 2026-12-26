import { z } from 'zod';

const attributes = [
  { key: 'service.instance.id', value: { stringValue: 'source-a' } },
  { key: 'clicksec.team_id', value: { stringValue: 'caller-team' } },
  {
    key: 'clicksec.replay_command_id',
    value: { stringValue: 'caller-command' },
  },
  {
    key: 'clicksec.replay_command_id',
    value: { stringValue: 'repeated-caller-command' },
  },
  { key: 'user.note', value: { stringValue: 'preserved' } },
];
const traceAttributes = [
  ...attributes,
  { key: 'clicksec.event_id', value: { stringValue: 'caller-event' } },
  {
    key: 'clicksec.event_id',
    value: { stringValue: 'repeated-caller-event' },
  },
  {
    key: 'clicksec.event_id_version',
    value: { stringValue: 'caller-version' },
  },
  {
    key: 'clicksec.team_id',
    value: { stringValue: 'repeated-caller-team' },
  },
];

export const metadataPayloads = {
  logs: {
    resourceLogs: [
      {
        scopeLogs: [
          {
            logRecords: [
              {
                timeUnixNano: '1700000000000000000',
                observedTimeUnixNano: '1700000000000000001',
                body: { stringValue: 'ingress log' },
                attributes,
              },
            ],
          },
        ],
      },
    ],
  },
  traces: {
    resourceSpans: [
      {
        scopeSpans: [
          {
            spans: [
              {
                traceId: '00112233445566778899aabbccddeeff',
                spanId: '0011223344556677',
                name: 'ingress span',
                startTimeUnixNano: '1700000000000000000',
                endTimeUnixNano: '1700000000000000001',
                attributes: traceAttributes,
              },
            ],
          },
        ],
      },
    ],
  },
  metrics: {
    resourceMetrics: [
      {
        scopeMetrics: [
          {
            metrics: [
              {
                name: 'ingress.metric',
                gauge: {
                  dataPoints: [
                    {
                      timeUnixNano: '1700000000000000000',
                      asInt: '7',
                      attributes,
                    },
                  ],
                },
              },
            ],
          },
        ],
      },
    ],
  },
};

const traceCapture = z.object({
  resourceSpans: z.array(
    z.object({
      scopeSpans: z.array(
        z.object({
          spans: z.array(
            z.object({
              attributes: z.array(
                z.object({
                  key: z.string(),
                  value: z.object({ stringValue: z.string() }),
                }),
              ),
            }),
          ),
        }),
      ),
    }),
  ),
});

export const traceTransportEventId = (body: string) => {
  const span = traceCapture.parse(JSON.parse(body)).resourceSpans[0]
    ?.scopeSpans[0]?.spans[0];
  const id = span?.attributes.find(
    attribute => attribute.key === 'clicksec.event_id',
  )?.value.stringValue;
  if (!id || !/^[a-f0-9]{64}$/u.test(id)) {
    throw new Error('Managed trace capture has no transport event ID');
  }
  return id;
};
