import { sendSyslog, waitFor } from '@/__tests__/pipelineDeliveryLiveTestUtils';
import { startThreeSinkFixture } from '@/__tests__/pipelineThreeSinkLiveFixture';
import {
  assertThreeSinkCleanup,
  cleanupThreeSinkFixture,
  clickhouseCounts,
  exporterMetric,
  threeSinkFailureDiagnostics,
} from '@/__tests__/pipelineThreeSinkLiveResources';
import {
  clickhouseThreeSinkId,
  markerCounts,
  numberedThreeSinkIds,
  otlpThreeSinkId,
  splunkThreeSinkId,
} from '@/__tests__/pipelineThreeSinkLiveTestUtils';

const liveIt =
  process.env.CLICKSEC_PIPELINE_DELIVERY_LIVE === '1' ? it : it.skip;

const exporterIds = {
  clickhouse: `clickhouse/edge-three-sink-live-${clickhouseThreeSinkId}`,
  otlp: `otlp_http/edge-three-sink-live-${otlpThreeSinkId}`,
  splunk: `splunk_hec/edge-three-sink-live-${splunkThreeSinkId}`,
};

const allCountsEqual = (
  counts: ReadonlyMap<string, number>,
  expected: number,
) => [...counts.values()].every(count => count === expected);

const sendAll = async (port: number, ids: readonly string[]) => {
  for (let offset = 0; offset < ids.length; offset += 8) {
    await Promise.all(
      ids.slice(offset, offset + 8).map(id => sendSyslog(port, id)),
    );
  }
};

export const registerThreeSinkLiveTest = () => {
  liveIt(
    'converges numbered records at ClickHouse and two independent external sinks while one external failure leaves its peers healthy',
    async () => {
      expect(process.platform).toBe('linux');
      expect(process.arch).toBe('x64');
      const fixture = await startThreeSinkFixture();
      let stage = 'three-sink convergence';
      let scenario: Record<string, unknown> = {};
      let testError: unknown;
      let evidence: Record<string, unknown> | undefined;
      try {
        const convergenceIds = numberedThreeSinkIds('CONVERGENCE', 12);
        await sendAll(fixture.syslogPort, convergenceIds);
        let clickhouse = new Map<string, number>();
        let otlp = new Map<string, number>();
        let splunk = new Map<string, number>();
        let sent = { clickhouse: 0, otlp: 0, splunk: 0 };
        await waitFor(async () => {
          clickhouse = await clickhouseCounts(fixture, convergenceIds);
          otlp = markerCounts(fixture.otlpSink.accepted, convergenceIds);
          splunk = markerCounts(fixture.splunkSink.accepted, convergenceIds);
          sent = {
            clickhouse: await exporterMetric(
              fixture,
              'otelcol_exporter_sent_log_records',
              exporterIds.clickhouse,
            ),
            otlp: await exporterMetric(
              fixture,
              'otelcol_exporter_sent_log_records',
              exporterIds.otlp,
            ),
            splunk: await exporterMetric(
              fixture,
              'otelcol_exporter_sent_log_records',
              exporterIds.splunk,
            ),
          };
          scenario = {
            clickhouse: Object.fromEntries(clickhouse),
            otlp: Object.fromEntries(otlp),
            splunk: Object.fromEntries(splunk),
            sent,
          };
          return (
            allCountsEqual(clickhouse, 1) &&
            allCountsEqual(otlp, 1) &&
            allCountsEqual(splunk, 1) &&
            Object.values(sent).every(count => count === convergenceIds.length)
          );
        }, 60_000);
        expect([...clickhouse.values()]).toEqual(
          Array(convergenceIds.length).fill(1),
        );
        expect([...otlp.values()]).toEqual(
          Array(convergenceIds.length).fill(1),
        );
        expect([...splunk.values()]).toEqual(
          Array(convergenceIds.length).fill(1),
        );
        expect(sent).toEqual({ clickhouse: 12, otlp: 12, splunk: 12 });

        stage = 'Splunk failure isolation';
        fixture.splunkSink.setRejecting(true);
        const failureIds = numberedThreeSinkIds('SPLUNK-FAILURE', 1);
        await sendAll(fixture.syslogPort, failureIds);
        let clickhouseFailure = new Map<string, number>();
        let otlpFailure = new Map<string, number>();
        let splunkRejected = new Map<string, number>();
        let postFailureSent = { clickhouse: 0, otlp: 0, splunk: 0 };
        await waitFor(async () => {
          clickhouseFailure = await clickhouseCounts(fixture, failureIds);
          otlpFailure = markerCounts(fixture.otlpSink.accepted, failureIds);
          splunkRejected = markerCounts(
            fixture.splunkSink.rejected,
            failureIds,
          );
          postFailureSent = {
            clickhouse: await exporterMetric(
              fixture,
              'otelcol_exporter_sent_log_records',
              exporterIds.clickhouse,
            ),
            otlp: await exporterMetric(
              fixture,
              'otelcol_exporter_sent_log_records',
              exporterIds.otlp,
            ),
            splunk: await exporterMetric(
              fixture,
              'otelcol_exporter_sent_log_records',
              exporterIds.splunk,
            ),
          };
          scenario = {
            clickhouseFailure: Object.fromEntries(clickhouseFailure),
            otlpFailure: Object.fromEntries(otlpFailure),
            postFailureSent,
            splunkRejected: Object.fromEntries(splunkRejected),
          };
          return (
            allCountsEqual(clickhouseFailure, 1) &&
            allCountsEqual(otlpFailure, 1) &&
            allCountsEqual(splunkRejected, 1) &&
            postFailureSent.clickhouse === 13 &&
            postFailureSent.otlp === 13 &&
            postFailureSent.splunk === 12
          );
        }, 60_000);
        const splunkAcceptedFailure = markerCounts(
          fixture.splunkSink.accepted,
          failureIds,
        );
        const statuses = {
          clickhouse: allCountsEqual(clickhouseFailure, 1)
            ? 'healthy'
            : 'nonhealthy',
          otlpHttp: allCountsEqual(otlpFailure, 1) ? 'healthy' : 'nonhealthy',
          splunkHec:
            fixture.splunkSink.rejectedRequests === 1 &&
            allCountsEqual(splunkAcceptedFailure, 0)
              ? 'failing'
              : 'healthy',
        } as const;
        const overall = Object.values(statuses).every(
          status => status === 'healthy',
        )
          ? 'healthy'
          : 'partial';
        expect(statuses).toEqual({
          clickhouse: 'healthy',
          otlpHttp: 'healthy',
          splunkHec: 'failing',
        });
        expect(overall).toBe('partial');
        evidence = {
          architecture: fixture.architecture,
          version: fixture.version,
          componentHash: fixture.componentHash,
          configHash: fixture.configHash,
          definitionHash: fixture.definitionHash,
          convergenceIds: convergenceIds.length,
          convergenceSent: sent,
          otlpAcknowledgedRequests: fixture.otlpSink.acknowledgedRequests,
          splunkAcknowledgedRequests: fixture.splunkSink.acknowledgedRequests,
          splunkRejectedRequests: fixture.splunkSink.rejectedRequests,
          failureIds: failureIds.length,
          postFailureSent,
          statuses,
          overall,
          failingExporter: exporterIds.splunk,
        };
      } catch (error) {
        testError = await threeSinkFailureDiagnostics(
          fixture,
          stage,
          error,
          scenario,
        );
      } finally {
        await cleanupThreeSinkFixture(fixture);
      }
      await assertThreeSinkCleanup(fixture);
      if (testError != null) throw testError;
      process.stdout.write(`07b08-three-sink ${JSON.stringify(evidence)}\n`);
    },
  );
};
