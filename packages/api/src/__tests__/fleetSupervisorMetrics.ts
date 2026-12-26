import { metrics } from '@opentelemetry/api';
import {
  AggregationTemporality,
  InMemoryMetricExporter,
  MeterProvider,
  PeriodicExportingMetricReader,
} from '@opentelemetry/sdk-metrics';

// Import before the API fixture so its actual counters bind to this local reader.
const reader = new PeriodicExportingMetricReader({
  exporter: new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE),
  exportIntervalMillis: 600_000,
});
const provider = new MeterProvider({ readers: [reader] });
if (
  process.env.CLICKSEC_SUPERVISOR_RUNTIME_IMAGE &&
  !metrics.setGlobalMeterProvider(provider)
)
  throw new Error('Runtime metrics provider is already configured');

export const healthProofRequestCount = async () => {
  const { resourceMetrics, errors } = await reader.collect();
  if (errors.length > 0) throw new Error('Runtime metric collection failed');
  let count = 0;
  for (const scope of resourceMetrics.scopeMetrics) {
    for (const metric of scope.metrics) {
      if (metric.descriptor.name !== 'hyperdx.opamp.health_proof_requests')
        continue;
      for (const point of metric.dataPoints) {
        if (typeof point.value !== 'number')
          throw new Error('Expected request counter');
        count += point.value;
      }
    }
  }
  return count;
};

export const stopRuntimeMetrics = async () => {
  await provider.shutdown();
  if (process.env.CLICKSEC_SUPERVISOR_RUNTIME_IMAGE) metrics.disable();
};
