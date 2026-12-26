import {
  getClicksecManagedReadBinding,
  isClicksecManagedReadConfigured,
} from '@/services/clicksecManagedReadBinding';
import {
  getClicksecManagedWriterBinding,
  isClicksecManagedWriterConfigured,
} from '@/services/clicksecManagedWriterBinding';

describe('supported hot storage refuses absent capability', () => {
  const original = process.env.CLICKSEC_SUPPORTED_PROFILE;
  afterEach(() => {
    if (original === undefined) delete process.env.CLICKSEC_SUPPORTED_PROFILE;
    else process.env.CLICKSEC_SUPPORTED_PROFILE = original;
  });
  test('ordinary unconfigured profile preserves optional bindings', async () => {
    delete process.env.CLICKSEC_SUPPORTED_PROFILE;
    expect(await getClicksecManagedReadBinding('a'.repeat(24))).toBeUndefined();
    expect(
      await getClicksecManagedWriterBinding('a'.repeat(24)),
    ).toBeUndefined();
  });
  test('supported reader never falls back to caller credentials', async () => {
    process.env.CLICKSEC_SUPPORTED_PROFILE = 'single-node';
    expect(isClicksecManagedReadConfigured()).toBe(true);
    await expect(
      getClicksecManagedReadBinding('a'.repeat(24)),
    ).rejects.toThrow();
  });
  test('supported writer never falls back to the raw default database', async () => {
    process.env.CLICKSEC_SUPPORTED_PROFILE = 'single-node';
    expect(isClicksecManagedWriterConfigured()).toBe(true);
    await expect(
      getClicksecManagedWriterBinding('a'.repeat(24)),
    ).rejects.toThrow();
  });
});
