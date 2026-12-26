import type { IPipelineBundleImport } from '@/models/pipelineBundleImport';
import type { VersionHistoryActor } from '@/models/versionHistory';
import {
  admitPipelineBundle,
  BundleAdmissionError,
} from '@/pipelines/bundleImportAdmission';
import { MAX_BUNDLE_BYTES } from '@/pipelines/bundleSchema';

export type PipelineBundleImportInput = Readonly<{
  team: string;
  actor: VersionHistoryActor;
  raw: Buffer;
  expectedVersion: number;
  preview: unknown;
}>;

export const decodeBundleUpload = (encoded: string): Buffer => {
  if (encoded.length > Math.ceil((MAX_BUNDLE_BYTES * 4) / 3) + 4) {
    throw new BundleAdmissionError();
  }
  const raw = Buffer.from(encoded, 'base64url');
  if (raw.toString('base64url') !== encoded || raw.length > MAX_BUNDLE_BYTES) {
    raw.fill(0);
    throw new BundleAdmissionError();
  }
  return raw;
};

export const serializeImportReceipt = (receipt: IPipelineBundleImport) => ({
  id: receipt._id.toString(),
  bundleId: receipt.bundleId,
  bundleDigest: receipt.bundleDigest,
  sequence: receipt.sequence,
  sourceDeploymentId: receipt.sourceDeploymentId,
  sourceTeamProvenance: receipt.sourceTeamProvenance,
  signerFingerprint: receipt.signerFingerprint,
  targetDeploymentId: receipt.targetDeploymentId,
  targetTeamId: receipt.team.toString(),
  pipelineId: receipt.targetPipelineId.toString(),
  pipelineVersion: receipt.targetPipelineVersion,
  importedAt: receipt.importedAt.toISOString(),
});

export const previewPipelineBundleImport = async (
  input: PipelineBundleImportInput,
) => {
  const admitted = await admitPipelineBundle(input);
  if (admitted.repeated != null) {
    return {
      status: 'already-imported' as const,
      receipt: serializeImportReceipt(admitted.repeated),
    };
  }
  admitted.preparedSecrets.forEach(secret => secret.ciphertext.fill(0));
  return {
    status: 'ready' as const,
    bundleDigest: admitted.bundleDigest,
    pipelineHash: admitted.transport.payload.pipeline.hash,
    preview: admitted.preview,
  };
};
