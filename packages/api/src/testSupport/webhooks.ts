import { WebhookService } from '@hyperdx/common-utils/dist/types';

import {
  listWebhooks,
  openWebhook,
  type WebhookInput,
} from '@/controllers/webhook';
import {
  type ChannelInput,
  createChannel,
  deleteChannel,
  updateChannel,
} from '@/storage/channels';
import { teamIdOf } from '@/storage/core';
import { ensureTestSecretStore } from '@/testSupport/secretStore';
import { maskUrl } from '@/utils/webhookMask';

type Team = Parameters<typeof openWebhook>[0];
type Input = Omit<WebhookInput, 'url' | 'service'> & {
  service: `${WebhookService}`;
  url?: string;
};

// Stored without the checks of the app, so that tests can use a receiver on
// this machine and records that older releases allowed.
const toChannelInput = (input: Input): ChannelInput => ({
  kind: input.service as WebhookService,
  name: input.name,
  description: input.description,
  summary: input.url ? maskUrl(input.url) : '',
  settings: {
    ...(input.body != null && { body: input.body }),
    ...(input.headers && { headerNames: Object.keys(input.headers) }),
    ...(input.queryParams && { queryNames: Object.keys(input.queryParams) }),
  },
  secret: {
    ...(input.url && { url: input.url }),
    ...(input.headers && { headers: input.headers }),
    ...(input.queryParams && { queryParams: input.queryParams }),
  },
});

/** The webhook with its real address and values, or null. */
export async function readTestWebhook(team: Team, id: string) {
  const shown = (await listWebhooks(team)).find(item => item._id === id);
  const stored = await openWebhook(team, id);
  if (shown == null || stored == null) return null;
  // The masked values must not stand in for ones that are missing.
  const { url, headers, queryParams } = stored;
  return {
    ...shown,
    url,
    headers,
    queryParams,
    id,
    open: () => openWebhook(team, id),
  };
}

export type TestWebhook = NonNullable<
  Awaited<ReturnType<typeof readTestWebhook>>
>;

export async function createTestWebhook({
  team,
  ...input
}: Input & { team: Team }): Promise<TestWebhook> {
  await ensureTestSecretStore();
  const { id } = await createChannel(teamIdOf(team), toChannelInput(input));
  const created = await readTestWebhook(team, id);
  if (created == null) throw new Error('The webhook was not stored');
  return created;
}

/** Change some fields, as another user would at the same moment. */
export async function changeTestWebhook(
  { team, id }: { team: Team; id: string },
  changes: Partial<Input>,
) {
  const current = await readTestWebhook(team, id);
  if (current == null) throw new Error('There is no such webhook');
  await updateChannel(
    teamIdOf(team),
    id,
    current.revision,
    toChannelInput({ ...current, ...changes }),
  );
}

export const deleteTestWebhook = ({ team, id }: { team: Team; id: string }) =>
  deleteChannel(teamIdOf(team), id);

export const countTestWebhooks = async (team: Team) =>
  (await listWebhooks(team)).length;
