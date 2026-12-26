import { createHash } from 'node:crypto';

import { ensureDeploymentIdentity } from '@/pipelines/bundleExportState';
import { fingerprintAgeRecipient } from '@/pipelines/bundleSchema';
import { getPipelineCryptoRuntime } from '@/pipelines/secrets';
import { getCounter } from '@/utils/instrumentation';

const identityReads = getCounter('hyperdx.pipeline_bundles.public_identity', {
  description: 'Count public pipeline promotion identity read outcomes.',
});

const fingerprint = (value: Buffer) =>
  `sha256:${createHash('sha256').update(value).digest('base64url')}`;

export const getPublicPromotionIdentity = async () => {
  const keys = getPipelineCryptoRuntime().keys;
  const recipient = await keys.getActiveRecipient();
  const signer = await keys.getActiveSigner();
  const recipientValue = await keys.readActiveRecipientPublicKey(recipient.id);
  const signerPublic = await keys.readActiveSignerPublicKey(signer.id);
  if (
    fingerprintAgeRecipient(recipientValue) !== recipient.fingerprint ||
    fingerprint(signerPublic) !== signer.fingerprint
  ) {
    identityReads.add(1, { outcome: 'key_mismatch' });
    throw new Error('PipelinePromotionPublicKeyMismatch');
  }
  const identity = await ensureDeploymentIdentity();
  identityReads.add(1, { outcome: 'success' });
  return {
    deploymentId: identity.deploymentId,
    recipient: {
      keyId: recipient.id,
      value: recipientValue,
      fingerprint: recipient.fingerprint,
    },
    signer: {
      keyId: signer.id,
      publicKey: signerPublic.toString('base64url'),
      fingerprint: signer.fingerprint,
    },
  };
};
