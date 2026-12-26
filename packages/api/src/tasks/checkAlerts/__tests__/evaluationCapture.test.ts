// Synthetic provider seam: captures are the inputs chosen at evaluation entry.
import Alert, { AlertState } from '@/models/alert';
import { detectionSnapshotFromDocument } from '@/models/detectionVersionHistory';
import { releaseDetectionExecution } from '@/tasks/checkAlerts/executionLifecycle';
import type { DetectionExecutionClaim } from '@/tasks/checkAlerts/executionOwnership';

import { messageHarness } from './observationFixtures';

const claimFor = (
  h: ReturnType<typeof messageHarness>,
): DetectionExecutionClaim => ({
  executionId: 'synthetic-execution',
  leaseId: 'synthetic-lease',
  teamId: h.details.alert.team.toString(),
  alertId: h.details.alert.id,
  token: 'synthetic-token',
  ruleVersion: 1,
  snapshot: {
    rule: detectionSnapshotFromDocument(new Alert(h.details.alert)),
    query: { where: '', whereLanguage: 'sql', filters: [] },
  },
});

beforeEach(() => jest.clearAllMocks());

it('retains the entry source query settings across the awaited provider claim', async () => {
  const h = messageHarness({ number: true, grouped: false });
  const source = h.details.source;
  if (!source) throw new Error('Synthetic source required');
  const querySettings = [{ setting: 'max_threads', value: '1' }];
  source.querySettings = querySettings;
  const claim = claimFor(h);
  h.provider.claimExecution = jest.fn(async () => {
    h.details.source = {
      ...source,
      querySettings: [{ setting: 'max_threads', value: '2' }],
    };
    return claim;
  });
  try {
    await h.evaluate([{ value: 0 }]);
    const query = jest.mocked(h.client.queryChartConfig).mock.calls[0]?.[0];
    expect(query?.querySettings).toEqual(querySettings);
    expect(releaseDetectionExecution).toHaveBeenCalledWith(claim);
  } finally {
    await h.client.close();
  }
});

it('retains the entry incident history across the awaited provider claim', async () => {
  const h = messageHarness({ number: true, grouped: false });
  h.prior();
  const claim = claimFor(h);
  h.provider.claimExecution = jest.fn(async () => {
    h.details.previousMap = new Map();
    return claim;
  });
  try {
    expect(await h.evaluate([])).toEqual([
      expect.objectContaining({ state: AlertState.ALERT }),
    ]);
    expect(releaseDetectionExecution).toHaveBeenCalledWith(claim);
  } finally {
    await h.client.close();
  }
});
