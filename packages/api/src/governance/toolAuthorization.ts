import {
  can,
  RoleSchema,
} from '@hyperdx/common-utils/dist/governancePermissions';

import { beginAudit, completeAudit } from '@/governance/audit';
import { toolPermission } from '@/governance/permissionPolicy';
import { assertReadOnlySql } from '@/governance/readOnlySql';
import { OutsideDataError } from '@/governance/readOnlySqlSources';
import type { McpContext, ToolResult } from '@/mcp/tools/types';
import { getCounter, setBusinessContext } from '@/utils/instrumentation';

const decisions = getCounter('hyperdx.governance.mcp_authorization', {
  description: 'MCP role authorization decisions by permission and outcome.',
});

export function authorizeTool<T>(
  name: string,
  context: McpContext,
  handler: (args: T) => Promise<ToolResult>,
) {
  return async (args: T): Promise<ToolResult> => {
    const parsedRole = RoleSchema.safeParse(context.role ?? 'viewer');
    const role = parsedRole.success ? parsedRole.data : 'viewer';
    const permission = toolPermission(name);
    let allowed = permission != null && can(role, permission);
    // A permitted caller whose SQL is refused is told why; it is not a role
    // problem. The refusal and its audit are otherwise identical.
    let refusal = 'Your team role does not permit this tool';
    if (name === 'clickstack_sql') {
      try {
        assertReadOnlySql(
          args != null && typeof args === 'object' && 'sql' in args
            ? args.sql
            : undefined,
        );
      } catch (error) {
        if (allowed)
          refusal =
            error instanceof OutsideDataError
              ? error.message
              : 'Only a single read query is allowed';
        allowed = false;
      }
    }
    const error = (text: string): ToolResult => ({
      isError: true,
      content: [{ type: 'text', text }],
    });
    setBusinessContext({ teamId: context.teamId, userId: context.userId });
    let id: string | undefined;
    if (permission !== 'telemetry:read' || !allowed) {
      try {
        id = await beginAudit({
          teamId: context.teamId,
          actorId: context.userId,
          role,
          permission: permission ?? 'unknown',
          operation: `mcp.${permission == null ? 'unknown' : name}`,
        });
      } catch {
        decisions.add(1, {
          permission: permission ?? 'unknown',
          outcome: 'audit_unavailable',
        });
        return error('Privileged audit storage is unavailable');
      }
    }
    decisions.add(1, {
      permission: permission ?? 'unknown',
      outcome: allowed ? 'allowed' : 'denied',
    });
    if (!allowed) {
      if (id)
        await completeAudit(context.teamId, id, 403).catch(() => undefined);
      return error(refusal);
    }
    try {
      const result = await handler(args);
      if (id)
        await completeAudit(
          context.teamId,
          id,
          result.isError ? 500 : 200,
        ).catch(() => undefined);
      return result;
    } catch (cause) {
      if (id)
        await completeAudit(context.teamId, id, 500).catch(() => undefined);
      throw cause;
    }
  };
}
