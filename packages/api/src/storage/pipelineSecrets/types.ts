import type mongoose from 'mongoose';

/** What is known about a stored secret, without its value. */
export interface Secret {
  id: string;
  team: string;
  name: string;
  /** The key that it is encrypted for. */
  keyId: string;
  /** Raised each time it is encrypted again or replaced. */
  version: number;
  /** Set when a connection or the storage of the installation owns it. */
  owner?: unknown;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * Also holds the encrypted value. Never send or log it. `ciphertext` is the
 * only copy, so a caller that wipes it leaves nothing behind.
 */
export interface SecretWithCiphertext extends Secret {
  ciphertext: Buffer;
}

export interface NewSecret {
  id?: mongoose.Types.ObjectId;
  name: string;
  keyId: string;
  ciphertext: Buffer;
  owner?: object;
}

/** Whose secrets are meant. Never leave the kind out: it keeps the secrets of
 * other kinds of owner, and those without one, out of reach. */
export interface ChannelOwner {
  kind: 'notification-channel';
  channelId: mongoose.Types.ObjectId;
}

export type OwnerKind = ChannelOwner['kind'];

export interface NewSecretValue {
  /** Kept as it is when left out. */
  name?: string;
  keyId: string;
  ciphertext: Buffer;
}
