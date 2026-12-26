import express from 'express';
import request from 'supertest';
import { z } from 'zod';

import { inspectArchiveHoldProtection } from '@/governance/archiveHoldProtection';
import { validateUserAccessKey } from '@/middleware/auth';
import { appErrorHandler } from '@/middleware/error';
import { PipelineModel } from '@/models/pipeline';
import Team from '@/models/team';
import User from '@/models/user';
import { VersionHistoryModel } from '@/models/versionHistory';
import { DestinationSchema } from '@/pipelines/destinations';
import { createLakePipelineMongoFixture } from '@/pipelines/testSupport/lakePipelineMongoFixture';
import pipelinesRouter from '@/routers/api/pipelines';

jest.retryTimes(0);
const live =
  process.env.CLICKSEC_LAKE_PIPELINE_PERSISTENCE_LIVE === 'true'
    ? describe
    : describe.skip;
const ResponseSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    version: z.number(),
    destinations: z.array(DestinationSchema),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .passthrough();
const definition = {
  schemaVersion: 1,
  version: 1,
  name: 'Native lake product admission',
  enabled: true,
  target: { role: 'gateway' },
  sources: [{ name: 'otlp-in', kind: 'otlp' }],
  processors: [],
  routes: [{ from: 'otlp-in', to: 'archive' }],
  destinations: [
    {
      destinationId: '70000000-0000-4000-8000-000000000011',
      name: 'archive',
      kind: 'lake-firehose',
      enabled: true,
      signals: ['logs', 'traces', 'metrics'],
      brokers: [
        'tls://archive.example.test:9093',
        'tls://archive-b.example.test:9093',
      ],
      sasl: {
        mechanism: 'scram_sha_512',
        username: 'native-writer',
        password: {
          secretRef: { kind: 'env', name: 'CLICKSEC_NATIVE_KAFKA_PASSWORD' },
        },
      },
    },
  ],
};

live('authenticated native lake pipeline persistence', () => {
  it('refuses a new one, and still reads and edits a stored one', async () => {
    const fixture = await createLakePipelineMongoFixture();
    try {
      await Promise.all([PipelineModel.init(), VersionHistoryModel.init()]);
      const team = await Team.create({ name: 'Native pipeline owner' });
      const user = await User.create({
        team: team._id,
        email: 'native-owner@example.test',
        role: 'owner',
      });
      const app = express();
      app.use(express.json());
      app.use('/pipelines', validateUserAccessKey, pipelinesRouter);
      app.use(appErrorHandler);
      const authorization = `Bearer ${user.accessKey}`;
      await request(app).post('/pipelines').send(definition).expect(401);
      // New ones are refused, so store one the way an older release did.
      const refused = await request(app)
        .post('/pipelines')
        .set('Authorization', authorization)
        .send(definition)
        .expect(400);
      expect(refused.body.message).toContain('is not available');
      const stored = await PipelineModel.create({
        ...definition,
        team: team._id,
      });
      const created = ResponseSchema.parse(
        (
          await request(app)
            .get(`/pipelines/${stored.id}`)
            .set('Authorization', authorization)
            .expect(200)
        ).body,
      );
      const destination = created.destinations.at(0);
      expect(destination).toMatchObject(definition.destinations.at(0)!);
      expect(destination?.destinationId).toEqual(expect.any(String));
      expect(destination).not.toHaveProperty('topics');
      const persisted = await PipelineModel.findById(created.id).orFail();
      expect(persisted.destinations.at(0)).toMatchObject(destination!);
      const protection = {
        enabled: true,
        staleAfterMs: 60_000,
        observationPrecisionMs: 15_000,
      };
      await expect(
        inspectArchiveHoldProtection(team.id, protection),
      ).rejects.toThrow('Catalog snapshot retention protection is unavailable');
      const fetched = ResponseSchema.parse(
        (
          await request(app)
            .get(`/pipelines/${created.id}`)
            .set('Authorization', authorization)
            .expect(200)
        ).body,
      );
      expect(fetched.destinations).toEqual(created.destinations);
      const updated = ResponseSchema.parse(
        (
          await request(app)
            .put(`/pipelines/${created.id}`)
            .set('Authorization', authorization)
            .send({
              ...definition,
              name: 'Native lake renamed',
              routes: [{ from: 'otlp-in', to: 'archive-renamed' }],
              destinations: [{ ...destination, name: 'archive-renamed' }],
            })
            .expect(200)
        ).body,
      );
      expect(updated.version).toBe(2);
      expect(updated.destinations).toEqual([
        { ...destination, name: 'archive-renamed' },
      ]);
      const listed = z
        .array(ResponseSchema)
        .parse(
          (
            await request(app)
              .get('/pipelines')
              .set('Authorization', authorization)
              .expect(200)
          ).body,
        );
      expect(listed).toEqual([updated]);
      expect(
        await VersionHistoryModel.countDocuments({ entityId: created.id }),
      ).toBe(1);
      const foreignTeam = await Team.create({ name: 'Foreign native owner' });
      const foreign = await User.create({
        team: foreignTeam._id,
        email: 'foreign-native@example.test',
        role: 'owner',
      });
      expect(
        await inspectArchiveHoldProtection(foreignTeam.id, protection),
      ).toMatchObject({ manifests: 0, objects: 0 });
      await request(app)
        .get(`/pipelines/${created.id}`)
        .set('Authorization', `Bearer ${foreign.accessKey}`)
        .expect(404);
    } finally {
      await fixture.close();
    }
  });
});
