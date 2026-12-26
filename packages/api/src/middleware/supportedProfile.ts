import { DetectionCorrelationSchema } from '@hyperdx/common-utils/dist/detectionCorrelation';
import type { RequestHandler } from 'express';

import {
  evidenceBodySchema,
  evidenceNoteBodySchema,
} from '@/controllers/caseEvidenceSchema';
import {
  SupportedFleetContentSchema,
  SupportedFleetSelectorSchema,
} from '@/services/supportedFleetConfig';

// This is an installation boundary, not an authorization replacement. Core
// routes keep their normal session, tenant, role and ingest-key checks.
export function supportedProfile(
  profile: string,
  evaluationPreview = false,
  collection = false,
  fleetConfig = false,
  detectionHistory = false,
  caseFindings = false,
): RequestHandler {
  if (profile && profile !== 'single-node')
    throw new Error('Unknown ClickSec supported profile');
  return (req, res, next) => {
    if (profile !== 'single-node') return next();
    // The external access-key API mounts several of the same routers. Refuse
    // the namespace at both entry points before either authentication adapter.
    const path = req.path.toLowerCase().replace(/^\/api\/v2(?=\/|$)/, '');
    // The Audit panel uses bounded session retrieval. Its normal authentication,
    // role and query checks still apply; other governance routes remain held.
    if (
      req.method === 'GET' &&
      !req.path.toLowerCase().startsWith('/api/v2/') &&
      /^\/governance\/audit\/?$/.test(path)
    )
      return next();
    if (
      fleetConfig &&
      evaluationPreview &&
      collection &&
      !req.path.toLowerCase().startsWith('/api/v2/') &&
      ((req.method === 'PUT' && /^\/fleet-config\/?$/.test(path)) ||
        (req.method === 'POST' &&
          /^\/fleet-config\/(?:rollouts(?:\/preview)?|rollbacks)\/?$/.test(
            path,
          )))
    ) {
      const supported =
        req.method === 'PUT'
          ? SupportedFleetContentSchema.safeParse(req.body?.content).success
          : SupportedFleetSelectorSchema.safeParse(req.body?.selector).success;
      if (supported) return next();
    }
    // Only the session API may author preview drafts or supported collection. No bundle,
    // secret, lifecycle, archive or rollout mutation is admitted by this opt-in.
    if (
      evaluationPreview &&
      !req.path.toLowerCase().startsWith('/api/v2/') &&
      /^\/pipelines(?:\/|$)/.test(path)
    ) {
      const read =
        req.method === 'GET' &&
        /^\/pipelines(?:\/(?:secrets|[a-f0-9]{24}(?:\/(?:versions|delivery|lifecycle-operations|lake))?))?\/?$/.test(
          path,
        );
      const preview =
        req.method === 'POST' &&
        /^\/pipelines\/[a-f0-9]{24}\/preview\/?$/.test(path);
      const draft =
        ((req.method === 'POST' && /^\/pipelines\/?$/.test(path)) ||
          (req.method === 'PUT' &&
            /^\/pipelines\/[a-f0-9]{24}\/?$/.test(path))) &&
        (req.body?.enabled === false ||
          (collection && req.body?.enabled === true)) &&
        req.body?.target?.role === 'edge';
      if (read || preview || draft) return next();
    }
    // Admit named cases, hot evidence and server-owned historical findings.
    // The routers still enforce session, team, role and body validation.
    if (
      caseFindings &&
      detectionHistory &&
      evaluationPreview &&
      collection &&
      !req.path.toLowerCase().startsWith('/api/v2/')
    ) {
      const read =
        req.method === 'GET' &&
        /^\/cases(?:\/[a-f0-9]{24}(?:\/(?:timeline|export))?)?\/?$/.test(path);
      const create = req.method === 'POST' && /^\/cases\/?$/.test(path);
      const metadata =
        req.method === 'PATCH' &&
        /^\/cases\/[a-f0-9]{24}\/?$/.test(path) &&
        req.body != null &&
        Object.keys(req.body).length > 0 &&
        Object.keys(req.body).every(key =>
          ['name', 'summary', 'status'].includes(key),
        );
      const evidence =
        /^\/cases\/[a-f0-9]{24}\/evidence\/?$/.test(path) &&
        ((req.method === 'POST' &&
          evidenceBodySchema.omit({ archive: true }).safeParse(req.body)
            .success) ||
          (req.method === 'PATCH' &&
            evidenceNoteBodySchema.safeParse(req.body).success));
      const historical =
        req.method === 'POST' &&
        /^\/cases\/[a-f0-9]{24}\/findings\/?$/.test(path) &&
        req.body != null &&
        Object.keys(req.body).length === 1 &&
        typeof req.body.alertHistoryId === 'string' &&
        /^[a-f0-9]{24}$/.test(req.body.alertHistoryId);
      if (read || create || metadata || evidence || historical) return next();
    }
    const advanced =
      /^\/(?:pipelines|cases|governance|iac|mcp|ai|v1\/prometheus)(?:\/|$)/.test(
        path,
      );
    const fleetWrite =
      /^\/fleet-config(?:\/|$)/.test(path) &&
      !['GET', 'HEAD', 'OPTIONS'].includes(req.method);
    const rollback = /^\/(?:detections|alerts)\/[^/]+\/rollback(?:\/|$)/.test(
      path,
    );
    const containsCorrelation = (value: unknown): boolean => {
      const pending = [value];
      while (pending.length) {
        const current = pending.pop();
        if (!current || typeof current !== 'object') continue;
        for (const [key, child] of Object.entries(current)) {
          if (key === 'correlation' && child != null) return true;
          if (child && typeof child === 'object') pending.push(child);
        }
      }
      return false;
    };
    const correlation =
      /^\/(?:detections|alerts)(?:\/|$)/.test(path) &&
      containsCorrelation(req.body);
    const { correlation: definition, ...otherFields } = req.body ?? {};
    // This finite journey uses the existing protected detection workspace.
    // Other shapes, legacy alert writes and external-key routes stay held.
    const supportedCorrelation =
      detectionHistory &&
      evaluationPreview &&
      collection &&
      !req.path.toLowerCase().startsWith('/api/v2/') &&
      ((req.method === 'POST' &&
        /^\/detections(?:\/preview)?\/?$/.test(path)) ||
        (req.method === 'PATCH' &&
          /^\/detections\/[a-f0-9]{24}\/?$/.test(path))) &&
      definition?.shape === 'ordered-pair.v1' &&
      DetectionCorrelationSchema.safeParse(definition).success &&
      !containsCorrelation(otherFields);
    // Historical content is checked by the controller before any mutation.
    // This admits only the supported session workspace rollback route.
    const supportedRollback =
      detectionHistory &&
      evaluationPreview &&
      collection &&
      req.method === 'POST' &&
      !req.path.toLowerCase().startsWith('/api/v2/') &&
      /^\/detections\/[a-f0-9]{24}\/rollback\/?$/.test(path);
    if (
      advanced ||
      fleetWrite ||
      (rollback && !supportedRollback) ||
      (correlation && !supportedCorrelation)
    )
      return res
        .status(404)
        .json({ message: 'Unavailable in the single-node profile' });
    return next();
  };
}
