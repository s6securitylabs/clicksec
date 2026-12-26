import mongoose from 'mongoose';

const OPERATIONS = [
  'find',
  'findOne',
  'insertOne',
  'insertMany',
  'updateOne',
  'updateMany',
  'bulkWrite',
  'replaceOne',
  'findOneAndUpdate',
  'deleteOne',
  'deleteMany',
  'distinct',
] as const;

/**
 * Run work as if the process died at the nth database call: just before the
 * call, or just after it. Every later call fails as well, so no cleanup code
 * can run. Returns whether the work got as far as that call.
 */
export async function stopAt(
  call: number,
  when: 'before' | 'after',
  models: Pick<mongoose.Model<unknown>, 'collection'>[],
  work: () => Promise<unknown>,
): Promise<{ stopped: boolean }> {
  let calls = 0;
  const spies = models.flatMap(({ collection }) =>
    OPERATIONS.map(name => {
      const target = collection as unknown as Record<
        string,
        (...args: unknown[]) => unknown
      >;
      const real = target[name].bind(collection);
      return jest
        .spyOn(target, name)
        .mockImplementation((...args: unknown[]) => {
          calls += 1;
          if (calls < call) return real(...args);
          const stop = new Error('The process stopped here');
          // Mongoose 6 passes a callback to the driver.
          const callback = args.at(-1);
          const fail = () => {
            if (typeof callback !== 'function') throw stop;
            callback(stop);
          };
          if (calls > call || when === 'before') return fail();
          if (typeof callback === 'function')
            return real(...args.slice(0, -1), fail);
          return Promise.resolve(real(...args)).then(fail);
        });
    }),
  );
  try {
    await work().catch(() => undefined);
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
  return { stopped: calls >= call };
}
