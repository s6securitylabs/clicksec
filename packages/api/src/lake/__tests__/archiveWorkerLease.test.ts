import { claimArchiveExport } from '@/lake/archiveWorkerLease';
import { PipelineLifecycleOperationModel } from '@/models/pipelineLifecycleOperation';
jest.retryTimes(0);

describe('archive durable retry budget', () => {
  afterEach(() => jest.restoreAllMocks());
  it('increments a durable horizon counter when the prior worker lease was cleared', async () => {
    const candidate = new PipelineLifecycleOperationModel({
      _id: '64b000000000000000000001',
      state: 'recovering',
      stateVersion: 3,
      horizon: { exportAttempts: 2 },
      actor: { userId: '64b000000000000000000002' },
    });
    const query = PipelineLifecycleOperationModel.findOne();
    jest.spyOn(query, 'exec').mockResolvedValue(candidate);
    jest
      .spyOn(PipelineLifecycleOperationModel, 'findOne')
      .mockReturnValue(query);
    const update = jest
      .spyOn(PipelineLifecycleOperationModel, 'findOneAndUpdate')
      .mockResolvedValue(null);
    await claimArchiveExport('replacement-worker', new Date());
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({
        stateVersion: 3,
        'horizon.profile': { $ne: 'native-snapshot' },
      }),
      expect.objectContaining({
        $inc: { 'lease.attempt': 1, 'horizon.exportAttempts': 1 },
      }),
      expect.objectContaining({ new: true }),
    );
    expect(PipelineLifecycleOperationModel.findOne).toHaveBeenCalledWith(
      expect.objectContaining({
        'horizon.profile': { $ne: 'native-snapshot' },
      }),
    );
  });
});
