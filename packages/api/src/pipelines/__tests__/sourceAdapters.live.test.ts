import { withRoutingCollector } from '@/pipelines/testSupport/routingCollectorFixture';
import {
  allocateSourcePort,
  postWebhook,
  recordAttributes,
  sendSyslogLine,
  sourceFixtureConfig,
} from '@/pipelines/testSupport/sourceRuntimeFixture';
import { createOwnedFileFixture } from '@/testSupport/ownedFileFixture';

const binary = process.env.CLICKSEC_COLLECTOR_BINARY;
const live = binary ? describe : describe.skip;
const identity = {
  'clicksec.team_id': '507f1f77bcf86cd799439011',
  'clicksec.pipeline_id': 'source-runtime',
  'clicksec.source_name': 'in',
  'clicksec.event_id_version': 'clicksec.transport-id.v0',
};

live('actual pinned Collector source adapters', () => {
  jest.setTimeout(45000);
  it.each(
    (['tcp', 'udp'] as const).flatMap(protocol =>
      (['rfc3164', 'rfc5424'] as const).map(format => ({ protocol, format })),
    ),
  )(
    'preserves $protocol/$format source bytes and provenance',
    async ({ protocol, format }) => {
      const line =
        format === 'rfc5424'
          ? '<34>1 2026-10-06T12:00:00Z source-host source-app 42 SEC [source@32473 user="müller"] actual-source-秘密'
          : '<34>Oct  6 12:00:00 source-host source-app[42]: actual-source-秘密';
      await withRoutingCollector(
        binary!,
        sourceFixtureConfig({
          name: 'in',
          kind: 'syslog',
          protocol,
          format,
          listenPort: 15514,
        }),
        async fixture => {
          await sendSyslogLine(
            fixture.sourcePorts.get('syslog/pipe-source-runtime')!,
            protocol,
            line,
          );
          await fixture.waitFor(
            () => fixture.captures.flatMap(item => item.records).length === 1,
          );
          const record = fixture.captures.flatMap(item => item.records)[0];
          expect(record.body.stringValue).toBe(line);
          expect(recordAttributes(record)).toMatchObject(identity);
          expect(recordAttributes(record)['clicksec.event_id']).toMatch(
            /^[a-f0-9]{64}$/,
          );
        },
      );
    },
  );
  it('preserves a multiline UTF-8 webhook and rejects another path', async () => {
    const port = await allocateSourcePort();
    const body =
      '{"user":"müller","message":"秘密","source":"windows-event-forwarder"}\nsecond line';
    await withRoutingCollector(
      binary!,
      sourceFixtureConfig({
        name: 'in',
        kind: 'webhook',
        listenPort: port,
        path: '/security/events',
      }),
      async fixture => {
        expect(await postWebhook(port, '/other', 'must-not-enter')).toBe(404);
        expect(await postWebhook(port, '/security/events', body)).toBe(200);
        await fixture.waitFor(
          () => fixture.captures.flatMap(item => item.records).length === 1,
        );
        const record = fixture.captures.flatMap(item => item.records)[0];
        expect(record.body.stringValue).toBe(body);
        expect(recordAttributes(record)).toMatchObject(identity);
      },
    );
  });
  it('tails only the owned file include with UTF-8 body and provenance intact', async () => {
    const files = await createOwnedFileFixture('clicksec-source-file-');
    try {
      const included = files.path('included.log');
      const excluded = files.path('excluded.log');
      const body = `file-source-müller-秘密-${'x'.repeat(300)}`;
      await files.write(excluded, 'must-not-enter\n');
      await files.write(included, `${body}\n`);
      const config = sourceFixtureConfig({
        name: 'in',
        kind: 'filelog',
        include: [included],
        startAt: 'beginning',
      });
      await withRoutingCollector(
        binary!,
        config,
        async fixture => {
          await fixture.waitFor(
            () => fixture.captures.flatMap(item => item.records).length === 1,
          );
          const record = fixture.captures.flatMap(item => item.records)[0];
          expect(record.body.stringValue).toBe(body);
          expect(recordAttributes(record)).toMatchObject(identity);
          expect(recordAttributes(record)['log.file.path']).toBe(included);
        },
        files,
      );
      const next = 'file-source-after-restart-秘密';
      await files.write(included, `${body}\n${next}\n`);
      await withRoutingCollector(
        binary!,
        config,
        async fixture => {
          await fixture.waitFor(
            () => fixture.captures.flatMap(item => item.records).length === 1,
          );
          expect(
            fixture.captures
              .flatMap(item => item.records)
              .map(record => record.body.stringValue),
          ).toEqual([next]);
        },
        files,
      );
    } finally {
      await files.close();
    }
  });
});
