import { z } from 'zod';

import { readPublishedArchiveUsage } from '@/governance/archiveUsage';
import { readDestinationUsage } from '@/governance/deliveryUsage';
import { readManagedHotUsage } from '@/governance/hotUsage';
import { withinInspectionDeadline } from '@/governance/inspectionDeadline';
import { estimateStorageCost, unitPrice } from '@/governance/usageAccounting';
import StoragePolicy from '@/models/storagePolicy';
import {
  getCounter,
  setBusinessContext,
  withSpan,
} from '@/utils/instrumentation';

export const usagePrices = z
  .object({
    currency: z
      .string()
      .regex(/^[A-Z]{3}$/)
      .optional(),
    hotGiBMonth: unitPrice.optional(),
    archiveGiBMonth: unitPrice.optional(),
    deliveredMillionUnits: unitPrice.optional(),
  })
  .strict()
  .refine(
    value =>
      value.currency != null ||
      [
        value.hotGiBMonth,
        value.archiveGiBMonth,
        value.deliveredMillionUnits,
      ].every(price => price == null),
    'Choose a currency for the supplied prices',
  );
const reads = getCounter('hyperdx.governance.usage_observations', {
  description: 'Measured usage components by bounded availability.',
});

export async function readTeamUsage(
  actor: { teamId: string; actorId: string },
  rawPrices: z.infer<typeof usagePrices>,
) {
  const prices = usagePrices.parse(rawPrices);
  setBusinessContext({ teamId: actor.teamId, userId: actor.actorId });
  return withSpan('governance.usage', async span => {
    const policy = await StoragePolicy.findOne({ teamId: actor.teamId });
    const busy = policy?.mutation != null;
    const unavailable = {
      status: 'unavailable',
      reason: busy ? 'storage-in-flight' : 'unavailable',
    } as const;
    const deadline = Date.now() + 45_000;
    const refused = () =>
      Promise.reject(new Error('Storage observation is in flight'));
    const [hotResult, archiveResult, deliveryResult] = await Promise.allSettled(
      [
        busy
          ? refused()
          : withinInspectionDeadline(deadline, () =>
              readManagedHotUsage(actor.teamId),
            ),
        busy
          ? refused()
          : withinInspectionDeadline(deadline, () =>
              readPublishedArchiveUsage(actor.teamId),
            ),
        withinInspectionDeadline(deadline, () =>
          readDestinationUsage(actor.teamId, prices.deliveredMillionUnits),
        ),
      ],
    );
    const hot =
      hotResult.status === 'fulfilled'
        ? { status: 'available' as const, ...hotResult.value }
        : unavailable;
    const archive =
      archiveResult.status === 'fulfilled'
        ? { status: 'available' as const, ...archiveResult.value }
        : unavailable;
    const delivery =
      deliveryResult.status === 'fulfilled'
        ? { status: 'available' as const, ...deliveryResult.value }
        : { status: 'unavailable' as const, reason: 'unavailable' as const };
    for (const [part, observation] of [
      ['hot', hot],
      ['archive', archive],
      ['delivery', delivery],
    ] as const) {
      reads.add(1, { part, status: observation.status });
      span.setAttribute(`governance.usage.${part}.status`, observation.status);
    }
    return {
      version: 'clicksec.usage.v1' as const,
      observedAt: new Date().toISOString(),
      hot,
      archive,
      delivery,
      prices,
      estimates: {
        currency: prices.currency ?? null,
        hot:
          hot.status === 'available'
            ? estimateStorageCost(hot.compressedBytes, prices.hotGiBMonth)
            : null,
        archive:
          archive.status === 'available'
            ? estimateStorageCost(archive.bytes, prices.archiveGiBMonth)
            : null,
        complete: false,
        assumptions: [
          'Current active data bytes remain constant for 30 days; one GiB is 1,073,741,824 bytes.',
          'Native archive bytes cover published original versions only; replacements, unpublished objects and catalog storage are excluded.',
          'Inactive parts, metadata, replication, compute and request charges are excluded.',
          'Destination volumes cover the stated five-minute sample window, are advisory and include retries; no monthly traffic projection is made.',
          'Amounts are rounded down by less than one millionth of the selected currency.',
        ],
      },
    };
  });
}
