import express from 'express';
import { z } from 'zod';
import { processRequest } from 'zod-express-middleware';

import { CASE_MODE } from '@/config';
import {
  addEvidence,
  getCase,
  prepareEvidenceReference,
  removeEvidence,
  updateEvidenceNote,
} from '@/controllers/case';
import { admitCaseArchiveEvidence } from '@/controllers/caseArchiveAdmission';
import {
  evidenceBodySchema,
  evidenceNoteBodySchema,
} from '@/controllers/caseEvidenceSchema';
import { checkedEvidenceTime } from '@/controllers/caseEvidenceTime';
import { evidenceKey, type EvidenceResolver } from '@/controllers/caseTimeline';
import { objectIdSchema } from '@/utils/zod';

export function makeCaseEvidenceRouter(
  makeResolver: (team: string) => EvidenceResolver,
) {
  const router = express.Router({ mergeParams: true });
  // The supported workspace never admits or operates on archive references,
  // including references already stored by another installation profile.
  router.use(async (req, res, next) => {
    if (CASE_MODE !== 'hot-evidence') return next();
    if (req.body && Object.prototype.hasOwnProperty.call(req.body, 'archive'))
      return res.sendStatus(404);
    if (!req.user?.team) return res.sendStatus(403);
    try {
      const found = await getCase(req.user.team.toString(), req.params.id);
      if (!found || found.evidence.some(ref => ref.archive))
        return res.sendStatus(404);
      return next();
    } catch (error) {
      next(error);
    }
  });
  router.post(
    '/',
    processRequest({
      params: z.object({ id: objectIdSchema }),
      body: evidenceBodySchema,
    }),
    async (req, res, next) => {
      try {
        const teamId = req.user?.team;
        if (teamId == null) return res.sendStatus(403);
        if ((await getCase(teamId.toString(), req.params.id)) == null)
          return res.sendStatus(404);
        let reference = await prepareEvidenceReference(
          teamId.toString(),
          req.body,
        );
        if (reference == null) return res.sendStatus(404);
        let hash: unknown;
        let identityVersion: unknown;
        if (reference.archive) {
          const admitted = await admitCaseArchiveEvidence(
            teamId.toString(),
            reference,
          );
          if (!admitted.ok)
            return res
              .status(admitted.status)
              .json({ message: admitted.message });
          reference = {
            ...reference,
            archive: admitted.reference.archive,
            observedAt: admitted.reference.observedAt,
            observedAtAuthority: admitted.reference.observedAtAuthority,
            searchContext: admitted.reference.searchContext,
          };
          hash = admitted.contentHash;
          identityVersion = admitted.identityVersion;
        } else {
          const resolved = await makeResolver(teamId.toString())([reference]);
          const event = resolved.get(
            evidenceKey(req.body.sourceId, req.body.eventId),
          );
          hash = event?.__clicksec_canonical_hash;
          identityVersion = event?.__clicksec_identity_version;
          const observedAt = checkedEvidenceTime(
            event,
            reference.sourceSnapshot,
          );
          reference = {
            ...reference,
            observedAt: observedAt?.toISOString() ?? null,
            ...(observedAt
              ? { observedAtAuthority: 'checked-row-v1' as const }
              : {}),
          };
        }
        const updated = await addEvidence(
          teamId.toString(),
          req.params.id,
          reference,
          req.user?._id,
          typeof hash === 'string' ? hash : undefined,
          typeof identityVersion === 'string' ? identityVersion : undefined,
        );
        if (updated == null) return res.sendStatus(404);
        return res.json({ data: updated });
      } catch (e) {
        next(e);
      }
    },
  );

  router.patch(
    '/',
    processRequest({
      params: z.object({ id: objectIdSchema }),
      body: evidenceNoteBodySchema,
    }),
    async (req, res, next) => {
      try {
        if (req.user?.team == null) return res.sendStatus(403);
        const updated = await updateEvidenceNote(
          req.user.team.toString(),
          req.params.id,
          req.body,
        );
        if (updated == null) return res.sendStatus(404);
        return res.json({ data: updated });
      } catch (error) {
        next(error);
      }
    },
  );

  router.delete(
    '/',
    processRequest({
      params: z.object({ id: objectIdSchema }),
      body: z.object({
        sourceId: objectIdSchema,
        eventId: z.string().min(1).max(512),
      }),
    }),
    async (req, res, next) => {
      try {
        const teamId = req.user?.team;
        if (teamId == null) return res.sendStatus(403);
        const updated = await removeEvidence(
          teamId.toString(),
          req.params.id,
          req.body.sourceId,
          req.body.eventId,
        );
        if (updated == null) return res.sendStatus(404);
        return res.json({ data: updated });
      } catch (e) {
        next(e);
      }
    },
  );

  return router;
}
