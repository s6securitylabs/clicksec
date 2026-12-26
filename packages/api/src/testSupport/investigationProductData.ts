import { createHash } from 'node:crypto';

import { createNativeClient } from '@hyperdx/common-utils/dist/clickhouse/node';
import mongoose from 'mongoose';
import { z } from 'zod';

import { waitFor } from '@/__tests__/pipelineDeliveryLiveTestUtils';
import { getOwnedArchiveManifest } from '@/lake/archiveEvidenceReader';
import { runArchiveExportWorkerOnce } from '@/lake/archiveExportWorker';
import { ArchiveExportProgressSchema } from '@/lake/archivePersistedContracts';
import { signedArchiveS3Request } from '@/lake/archiveS3Request';
import { headArchiveObject } from '@/lake/archiveStorage';
import PipelineModel from '@/models/pipeline';
import { PipelineLifecycleOperationModel } from '@/models/pipelineLifecycleOperation';
import { getManagedTenantBinding } from '@/services/clicksecManagedTenantBinding';
import { processAlert } from '@/tasks/checkAlerts';
import DefaultAlertProvider from '@/tasks/checkAlerts/providers/default';
import type { createInvestigationProductRuntime } from '@/testSupport/investigationProductRuntime';
import { sendQueued } from '@/testSupport/sendQueued';

type Runtime = Awaited<ReturnType<typeof createInvestigationProductRuntime>>;
const teamIdentity = z.string().regex(/^[a-f0-9]{24}$/i);
const sha = (value: string) => createHash('sha256').update(value).digest('hex');

export async function prepareInvestigationData(teamId: string) {
  teamIdentity.parse(teamId);
  const tenant = await getManagedTenantBinding(teamId);
  const pipelineId = new mongoose.Types.ObjectId().toString();
  await PipelineModel.create({
    _id: pipelineId,
    team: teamId,
    schemaVersion: 1,
    version: 1,
    name: 'Investigation product pipeline',
    enabled: true,
    target: { role: 'gateway' },
    sources: [{ name: 'incoming', kind: 'otlp' }],
    processors: [],
    routes: [{ from: 'incoming', to: 'hot' }],
    destinations: [
      {
        destinationId: '70000000-0000-4000-8000-000000000011',
        name: 'hot',
        kind: 'clickhouse',
        enabled: true,
        signals: ['logs'],
      },
    ],
  });
  const to = new Date(Math.floor(Date.now() / 60000) * 60000);
  const from = new Date(to.getTime() - 60000);
  const bodies = [
    'Failed login browser proof',
    'Privileged export browser proof',
    'Out of filter browser proof',
  ];
  const ids = bodies.map(body => sha(`${teamId}:${body}`));
  const writer = createNativeClient({
    url: tenant.host,
    ...tenant.active!.writer,
    log: { level: 127 },
  });
  try {
    await writer.insert({
      table: `${tenant.database}.otel_logs`,
      format: 'JSONEachRow',
      values: bodies.map((Body, index) => ({
        Timestamp: new Date(from.getTime() + 5000 + index * 5000).toISOString(),
        Body,
        ServiceName: 'investigation-product',
        SeverityText: index < 2 ? 'WARN' : 'INFO',
        LogAttributes: {
          'clicksec.team_id': teamId,
          'clicksec.pipeline_id': pipelineId,
          'clicksec.source_name': 'owned-native-product-fixture',
          'clicksec.event_id': sha(`${teamId}:${Body}`),
          'clicksec.event_id_version': 'clicksec.event-id.v1',
          'user.id': 'alice',
        },
      })),
    });
  } finally {
    await writer.close();
  }
  return {
    pipelineId,
    sourceId: tenant.sourceIds.logs,
    hotEventId: ids[0],
    archiveEventId: ids[1],
    from: from.toISOString(),
    to: to.toISOString(),
  };
}

export async function evaluateInvestigationDetections(to: string) {
  const provider = new DefaultAlertProvider();
  for (const task of await provider.getAlertTasks()) {
    const webhooks = await provider.getWebhooks(task.conn.team);
    const client = await provider.getClickHouseClient(
      task.conn,
      undefined,
      task.alerts.map(details => details.source?.from?.databaseName ?? null),
    );
    for (const details of task.alerts)
      await processAlert(
        new Date(z.string().datetime().parse(to)),
        details,
        client,
        task.conn.id,
        provider,
        webhooks,
      );
  }
  await sendQueued();
}

export async function resolveInvestigationExport(
  runtime: Runtime,
  teamId: string,
  pipelineId: string,
  operationId: string,
) {
  await runArchiveExportWorkerOnce('investigation-browser-export');
  const scope = {
    _id: operationId,
    team: teamId,
    pipeline: pipelineId,
  };
  await waitFor(
    async () =>
      (await PipelineLifecycleOperationModel.findOne(scope))?.state ===
      'completed',
    90000,
  );
  const operation = await PipelineLifecycleOperationModel.findOne(scope);
  if (operation?.state !== 'completed')
    throw new Error(`Archive export did not complete: ${operation?.state}`);
  const manifestId = ArchiveExportProgressSchema.parse(
    operation.horizon.exportProgress,
  ).publish!.manifestId;
  const authority = await getOwnedArchiveManifest(
    { teamId, pipelineId },
    manifestId,
  );
  if (!authority || authority.version !== 'clicksec-parquet-manifest-v2')
    throw new Error('Actual archive lacks immutable original object authority');
  const object = authority.objects.at(0);
  if (!object?.versionId || !object.etag)
    throw new Error('Published object version pin is absent');
  const replacement = await signedArchiveS3Request(
    runtime.fixture.configuration,
    {
      method: 'PUT',
      key: object.key,
      body: 'Current replacement must never substitute for pinned original evidence',
    },
  );
  const current = await headArchiveObject(
    runtime.fixture.configuration,
    object.key,
  );
  const original = await headArchiveObject(
    runtime.fixture.configuration,
    object.key,
    object.versionId,
  );
  if (
    !replacement.ok ||
    !current?.versionId ||
    current.versionId === object.versionId ||
    !original ||
    original.versionId !== object.versionId ||
    original.etag !== object.etag ||
    original.bytes !== object.bytes
  )
    throw new Error(
      'Physical same-key overwrite or original pin verification failed',
    );
  return {
    manifestId,
    manifestHash: authority.manifestHash,
    originalBytes: authority.objects
      .reduce((total, object) => total + BigInt(object.bytes), 0n)
      .toString(),
  };
}

export async function truncateInvestigationHotStorage(
  runtime: Runtime,
  teamId: string,
) {
  const tenant = await getManagedTenantBinding(teamIdentity.parse(teamId));
  await runtime.fixture.client.command({
    query: `TRUNCATE TABLE ${tenant.database}.otel_logs`,
  });
}
