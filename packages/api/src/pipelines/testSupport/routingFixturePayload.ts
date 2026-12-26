/** Where the sender puts service.instance.id; 'none' leaves it out. */
export type RoutingSourceLocation = 'record' | 'resource' | 'none';

const otlpAttributes = (attributes: Record<string, string>) =>
  Object.entries(attributes).map(([key, stringValue]) => ({
    key,
    value: { stringValue },
  }));

export const routingFixturePayload = (
  body: string,
  attributes: Record<string, string>,
  sourceLocation: RoutingSourceLocation,
  eventTimeUnixNano = `${Date.now()}000000`,
) => ({
  resourceLogs: [
    {
      resource: {
        attributes: otlpAttributes(
          sourceLocation === 'resource'
            ? {
                'service.instance.id': 'sdk-resource-instance',
                'service.name': 'sdk-fixture',
                'clicksec.pipeline_id': 'forged-pipeline',
                'clicksec.team_id': 'forged-team',
                'clicksec.replay_command_id': 'forged-command',
              }
            : {},
        ),
      },
      scopeLogs: [
        {
          scope: { name: 'routing-fixture' },
          logRecords: [
            {
              timeUnixNano: eventTimeUnixNano,
              body: { stringValue: body },
              attributes: otlpAttributes({
                ...(sourceLocation === 'record'
                  ? { 'service.instance.id': 'routing-fixture-source' }
                  : {}),
                ...attributes,
              }),
            },
          ],
        },
      ],
    },
  ],
});
