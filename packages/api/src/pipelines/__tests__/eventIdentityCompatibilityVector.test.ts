import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { eventIdentityProcessorConfig } from '@/pipelines/eventIdentity';

describe('installed transport-v0 differential fixture', () => {
  it('uses the exact server-owned maintained OTTL configuration', () => {
    const vector: unknown = JSON.parse(
      readFileSync(
        resolve(__dirname, 'fixtures/transport-identity-v0-processors.json'),
        'utf8',
      ),
    );
    expect(vector).toEqual({
      logs: eventIdentityProcessorConfig(
        'a'.repeat(24),
        'b'.repeat(24),
        'logs',
        'file-original',
      ),
      traces: eventIdentityProcessorConfig(
        'a'.repeat(24),
        'b'.repeat(24),
        'traces',
      ),
    });
  });
});
