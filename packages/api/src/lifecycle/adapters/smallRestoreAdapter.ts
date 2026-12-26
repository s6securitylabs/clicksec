import type { ReplayHorizon } from '@/lifecycle/replayContract';
import type { ReplayEvent } from '@/lifecycle/replayCoordinator';

type SmallHorizon = Extract<ReplayHorizon, { profile: 'small-restore' }>;
type Manifest = {
  manifestId: string;
  manifestHash: string;
  teamId: string;
  pipelineId: string;
  objects: Array<{ key: string; checksum: string; bytes: number }>;
};

export class SmallRestoreAdapter {
  constructor(
    private readonly client: {
      getManifest(manifestId: string): Promise<Manifest>;
      readObjects(
        objects: Array<{ key: string; checksum: string; bytes: number }>,
      ): Promise<ReplayEvent[]>;
    },
  ) {}

  async read(horizon: SmallHorizon, _chunkIndex: number) {
    const manifest = await this.client.getManifest(horizon.source.manifestId);
    if (
      manifest.manifestId !== horizon.source.manifestId ||
      manifest.manifestHash !== horizon.source.manifestHash ||
      manifest.teamId !== horizon.owner.teamId ||
      manifest.pipelineId !== horizon.owner.pipelineId ||
      manifest.objects.length === 0
    ) {
      throw new Error('Restore manifest does not match the bounded request');
    }
    return this.client.readObjects(
      manifest.objects.map(object => ({ ...object })),
    );
  }
}
