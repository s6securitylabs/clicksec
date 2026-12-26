import {
  can,
  effectiveRole,
} from '@hyperdx/common-utils/dist/governancePermissions';
import type { NextFunction, Request, Response } from 'express';

import { beginAudit, completeAudit } from '@/governance/audit';
import { requestPermission } from '@/governance/permissionPolicy';
// Types only: what req.user holds.
import type {} from '@/middleware/auth';
import { getCounter } from '@/utils/instrumentation';
import { continueAsCaller } from '@/utils/queryCaller';

const decisions = getCounter('hyperdx.governance.authorization', {
  description: 'Role authorization decisions by permission and outcome.',
});

export async function authorizeRequest(
  req: Request,
  res: Response,
  next: NextFunction,
) {
  if (!req.user?.team || !req.user._id) return res.sendStatus(403);
  const teamId = req.user.team.toString();
  const actorId = req.user._id.toString();
  const role = effectiveRole(req.user);
  // The path as the router read it. The raw address can be written in other
  // ways, such as a full address or with a fragment.
  const permission = requestPermission(req.method, req.baseUrl + req.path);
  const allowed = permission != null && can(role, permission);
  const privileged =
    !['GET', 'HEAD', 'OPTIONS'].includes(req.method) &&
    permission !== 'telemetry:read';
  let auditId: string | undefined;
  if (
    privileged ||
    !allowed ||
    permission === 'evidence:export' ||
    permission === 'credentials:manage' ||
    permission === 'team:manage'
  ) {
    try {
      auditId = await beginAudit({
        teamId,
        actorId,
        permission: permission ?? 'unknown',
        operation: `http.${req.method.toLowerCase()}`,
        role,
        reason: req.get('X-ClickSec-Reason'),
        version: `role:${req.user.roleVersion ?? 0}`,
      });
      res.set('X-ClickSec-Audit-Id', auditId);
      res.locals.clicksecAuditId = auditId;
    } catch {
      decisions.add(1, {
        permission: permission ?? 'unknown',
        outcome: 'audit_unavailable',
      });
      return res
        .status(503)
        .json({ message: 'Privileged audit storage is unavailable' });
    }
  }
  decisions.add(1, {
    permission: permission ?? 'unknown',
    outcome: allowed ? 'allowed' : 'denied',
  });
  if (!allowed) {
    if (auditId)
      await completeAudit(teamId, auditId, 403).catch(() => undefined);
    return res
      .status(403)
      .json({ message: 'Your team role does not permit this operation' });
  }
  if (auditId) {
    const id = auditId;
    res.once('finish', () => {
      void completeAudit(teamId, id, res.statusCode).catch(() => undefined);
    });
  }
  return continueAsCaller(req, res, next);
}
