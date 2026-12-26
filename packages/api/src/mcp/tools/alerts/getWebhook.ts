import { z } from 'zod';

import { listEmailChannels } from '@/controllers/emailChannel';
import { listWebhooks } from '@/controllers/webhook';
import type { ToolRegistrar } from '@/mcp/tools/types';

export function registerGetWebhook({
  context,
  registerTool,
}: ToolRegistrar): void {
  const { teamId } = context;

  registerTool(
    'clickstack_get_webhook',
    {
      title: 'List Webhooks',
      annotations: { readOnlyHint: true },
      description:
        'List available webhook and email destinations (id, name, service ' +
        'type and, for a webhook, the masked url). The url is a secret, so ' +
        'only its origin is shown. ' +
        'Use the returned id as the webhookId when creating alerts with ' +
        'clickstack_save_alert.',
      inputSchema: z.object({}),
    },
    async () => {
      const [webhooks, emailChannels] = await Promise.all([
        listWebhooks(teamId),
        listEmailChannels(teamId),
      ]);

      const output = [
        ...webhooks.map(wh => ({
          id: wh._id,
          name: wh.name,
          service: wh.service,
          ...(wh.url && { url: wh.url }),
        })),
        ...emailChannels.map(({ _id, name }) => ({
          id: _id,
          name,
          service: 'email',
        })),
      ];

      return {
        content: [
          { type: 'text' as const, text: JSON.stringify(output, null, 2) },
        ],
      };
    },
  );
}
