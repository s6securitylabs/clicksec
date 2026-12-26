import {
  createHash,
  createPublicKey,
  type KeyLike,
  sign,
  verify,
} from 'node:crypto';

import {
  BUNDLE_DOMAIN,
  type BundlePayload,
  BundlePayloadSchema,
  MAX_BUNDLE_BYTES,
  type PipelineBundleTransport,
  PipelineBundleTransportSchema,
} from '@/pipelines/bundleSchema';
import {
  canonicalizePipelineJson,
  CanonicalJsonError,
} from '@/pipelines/canonicalJson';
import { BaseError, StatusCode } from '@/utils/errors';

type BundleErrorCode =
  | 'created_in_future'
  | 'expired'
  | 'invalid_signature'
  | 'invalid_transport'
  | 'noncanonical_transport'
  | 'signer_mismatch'
  | 'wrong_recipient'
  | 'wrong_target';

export class BundleError extends BaseError {
  readonly code: BundleErrorCode;

  constructor(code: BundleErrorCode) {
    super('BundleError', StatusCode.BAD_REQUEST, true, `BundleError:${code}`);
    Object.setPrototypeOf(this, new.target.prototype);
    this.code = code;
  }
}

const canonicalize = (value: unknown, maxBytes = MAX_BUNDLE_BYTES) =>
  canonicalizePipelineJson(
    Buffer.from(JSON.stringify(value), 'utf8'),
    undefined,
    {
      maxBytes,
    },
  );

export const canonicalizeBundlePayload = (
  payload: BundlePayload,
): Promise<Buffer> => canonicalize(BundlePayloadSchema.parse(payload));

export const bundleSigningBytes = async (
  payload: BundlePayload,
): Promise<Buffer> =>
  Buffer.concat([BUNDLE_DOMAIN, await canonicalizeBundlePayload(payload)]);

export const signBundlePayload = async (
  payload: BundlePayload,
  privateKey: KeyLike,
): Promise<Buffer> => {
  const bytes = await bundleSigningBytes(payload);
  try {
    return sign(null, bytes, privateKey);
  } finally {
    bytes.fill(0);
  }
};

export const serializeBundleTransport = (
  payload: BundlePayload,
  signatureValue: string,
): Promise<Buffer> =>
  canonicalize(
    PipelineBundleTransportSchema.parse({
      payload,
      signature: { value: signatureValue },
    }),
  );

type VerifyBundleOptions = Readonly<{
  resolveSigner: (
    signer: BundlePayload['source']['signer'],
    sourceDeploymentId: string,
  ) => Promise<Buffer>;
  expectedTargetDeploymentId: string;
  expectedRecipientFingerprint?: string;
  expectedRecipientFingerprints?: readonly string[];
  now: Date;
}>;

const digest = (value: Buffer): string =>
  `sha256:${createHash('sha256').update(value).digest('base64url')}`;

export const parseCanonicalBundleTransport = async (
  raw: Buffer,
): Promise<PipelineBundleTransport> => {
  let canonical: Buffer;
  try {
    canonical = await canonicalizePipelineJson(raw, undefined, {
      maxBytes: MAX_BUNDLE_BYTES,
    });
  } catch (error) {
    if (error instanceof CanonicalJsonError) {
      throw new BundleError('invalid_transport');
    }
    throw error;
  }
  if (!raw.equals(canonical)) throw new BundleError('noncanonical_transport');

  const parsed = PipelineBundleTransportSchema.safeParse(
    JSON.parse(canonical.toString('utf8')) as unknown,
  );
  if (!parsed.success) throw new BundleError('invalid_transport');
  return parsed.data;
};

export const verifyBundleTransport = async (
  transport: PipelineBundleTransport,
  options: VerifyBundleOptions,
): Promise<PipelineBundleTransport> => {
  const trustedPublicBytes = await options.resolveSigner(
    transport.payload.source.signer,
    transport.payload.source.deploymentId,
  );
  if (
    digest(trustedPublicBytes) !==
      transport.payload.source.signer.fingerprint ||
    !trustedPublicBytes.equals(
      Buffer.from(transport.payload.source.signer.publicKey, 'base64url'),
    )
  ) {
    throw new BundleError('signer_mismatch');
  }
  const signingBytes = await bundleSigningBytes(transport.payload);
  try {
    const publicKey = createPublicKey({
      key: trustedPublicBytes,
      format: 'der',
      type: 'spki',
    });
    if (
      !verify(
        null,
        signingBytes,
        publicKey,
        Buffer.from(transport.signature.value, 'base64url'),
      )
    ) {
      throw new BundleError('invalid_signature');
    }
  } catch (error) {
    if (error instanceof BundleError) throw error;
    throw new BundleError('invalid_signature');
  } finally {
    signingBytes.fill(0);
  }

  if (
    transport.payload.target.deploymentId !== options.expectedTargetDeploymentId
  ) {
    throw new BundleError('wrong_target');
  }
  const expectedRecipients =
    options.expectedRecipientFingerprints ??
    (options.expectedRecipientFingerprint == null
      ? []
      : [options.expectedRecipientFingerprint]);
  if (
    !expectedRecipients.includes(transport.payload.target.recipientFingerprint)
  ) {
    throw new BundleError('wrong_recipient');
  }
  const now = options.now.getTime();
  if (new Date(transport.payload.createdAt).getTime() > now) {
    throw new BundleError('created_in_future');
  }
  if (new Date(transport.payload.expiresAt).getTime() <= now) {
    throw new BundleError('expired');
  }
  return transport;
};

export const parseAndVerifyBundleTransport = async (
  raw: Buffer,
  options: VerifyBundleOptions,
): Promise<PipelineBundleTransport> =>
  verifyBundleTransport(await parseCanonicalBundleTransport(raw), options);
