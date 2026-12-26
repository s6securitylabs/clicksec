import {
  getManagedProvisioningConfig,
  isManagedProvisioningConfigured,
  type ManagedProvisioningConfig,
  managedProvisioningDefaultLimits,
} from '@/services/provisioning/managedProvisioningConfig';

export type ManagedProxyQueryLimits = Pick<
  ManagedProvisioningConfig['limits'],
  | 'maxExecutionSeconds'
  | 'maxMemoryBytes'
  | 'maxThreads'
  | 'maxConcurrentQueries'
>;

export async function getManagedProxyQueryLimits(): Promise<ManagedProxyQueryLimits> {
  return isManagedProvisioningConfigured()
    ? (await getManagedProvisioningConfig()).limits
    : managedProvisioningDefaultLimits;
}

/** Bound formatting settings from maintained browser clients to the private
 * reader's ceilings. Preserve a caller's stricter bound; zero means unlimited
 * in ClickHouse and must never replace the server ceiling.
 */
export function boundManagedProxyQueryParams(
  params: URLSearchParams,
  limits: ManagedProxyQueryLimits,
): void {
  const ceilings = {
    max_execution_time: limits.maxExecutionSeconds,
    max_memory_usage: limits.maxMemoryBytes,
    max_threads: limits.maxThreads,
    max_result_rows: 100_000,
  };
  for (const [setting, ceiling] of Object.entries(ceilings)) {
    let bound = ceiling;
    for (const [key, raw] of [...params.entries()]) {
      if (key.toLowerCase() !== setting) continue;
      const value = Number(raw);
      if (raw.trim() && Number.isFinite(value) && value >= 1)
        bound = Math.min(bound, Math.floor(value));
      params.delete(key);
    }
    params.set(setting, String(bound));
  }
}
