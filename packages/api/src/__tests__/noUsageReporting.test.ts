import { getPinoTransport } from '@hyperdx/node-opentelemetry';
import fs from 'fs';
import path from 'path';

import User from '@/models/user';

jest.mock('@hyperdx/node-opentelemetry', () => ({
  ...jest.requireActual('@hyperdx/node-opentelemetry'),
  getPinoTransport: jest.fn(() => ({
    target: 'pino/file',
    options: { destination: '/dev/null' },
  })),
}));
// The old reporter never ran under test, so make the app think it is live.
jest.mock('@/config', () => ({
  ...jest.requireActual('@/config'),
  IS_CI: false,
}));
jest.mock('@/utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), error: jest.fn(), warn: jest.fn() },
  expressLogger: jest.fn(),
}));
jest.mock('connect-mongo', () => ({
  __esModule: true,
  default: jest.requireActual('express-session').MemoryStore,
}));

const originalSetting = process.env.USAGE_STATS_ENABLED;

afterEach(() => {
  if (originalSetting === undefined) delete process.env.USAGE_STATS_ENABLED;
  else process.env.USAGE_STATS_ENABLED = originalSetting;
  jest.restoreAllMocks();
});

it.each([undefined, 'true', 'false'])(
  'starts the API without any usage reporter when USAGE_STATS_ENABLED is %s',
  async setting => {
    if (setting === undefined) delete process.env.USAGE_STATS_ENABLED;
    else process.env.USAGE_STATS_ENABLED = setting;
    const countUsers = jest
      .spyOn(User, 'countDocuments')
      .mockResolvedValue(0 as never);
    const interval = jest.spyOn(global, 'setInterval');

    jest.isolateModules(() => {
      jest.doMock('@/models/user', () => ({
        __esModule: true,
        default: User,
      }));
      expect(jest.requireActual('@/api-app').default).toBeDefined();
    });
    await new Promise(resolve => setImmediate(resolve));

    expect(countUsers).not.toHaveBeenCalled();
    expect(interval).not.toHaveBeenCalledWith(
      expect.anything(),
      4 * 60 * 60 * 1000,
    );
    expect(getPinoTransport).not.toHaveBeenCalled();
  },
);

it('has no reporter address in the product source', () => {
  const packages = path.resolve(__dirname, '../../..');
  const roots = ['api/src', 'app/src', 'app/pages', 'common-utils/src'];
  const found = roots.flatMap(root =>
    fs
      .readdirSync(path.join(packages, root), {
        recursive: true,
        withFileTypes: true,
      })
      .filter(
        file =>
          file.isFile() &&
          /\.[jt]sx?$/.test(file.name) &&
          !file.parentPath.includes('__tests__'),
      )
      .map(file => path.join(file.parentPath, file.name))
      .filter(file =>
        // Comments may name hyperdx.io; a full address may not appear.
        /static\.reo\.dev|api\.reo\.dev|https?:\/\/in-otel\.hyperdx\.io/.test(
          fs.readFileSync(file, 'utf8'),
        ),
      ),
  );
  expect(found).toEqual([]);
});
