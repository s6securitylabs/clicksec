import { createPipeline, updatePipeline } from '@/controllers/pipelines';
import { PipelineModel } from '@/models/pipeline';
import { parsePipelineDefinition } from '@/pipelines/schema';
import { evaluationPreviewEnabled } from '@/services/evaluationPreview';

const definition = {
  schemaVersion: 1,
  version: 1,
  name: 'Evaluation draft',
  enabled: true,
  target: { role: 'edge' },
  sources: [{ name: 'input', kind: 'otlp' }],
  processors: [],
  routes: [{ from: 'input', to: 'primary' }],
  destinations: [{ name: 'primary', kind: 'clickhouse-team' }],
};

describe('evaluation drafts keep protected core storage', () => {
  const originalProfile = process.env.CLICKSEC_SUPPORTED_PROFILE;
  const originalPreview = process.env.CLICKSEC_EVALUATION_PREVIEW;
  const originalCollection = process.env.CLICKSEC_COLLECTION_ENABLED;
  afterEach(() => {
    for (const [key, value] of Object.entries({
      CLICKSEC_SUPPORTED_PROFILE: originalProfile,
      CLICKSEC_EVALUATION_PREVIEW: originalPreview,
      CLICKSEC_COLLECTION_ENABLED: originalCollection,
    })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  it('requires an explicit opt-in with the core profile', () => {
    process.env.CLICKSEC_EVALUATION_PREVIEW = 'true';
    delete process.env.CLICKSEC_SUPPORTED_PROFILE;
    expect(evaluationPreviewEnabled()).toBe(false);
    process.env.CLICKSEC_SUPPORTED_PROFILE = 'single-node';
    expect(evaluationPreviewEnabled()).toBe(true);
    process.env.CLICKSEC_EVALUATION_PREVIEW = 'false';
    expect(evaluationPreviewEnabled()).toBe(false);
  });
  it('refuses active or gateway definitions at the controller before any database write', async () => {
    process.env.CLICKSEC_SUPPORTED_PROFILE = 'single-node';
    process.env.CLICKSEC_EVALUATION_PREVIEW = 'true';
    const actor = {
      userId: 'b'.repeat(24),
      email: 'synthetic@example.invalid',
    };
    for (const input of [
      definition,
      { ...definition, enabled: false, target: { role: 'gateway' } },
    ]) {
      await expect(
        createPipeline('a'.repeat(24), input, actor),
      ).rejects.toThrow('validation');
      await expect(
        updatePipeline('a'.repeat(24), 'c'.repeat(24), input, actor),
      ).rejects.toThrow('validation');
    }
  });
  it('does not let API callers forge evaluation provenance', () => {
    expect(() =>
      parsePipelineDefinition(
        { ...definition, enabled: false, evaluationPreviewDraft: true },
        'c'.repeat(24),
      ),
    ).toThrow();
  });
  it('admits the supported active OTLP edge definition before storage only with collection enabled', async () => {
    process.env.CLICKSEC_SUPPORTED_PROFILE = 'single-node';
    process.env.CLICKSEC_EVALUATION_PREVIEW = 'true';
    process.env.CLICKSEC_COLLECTION_ENABLED = 'true';
    const actor = {
      userId: 'b'.repeat(24),
      email: 'synthetic@example.invalid',
    };
    const storage = jest
      .spyOn(PipelineModel.db, 'startSession')
      .mockRejectedValueOnce(new Error('reached storage'));
    try {
      await expect(
        createPipeline(
          'a'.repeat(24),
          {
            ...definition,
            destinations: [{ name: 'primary', kind: 'gateway-forward' }],
          },
          actor,
        ),
      ).rejects.toThrow('reached storage');
      expect(storage).toHaveBeenCalledTimes(1);
    } finally {
      storage.mockRestore();
    }
  });
});
