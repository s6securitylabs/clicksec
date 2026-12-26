import { defaultPipelineDefinition } from '@/pipelines/types';

it('starts an edge draft with the existing managed gateway route for its OTLP logs', () => {
  const value = defaultPipelineDefinition();
  expect(value.enabled).toBe(false);
  expect(value.target).toEqual({ role: 'edge' });
  expect(value.sources).toEqual([{ name: 'otlp-in', kind: 'otlp' }]);
  expect(value.destinations).toEqual([
    { name: 'primary', kind: 'gateway-forward' },
  ]);
  expect(value.routes).toEqual([{ from: 'otlp-in', to: 'primary' }]);
});
