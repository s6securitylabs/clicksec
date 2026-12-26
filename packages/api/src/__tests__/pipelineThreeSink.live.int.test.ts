import { registerThreeSinkLiveTest } from '@/__tests__/pipelineThreeSinkLive';

describe('07b-08 exact amd64 three-sink convergence', () => {
  jest.setTimeout(180_000);
  jest.retryTimes(0);
  registerThreeSinkLiveTest();
});
