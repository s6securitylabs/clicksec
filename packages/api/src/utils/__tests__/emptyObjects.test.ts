import mongoose from 'mongoose';

import Dashboard from '@/models/dashboard';
import { dropEmptyObjects } from '@/utils/emptyObjects';

it('leaves out the same fields as the JSON that Mongoose writes', () => {
  const id = () => new mongoose.Types.ObjectId();
  const dashboard = Dashboard.hydrate({
    _id: id(),
    __v: 2,
    name: 'Synthetic',
    team: id(),
    createdAt: new Date(0),
    tiles: [
      {},
      {
        id: 'a',
        config: {
          empty: {},
          nested: { empty: {} },
          none: null,
          text: '',
          list: [],
          mixed: [{}, { empty: {} }, 1, [{}, { empty: {} }]],
        },
      },
      { id: 'b', config: {} },
    ],
    filters: [{ id: 'f', empty: {} }],
    containers: [{ id: 'c', tabs: [] }],
  });
  const full = {
    ...dashboard.toObject({ minimize: false }),
    id: dashboard._id.toString(),
  };

  const json = (value: unknown) => JSON.parse(JSON.stringify(value));
  expect(json(full)).not.toEqual(json(dashboard));
  expect(json(dropEmptyObjects(full))).toEqual(json(dashboard));
});
