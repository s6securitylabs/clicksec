import { describeEvent, getEntityValues } from '@/cases/eventText';

describe('describeEvent', () => {
  it.each([
    [{ Body: 'Denied', SeverityText: 'ERROR' }, 'Denied', 'Error', 'danger'],
    [{ Body: 'Odd', SeverityText: 'warning' }, 'Odd', 'Warning', 'warning'],
    [{ Body: 'Fine', SeverityText: 'info' }, 'Fine', 'Info', 'neutral'],
    [
      { SpanName: 'GET /', StatusCode: 'STATUS_CODE_ERROR' },
      'GET /',
      'Error',
      'danger',
    ],
  ])('reads %j', (event, message, label, tone) => {
    expect(describeEvent(event)).toEqual(
      expect.objectContaining({ message, level: { label, tone } }),
    );
  });

  it('names a metric with its value and gives it no level', () => {
    const text = describeEvent({ MetricName: 'cpu.load', Value: 0.5 });
    expect(text.message).toBe('cpu.load: 0.5');
    expect(text.level).toBeUndefined();
  });

  it('shows an event of an unknown shape as it is', () => {
    expect(describeEvent({ action: 'x' }).message).toBe('{"action":"x"}');
  });
});

it('finds entity values in columns and in attributes', () => {
  expect(
    getEntityValues({
      ServiceName: 'api',
      LogAttributes: { 'user.name': 'demo', 'source.ip': '' },
    }),
  ).toEqual([
    { field: 'ServiceName', value: 'api' },
    { field: 'LogAttributes', mapKey: 'user.name', value: 'demo' },
  ]);
});
