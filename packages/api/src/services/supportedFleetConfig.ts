import { z } from 'zod';

import { singleNodeCollectionEnabled } from '@/services/singleNodeCollection';
import { BaseError, StatusCode } from '@/utils/errors';

// Keep this installation capability smaller than the general fleet API.
// The Collector validates the bounded log-level string and reports failures.
export const SupportedFleetContentSchema = z.union([
  z.object({}).strict(),
  z
    .object({
      service: z
        .object({
          telemetry: z
            .object({
              logs: z.object({ level: z.string().min(1).max(32) }).strict(),
            })
            .strict(),
        })
        .strict(),
    })
    .strict(),
]);

export const SupportedFleetSelectorSchema = z
  .object({
    role: z.literal('edge'),
    labels: z
      .object({ 'compose-service': z.string().trim().min(1).max(512) })
      .catchall(z.string().max(512)),
  })
  .strict();

export const supportedFleetConfigEnabled = () =>
  singleNodeCollectionEnabled() &&
  process.env.CLICKSEC_FLEET_CONFIG_ENABLED === 'true';

// Check resolved historical snapshots too, including rollback destinations.
export function assertSupportedFleetContent(content: unknown): void {
  if (
    supportedFleetConfigEnabled() &&
    !SupportedFleetContentSchema.safeParse(content).success
  ) {
    throw new BaseError(
      'SupportedFleetConfigScope',
      StatusCode.BAD_REQUEST,
      true,
      'This installation supports only edge Collector log-level configuration changes.',
    );
  }
}
