import { readFileSync } from 'node:fs';

describe('pipeline bundle secret-memory isolation', () => {
  it('keeps plaintext string construction and admitted secret values out of the API isolate', () => {
    const exportState = readFileSync(
      'src/pipelines/bundleExportState.ts',
      'utf8',
    );
    const exportController = readFileSync(
      'src/controllers/pipelineBundles.ts',
      'utf8',
    );
    const importAdmission = readFileSync(
      'src/pipelines/bundleImportAdmission.ts',
      'utf8',
    );
    const importController = readFileSync(
      'src/controllers/pipelineBundleImports.ts',
      'utf8',
    );
    const importHttp = readFileSync(
      'src/controllers/pipelineBundleImportHttp.ts',
      'utf8',
    );
    const bundleSchema = readFileSync('src/pipelines/bundleSchema.ts', 'utf8');
    const boundary = readFileSync(
      'src/pipelines/secretMemoryBoundary.ts',
      'utf8',
    );
    const protocol = readFileSync(
      'src/pipelines/secretMemoryProtocol.ts',
      'utf8',
    );
    const worker = readFileSync('src/pipelines/secretMemoryWorker.ts', 'utf8');
    const apiIsolateSources = [
      exportState,
      exportController,
      importAdmission,
      importController,
      importHttp,
      bundleSchema,
      boundary,
      protocol,
    ].join('\n');

    expect(apiIsolateSources).not.toContain("plaintext.toString('base64url')");
    expect(apiIsolateSources).not.toMatch(/secret\.value/);
    expect(apiIsolateSources).not.toMatch(/value:\s*string/);
    expect(bundleSchema).not.toMatch(
      /managedSecrets[\s\S]{0,1200}value:\s*Base64UrlSchema/,
    );
    expect(protocol).not.toMatch(/(?:plaintext|secretValue|value:\s*string)/);
    expect(boundary).not.toMatch(/(?:plaintext|secretValue|secret\.value)/);
    expect(worker).not.toMatch(
      /process\.send\?\.\(\{[\s\S]{0,300}(?:plaintext|managedSecrets|secret\.value)/,
    );
  });
});
