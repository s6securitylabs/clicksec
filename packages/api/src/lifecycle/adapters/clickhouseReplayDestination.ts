import type { ReplayEvent } from '@/lifecycle/replayCoordinator';

export class ClickHouseReplayDestination {
  constructor(
    private readonly client: {
      insert(
        commandId: string,
        events: ReplayEvent[],
        receiptNonce: string,
      ): Promise<{ remoteIdentity: string }>;
      lookup(
        commandId: string,
        receiptNonce: string,
      ): Promise<{ remoteIdentity: string } | null>;
      exactReadIds(
        commandId: string,
        eventIds: string[],
        receiptNonce: string,
      ): Promise<string[]>;
    },
  ) {}

  async deliver(
    commandId: string,
    events: ReplayEvent[],
    receiptNonce: string,
  ) {
    const result = await this.client.insert(commandId, events, receiptNonce);
    return { status: 'found' as const, remoteIdentity: result.remoteIdentity };
  }

  async lookup(commandId: string, receiptNonce: string) {
    const result = await this.client.lookup(commandId, receiptNonce);
    return result == null
      ? ({ status: 'unknown' } as const)
      : ({ status: 'found', remoteIdentity: result.remoteIdentity } as const);
  }

  async reconcile(input: {
    commandId: string;
    eventIds: string[];
    receiptNonce: string;
  }) {
    const expected = [...new Set(input.eventIds)].sort();
    const observed = [
      ...new Set(
        await this.client.exactReadIds(
          input.commandId,
          expected,
          input.receiptNonce,
        ),
      ),
    ].sort();
    const matched =
      expected.length === observed.length &&
      expected.every((eventId, index) => eventId === observed.at(index));
    return matched
      ? {
          status: 'matched' as const,
          accepted: expected.length,
          rejected: 0,
        }
      : {
          status: 'partial' as const,
          accepted: observed.length,
          rejected: expected.length - observed.length,
        };
  }
}
