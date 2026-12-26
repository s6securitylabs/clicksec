export const archiveNativeFetch = globalThis.fetch;

/** Dedicated real-proof configuration captures Node fetch before webhook mocks. */
export function requireArchiveNativeFetch() {
  if (
    typeof archiveNativeFetch !== 'function' ||
    Reflect.get(archiveNativeFetch, '_isMockFunction') === true
  )
    throw new Error(
      'Real storage proofs require the dedicated archive Jest configuration to preload native fetch',
    );
  return archiveNativeFetch;
}
