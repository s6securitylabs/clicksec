// Unit entrypoints cannot own live fixtures. Check before loading test modules,
// including after dotenv initialization in the API Jest configuration.
const active = Object.entries(process.env)
  .filter(([name, value]) => {
    if (!name.startsWith('CLICKSEC_') || !value) return false;
    if (/(?:_LIVE|_AGE_SEED|_PROOF_ISOLATED)$/.test(name)) {
      return value === '1' || value === 'true';
    }
    return /(?:_BINARY|_S3_RUSTFS_IMAGE|_PROOF_URL|_PROOF_MONGO(?:_URI)?)$/.test(
      name,
    );
  })
  .map(([name]) => name)
  .sort();

if (active.length) {
  throw new Error(
    'Live fixtures are not supported by unit tests: ' +
      active.join(', ') +
      '. Unset these controls; live fixtures require a separately managed test path.',
  );
}
