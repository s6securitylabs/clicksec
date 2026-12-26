import { createRemoteConfig } from '@/opamp/utils/protobuf';

const files = new Map([
  ['config.json', Buffer.from('{"service":{"pipelines":{}}}')],
]);
const offer = (generation?: string) =>
  createRemoteConfig(files, 'application/json', generation);

describe('rollout receipt generation', () => {
  it('rejects malformed generation IDs', () => {
    expect(() => offer('not-an-operation')).toThrow(
      'Invalid rollout receipt generation',
    );
  });
  it('keeps compiler bytes unchanged while challenging each new rollout with a distinct hash', () => {
    const legacy = offer();
    const first = offer('01'.repeat(12));
    const same = offer('01'.repeat(12));
    const next = offer('02'.repeat(12));
    expect(first.config).toEqual(legacy.config);
    expect(next.config).toEqual(legacy.config);
    expect(first.configHash).toEqual(same.configHash);
    expect(first.configHash).not.toEqual(legacy.configHash);
    expect(next.configHash).not.toEqual(first.configHash);
  });
});
