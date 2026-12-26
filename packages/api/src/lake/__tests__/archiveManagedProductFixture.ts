import express from 'express';
import session from 'express-session';
import request from 'supertest';

import type { createArchiveLiveFixture } from '@/lake/__tests__/archiveLiveFixture';
import User from '@/models/user';
import archiveRouter from '@/routers/api/pipelineArchiveExports';
import pipelineRouter from '@/routers/api/pipelines';
import rootRouter from '@/routers/api/root';
import { getManagedTenantBinding } from '@/services/clicksecManagedTenantBinding';
import { readManagedSchemaSeed } from '@/testSupport/ownedFileFixture';
import passport from '@/utils/passport';

export async function registerManagedArchiveProduct(
  fixture: Awaited<ReturnType<typeof createArchiveLiveFixture>>,
) {
  const seed = fixture.files.path('managed-seed');
  await fixture.files.mkdir(seed, { mode: 0o700 });
  for (const file of [
    '00002_otel_logs.sql',
    '00003_otel_metrics.sql',
    '00004_hyperdx_sessions.sql',
    '00005_otel_traces.sql',
    '00009_clicksec_event_dedup.sql',
    '00012_clicksec_archive_receipts.sql',
  ]) {
    await fixture.files.write(
      fixture.files.path(`managed-seed/${file}`),
      await readManagedSchemaSeed(file),
      { mode: 0o600 },
    );
  }
  const configFile = fixture.files.path('managed-admin.json');
  await fixture.files.write(
    configFile,
    JSON.stringify({
      version: 1,
      host: fixture.configuration.clickhouseUrl,
      endpoint: fixture.tcpEndpoint,
      username: fixture.configuration.clickhouseUser,
      password: fixture.configuration.clickhousePassword,
      schemaDirectory: seed,
      filesystem: 'local-posix',
    }),
    { mode: 0o600 },
  );
  process.env.MONGO_URI = fixture.mongoUri;
  process.env.CLICKSEC_MANAGED_PROVISIONING_ENABLED = 'true';
  process.env.CLICKSEC_MANAGED_PROVISIONING_CONFIG_FILE = configFile;
  process.env.CLICKSEC_MANAGED_TENANT_BINDINGS_FILE =
    fixture.files.path('registry.json');
  const app = express();
  app.use(express.json());
  app.use(
    session({
      secret: 'owned-disposable-archive-session',
      resave: false,
      saveUninitialized: false,
    }),
  );
  app.use(passport.initialize());
  app.use(passport.session());
  app.use('/api', rootRouter);
  app.use('/api/pipelines/:id/lake/exports', archiveRouter);
  app.use('/api/pipelines', pipelineRouter);
  const agent = request.agent(app);
  const email = 'managed-archive-proof@example.test';
  const password = 'Managed-Archive-Disposable-Proof-20261006!';
  await agent
    .post('/api/register/password')
    .send({ email, password, confirmPassword: password })
    .expect(200);
  const user = await User.findOne({ email });
  if (!user?.team)
    throw new Error('Product registration did not persist an owned team');
  const teamId = user.team.toString();
  const tenant = await getManagedTenantBinding(teamId);
  return {
    agent,
    tenant,
    teamId,
    actor: { userId: user._id.toString(), email },
  };
}
