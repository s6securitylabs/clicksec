import mongoose from 'mongoose';

import {
  FleetConfigSchema,
  FleetConfigValidationError,
  ImageIntentSchema,
  parseFleetConfig,
} from '@/fleet/fleetConfigSchema';
import { FleetConfigModel } from '@/models/fleetConfig';
import { MAX_PIPELINE_DOCUMENT_BYTES } from '@/pipelines/schema';

describe('FleetConfigSchema', () => {
  describe('immutable image intent', () => {
    it('accepts a bounded repository, sha256 digest, and expected service version', () => {
      expect(
        ImageIntentSchema.parse({
          repository: '127.0.0.1:5000/clicksec/otel-collector',
          digest: `sha256:${'ab'.repeat(32)}`,
          expectedServiceVersion: '0.167.0',
        }),
      ).toEqual({
        repository: '127.0.0.1:5000/clicksec/otel-collector',
        digest: `sha256:${'ab'.repeat(32)}`,
        expectedServiceVersion: '0.167.0',
      });
    });

    it.each([
      ['tag-only target', { repository: 'clicksec/collector:latest' }],
      [
        'digest embedded in repository',
        { repository: 'clicksec/collector@sha256:abc' },
      ],
      ['non-sha256 digest', { digest: `sha512:${'ab'.repeat(32)}` }],
      ['short digest', { digest: 'sha256:abc' }],
      ['uppercase digest', { digest: `sha256:${'AB'.repeat(32)}` }],
      ['empty service version', { expectedServiceVersion: '' }],
      ['unknown image key', { runtime: 'docker' }],
    ])('rejects a mutable or unbounded %s', (_label, override) => {
      expect(
        ImageIntentSchema.safeParse({
          repository: 'clicksec/collector',
          digest: `sha256:${'ab'.repeat(32)}`,
          expectedServiceVersion: '0.167.0',
          ...override,
        }).success,
      ).toBe(false);
    });
  });

  it('accepts the exact versioned content and operational state shape', () => {
    const team = new mongoose.Types.ObjectId().toString();
    const actor = new mongoose.Types.ObjectId().toString();
    const at = new Date('2026-08-27T20:00:00.000Z');
    const input = {
      team,
      schemaVersion: 1,
      version: 3,
      content: { receivers: { prometheus: { bind: '127.0.0.1' } } },
      lastKnownGoodVersion: 2,
      activeRollout: {
        selector: { role: 'edge', labels: { region: 'east' } },
        fromVersion: 2,
        toVersion: 3,
        createdBy: actor,
        at,
      },
    };

    expect(FleetConfigSchema.parse(input)).toEqual(input);
  });

  it('rejects oversized content without exposing its values in the error', () => {
    const secretCanary = `CLICKSEC_TEST_SECRET_${'x'.repeat(
      MAX_PIPELINE_DOCUMENT_BYTES,
    )}`;

    const parseOversized = () =>
      parseFleetConfig({
        team: new mongoose.Types.ObjectId().toString(),
        schemaVersion: 1,
        version: 1,
        content: { credential: secretCanary },
        lastKnownGoodVersion: 1,
      });

    try {
      parseOversized();
      throw new Error('Expected oversized content to be rejected');
    } catch (error) {
      expect(error).toBeInstanceOf(FleetConfigValidationError);
      expect(error).toMatchObject({
        name: 'FleetConfigValidationError',
        statusCode: 400,
      });
      expect(String(error)).not.toContain(secretCanary);
    }
  });

  it('keeps the persisted document strict and validates its bounded content', async () => {
    const valid = {
      team: new mongoose.Types.ObjectId(),
      schemaVersion: 1,
      version: 1,
      content: {},
      lastKnownGoodVersion: 1,
    };

    await expect(
      new FleetConfigModel(valid).validate(),
    ).resolves.toBeUndefined();
    expect(
      () => new FleetConfigModel({ ...valid, unexpected: true }),
    ).toThrow();
    await expect(
      new FleetConfigModel({
        ...valid,
        content: { value: 'x'.repeat(MAX_PIPELINE_DOCUMENT_BYTES) },
      }).validate(),
    ).rejects.toThrow();
  });

  it('restores and serializes empty content for legacy fleet config records', () => {
    const fleetConfig = FleetConfigModel.hydrate({
      _id: new mongoose.Types.ObjectId(),
      team: new mongoose.Types.ObjectId(),
      schemaVersion: 1,
      version: 1,
      lastKnownGoodVersion: 1,
    });

    expect(fleetConfig.toJSON()).toMatchObject({ content: {} });
  });

  it.each([
    ['malformed team id', { team: 'not-an-object-id' }],
    ['unknown top-level key', { unexpected: true }],
    ['unknown rollout key', { activeRollout: { unexpected: true } }],
  ])('rejects %s', (_label, override) => {
    const base = {
      team: new mongoose.Types.ObjectId().toString(),
      schemaVersion: 1,
      version: 1,
      content: {},
      lastKnownGoodVersion: 1,
    };
    const input =
      'activeRollout' in override
        ? {
            ...base,
            activeRollout: {
              selector: {},
              fromVersion: 1,
              toVersion: 1,
              createdBy: new mongoose.Types.ObjectId().toString(),
              at: new Date(),
              ...override.activeRollout,
            },
          }
        : { ...base, ...override };

    expect(FleetConfigSchema.safeParse(input).success).toBe(false);
  });
});
