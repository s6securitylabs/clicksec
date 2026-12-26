import { PipelineDeliverySnapshotLiveFixture } from '@/__tests__/pipelineDeliverySnapshotLiveFixture';
import {
  proveBacklogAndMutation,
  proveForeignTeamIsolation,
  proveStaleAndMissingTruth,
} from '@/__tests__/pipelineDeliverySnapshotLiveLifecycleScenarios';
import {
  proveProvenanceAndHealthyPeer,
  proveTerminalAndDropIsolation,
} from '@/__tests__/pipelineDeliverySnapshotLiveSignalScenarios';

const liveDescribe =
  process.env.CLICKSEC_PIPELINE_DELIVERY_LIVE === '1'
    ? describe
    : describe.skip;

liveDescribe('07b-04 lean live delivery snapshot closure', () => {
  jest.setTimeout(300_000);
  jest.retryTimes(0);

  const fixture = new PipelineDeliverySnapshotLiveFixture();

  beforeAll(fixture.setup);
  afterAll(fixture.cleanupAndAssert);

  it('uses exact server provenance and one API snapshot while route-isolating a healthy peer', () =>
    proveProvenanceAndHealthyPeer(fixture));

  it('keeps real terminal and overflow evidence on only the failing route', () =>
    proveTerminalAndDropIsolation(fixture));

  it('measures real backlog samples while lifecycle mutation stays deferred', () =>
    proveBacklogAndMutation(fixture));

  it('excludes real foreign-team rows with the same runtime identity', () =>
    proveForeignTeamIsolation(fixture));

  it('reports stale and missing telemetry without manufacturing zero', () =>
    proveStaleAndMissingTruth(fixture));
});
