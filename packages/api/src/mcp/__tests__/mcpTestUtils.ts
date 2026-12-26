import { effectiveRole } from '@hyperdx/common-utils/dist/governancePermissions';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  type CallToolResult,
  CallToolResultSchema,
} from '@modelcontextprotocol/sdk/types.js';

import { createServer } from '@/mcp/mcpServer';
import { McpContext } from '@/mcp/tools/types';
import User from '@/models/user';

/**
 * Connect an MCP server to an in-process Client via InMemoryTransport and
 * return the client. This is the officially supported way to test MCP servers
 * without accessing private SDK internals.
 *
 * Like the HTTP entry point (src/mcp/app.ts), the caller's role comes from
 * their stored user unless the test sets one. An unknown user gets the
 * entry point's anonymous default, viewer.
 */
export async function createTestClient(context: McpContext): Promise<Client> {
  const role =
    context.role ??
    effectiveRole(
      (await User.findById(context.userId).lean()) ?? { role: 'viewer' },
    );
  const mcpServer = createServer({ ...context, role });
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  await mcpServer.connect(serverTransport);
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  await client.connect(clientTransport);
  return client;
}

/**
 * Call a named MCP tool and return a properly-typed result.
 *
 * The SDK's `Client.callTool()` return type carries an index signature
 * `[x: string]: unknown` that widens all property accesses to `unknown`.
 * Re-parsing through `CallToolResultSchema` gives the concrete named type
 * needed for clean test assertions.
 */
export async function callTool(
  c: Client,
  name: string,
  args: Record<string, unknown> = {},
): Promise<CallToolResult> {
  const raw = await c.callTool({ name, arguments: args });
  return CallToolResultSchema.parse(raw);
}

/**
 * Extract the text from the first content item of a tool result.
 * Throws if the item is not a text block.
 */
export function getFirstText(result: CallToolResult): string {
  const item = result.content[0];
  if (!item || item.type !== 'text') {
    throw new Error(`Expected text content, got: ${JSON.stringify(item)}`);
  }
  return item.text;
}
