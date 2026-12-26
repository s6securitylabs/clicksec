import type { PipelineFailureInventory } from '@/models/pipelineFailureInventory';
import type { FailureInventoryResponse } from '@/opamp/services/failureInventoryProtocol';
import { getCounter } from '@/utils/instrumentation';

const lateInventoryResponses = getCounter(
  'hyperdx.pipeline.failure_inventory_late_responses',
  {
    description:
      'Count of later failure inventory responses ignored after the first durable page.',
  },
);

// The first completed page is immutable. A restarted agent may reprocess an
// already completed request and return a newer snapshot; acknowledge that late
// transport reply without replacing the operator's original evidence.
export const reconcileCompletedFailureInventory = (
  page: PipelineFailureInventory,
  response: FailureInventoryResponse,
): FailureInventoryResponse => {
  if (page.throughSequence == null || page.capturedAtUnixNano == null)
    throw new Error('Completed failure inventory is missing its boundary');
  if (
    page.throughSequence === response.throughSequence &&
    page.capturedAtUnixNano === response.capturedAtUnixNano &&
    JSON.stringify(page.entries) === JSON.stringify(response.entries)
  )
    return response;
  if (BigInt(response.capturedAtUnixNano) <= BigInt(page.capturedAtUnixNano))
    throw new Error('Failure inventory conflicts with durable response');
  lateInventoryResponses.add(1);
  return {
    ...response,
    throughSequence: page.throughSequence,
    capturedAtUnixNano: page.capturedAtUnixNano,
    entries: page.entries,
  };
};
