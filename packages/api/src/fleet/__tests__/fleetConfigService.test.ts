import mongoose from 'mongoose';

import { getOrCreateFleetConfig } from '@/fleet/fleetConfigService';
import { FleetConfigModel } from '@/models/fleetConfig';

describe('fleet configuration initialization on the OpAMP read path', () => {
  const team = new mongoose.Types.ObjectId().toString();
  const otherTeam = new mongoose.Types.ObjectId().toString();
  const findOne = jest.spyOn(FleetConfigModel, 'findOne');
  const upsert = jest.spyOn(FleetConfigModel, 'findOneAndUpdate');
  const state = (owner = team, version = 3) =>
    new FleetConfigModel({
      _id: new mongoose.Types.ObjectId(),
      team: new mongoose.Types.ObjectId(owner),
      version,
      lastKnownGoodVersion: version - 1,
      content: {},
      updatedAt: new Date('2026-11-01T00:00:00Z'),
    });

  beforeEach(() => jest.resetAllMocks());

  it('uses 100 fresh reads and zero writes for 100 initialized fleet polls', async () => {
    const current = state();
    findOne.mockResolvedValue(current);
    upsert.mockResolvedValue(current);

    for (let poll = 0; poll < 100; poll++) {
      await expect(getOrCreateFleetConfig(team)).resolves.toBe(current);
    }

    expect(upsert).not.toHaveBeenCalled();
    expect(findOne).toHaveBeenCalledTimes(100);
    expect(findOne.mock.calls.every(([filter]) => filter?.team === team)).toBe(
      true,
    );
    expect(current.updatedAt).toEqual(new Date('2026-11-01T00:00:00Z'));
  });

  it('returns fresh configuration and rollout evidence on the next read', async () => {
    const before = state();
    const after = state(team, 4);
    after.activeRollout = {
      id: new mongoose.Types.ObjectId().toString(),
      selector: { role: 'edge' },
      fromVersion: 3,
      toVersion: 4,
      createdBy: new mongoose.Types.ObjectId(),
      at: new Date(),
    };
    findOne.mockResolvedValueOnce(before).mockResolvedValueOnce(after);

    await expect(getOrCreateFleetConfig(team)).resolves.toBe(before);
    await expect(getOrCreateFleetConfig(team)).resolves.toBe(after);
    expect(upsert).not.toHaveBeenCalled();
  });

  it('scopes every read to the requested team', async () => {
    const own = state();
    const other = state(otherTeam);
    findOne.mockResolvedValueOnce(own).mockResolvedValueOnce(other);

    await expect(getOrCreateFleetConfig(team)).resolves.toBe(own);
    await expect(getOrCreateFleetConfig(otherTeam)).resolves.toBe(other);
    expect(findOne.mock.calls).toEqual([[{ team }], [{ team: otherTeam }]]);
    expect(upsert).not.toHaveBeenCalled();
  });

  it('initializes missing state atomically with insertion-only timestamps', async () => {
    const initialized = state(team, 1);
    findOne.mockResolvedValue(null);
    upsert.mockResolvedValue(initialized);

    await expect(getOrCreateFleetConfig(team)).resolves.toBe(initialized);
    expect(upsert).toHaveBeenCalledWith(
      { team },
      {
        $setOnInsert: {
          team,
          schemaVersion: 1,
          version: 1,
          content: {},
          lastKnownGoodVersion: 1,
          createdAt: expect.any(Date),
          updatedAt: expect.any(Date),
        },
      },
      {
        new: true,
        runValidators: true,
        setDefaultsOnInsert: true,
        upsert: true,
        timestamps: false,
      },
    );
    const insert = upsert.mock.calls[0][1]?.$setOnInsert;
    expect(insert?.createdAt).toEqual(insert?.updatedAt);
  });

  it('returns the winning team state for simultaneous missing reads', async () => {
    const winner = state();
    findOne.mockResolvedValue(null);
    upsert.mockResolvedValue(winner);

    const results = await Promise.all([
      getOrCreateFleetConfig(team),
      getOrCreateFleetConfig(team),
    ]);

    expect(results).toEqual([winner, winner]);
    expect(upsert).toHaveBeenCalledTimes(2);
    for (const [, update, options] of upsert.mock.calls) {
      expect(Object.keys(update ?? {})).toEqual(['$setOnInsert']);
      expect(options?.timestamps).toBe(false);
    }
  });

  it('recovers a duplicate-key initialization race by rereading only its team', async () => {
    const winner = state();
    findOne.mockResolvedValueOnce(null).mockResolvedValueOnce(winner);
    upsert.mockRejectedValue(
      new mongoose.mongo.MongoServerError({ code: 11000 }),
    );

    await expect(getOrCreateFleetConfig(team)).resolves.toBe(winner);
    expect(findOne.mock.calls).toEqual([[{ team }], [{ team }]]);
  });

  it('preserves an initialization failure without matching team state', async () => {
    const error = new mongoose.mongo.MongoServerError({ code: 11000 });
    findOne.mockResolvedValue(null);
    upsert.mockRejectedValue(error);

    await expect(getOrCreateFleetConfig(team)).rejects.toBe(error);
  });

  it('propagates read failures without falling back to a write', async () => {
    const error = new Error('database unavailable');
    findOne.mockRejectedValue(error);

    await expect(getOrCreateFleetConfig(team)).rejects.toBe(error);
    expect(upsert).not.toHaveBeenCalled();
  });

  it('rejects invalid ownership before accessing the database', async () => {
    await expect(getOrCreateFleetConfig('not-an-object-id')).rejects.toThrow();
    expect(findOne).not.toHaveBeenCalled();
    expect(upsert).not.toHaveBeenCalled();
  });

  it('rejects an initialization that returns no durable state', async () => {
    findOne.mockResolvedValue(null);
    upsert.mockResolvedValue(null);

    await expect(getOrCreateFleetConfig(team)).rejects.toThrow(
      'Fleet config upsert returned no document',
    );
  });
});
