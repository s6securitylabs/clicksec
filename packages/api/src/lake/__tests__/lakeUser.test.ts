import { exportUserTooWeak, lakeUserMissing } from '@/lake/lakeUser';
import { productionLakeConfigurationFromEnvironment } from '@/lake/productionLakeReader';

const exec = jest.fn();
const close = jest.fn();
jest.mock('@hyperdx/common-utils/dist/clickhouse/node', () => ({
  ...jest.requireActual('@hyperdx/common-utils/dist/clickhouse/node'),
  createNativeClient: () => ({ exec, close }),
}));

const password = { CLICKSEC_LAKE_CLICKHOUSE_PASSWORD: 'made-up' };

it.each(['CLICKSEC_LAKE_READER_ENABLED', 'CLICKSEC_REPLAY_WORKER_ENABLED'])(
  'says that the ClickHouse user is missing when %s is on',
  name => {
    expect(lakeUserMissing({ [name]: 'true' })).toBe(true);
    expect(
      lakeUserMissing({
        [name]: 'true',
        CLICKSEC_LAKE_CLICKHOUSE_PASSWORD: '',
      }),
    ).toBe(true);
    expect(lakeUserMissing({ [name]: 'true', ...password })).toBe(false);
    expect(lakeUserMissing({ [name]: 'false' })).toBe(false);
  },
);

it('says nothing while both features are off', () => {
  expect(lakeUserMissing({})).toBe(false);
});

it.each([
  ['0\n', true],
  ['1\n', false],
])(
  'asks ClickHouse whether the export may make users: %j',
  async (answer, weak) => {
    exec.mockResolvedValue({ stream: [Buffer.from(answer)] });
    const configuration = productionLakeConfigurationFromEnvironment();
    await expect(exportUserTooWeak(configuration)).resolves.toBe(weak);
    expect(close).toHaveBeenCalled();
  },
);

it('says nothing when ClickHouse does not answer', async () => {
  exec.mockRejectedValue(new Error('no answer'));
  const configuration = productionLakeConfigurationFromEnvironment();
  await expect(exportUserTooWeak(configuration)).resolves.toBe(false);
});
