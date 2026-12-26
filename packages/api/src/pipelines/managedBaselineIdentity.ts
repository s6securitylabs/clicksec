import type {
  CollectorConfig,
  CollectorTeam,
  CollectorWriter,
} from '@/pipelines/baseline';
import {
  eventIdentityProcessorConfig,
  eventIdentityProcessorId,
} from '@/pipelines/eventIdentity';

/** The domain belongs to the verified writer binding. No caller supplies an
 * identity or script; legacy unmanaged bootstrap processor lists remain free. */
export function stampManagedBaseline(
  config: CollectorConfig,
  writer: CollectorWriter,
  team: CollectorTeam | null,
): void {
  if (team?.id != null && team.id !== writer.teamId)
    throw new Error('Managed baseline team mismatch');
  const domain = `clicksec-baseline-${writer.teamId}`;
  config.processors ??= {};
  for (const signal of ['logs', 'traces', 'metrics'] as const) {
    const id = eventIdentityProcessorId(domain, signal);
    Reflect.set(
      config.processors,
      id,
      eventIdentityProcessorConfig(writer.teamId, domain, signal, 'baseline'),
    );
    if (signal === 'logs') {
      // Maintained normalization removes forged caller ownership first.
      // The trusted stamp follows it, then remains stable during batching.
      config.service.pipelines['logs/out-default'].processors = [
        'memory_limiter',
        'transform',
        id,
        'batch',
      ];
      if (writer.coreLogIdentity === 'clicksec.core-log-id.v1') {
        const core = `clicksec_core_log_identity/${domain}`;
        Reflect.set(config.processors, core, {
          team_id: writer.teamId,
          pipeline_id: domain,
          source_name: 'baseline',
        });
        config.service.pipelines['logs/out-default'].processors = [
          'memory_limiter',
          'transform',
          core,
          'batch',
        ];
      }
      config.service.pipelines['logs/out-rrweb'].processors = [
        'memory_limiter',
        id,
        'batch',
      ];
    } else {
      const pipeline =
        signal === 'metrics'
          ? config.service.pipelines.metrics
          : config.service.pipelines.traces;
      pipeline.processors = ['memory_limiter', id, 'batch'];
    }
  }
}
