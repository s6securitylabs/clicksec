import { requireArchiveNativeFetch } from '@/lake/testSupport/archiveNativeFetch';

describe('real archive proof fetch prerequisite', () => {
  it('refuses the generic webhook mock before any stack is created', () => {
    expect(() => requireArchiveNativeFetch()).toThrow(
      'dedicated archive Jest configuration',
    );
  });
});
